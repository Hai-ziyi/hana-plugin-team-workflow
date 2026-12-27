/**
 * Shared helpers for tools/*.js: workspace/main-session resolution, argument
 * validation, tool-result shaping and hitl config reading.
 *
 * Tool results must be a string or `{ content: [{ type: 'text', text }] }`.
 * Returning a bare object would be stringified to "[object Object]" by the
 * plugin manager, so every structured result goes through jsonResult().
 */

import { TeamWorkflowError } from './workflow-core.js';
import { loadWorkflowState, saveWorkflowState, workflowStatePath } from './store.js';
import { syncWorkflowMemory } from './team-memory.js';
import { readApprovalActions } from './team-approval.js';

export async function readStateOrThrow(toolCtx) {
  const workspace = await resolveWorkspace(toolCtx);
  const sessionId = sessionIdOf(toolCtx);
  if (!sessionId) {
    throw new TeamWorkflowError('team-workflow tools require an active session (sessionId).', 'AGENT_REQUIRED');
  }
  const state = loadWorkflowState(workspace, sessionId);
  if (state === undefined) {
    throw new TeamWorkflowError('No team workflow exists for this Session. Call team-workflow_begin first.', 'NO_ACTIVE_WORKFLOW');
  }
  return state;
}

/** Persist state atomically and sync the shared memory snapshot. */
export async function saveState(state) {
  saveWorkflowState(state);
  syncWorkflowMemory(state);
  return workflowStatePath(state.workspace, state.mainSessionId);
}

export function textResult(text) {
  return { content: [{ type: 'text', text: String(text) }] };
}

export function jsonResult(value) {
  return textResult(JSON.stringify(value, null, 2));
}

/** Approval snapshot for one orchestrating session. */
export function approvalStateFor(workspace, sessionId) {
  const actions = readApprovalActions(workspace).filter((a) => a.mainSessionId === sessionId);
  return {
    pendingApprovals: actions.filter((a) => a.status === 'pending'),
    approvedGrants: actions.filter((a) => a.status === 'approved'),
    recentApprovalActions: actions.slice(-8),
  };
}

/** Resolve the workspace root for a tool invocation. */
export async function resolveWorkspace(toolCtx) {
  const root = toolCtx?.executionBoundary?.workbench?.root;
  if (typeof root === 'string' && root.trim() !== '') return root;
  const sessionId = sessionIdOf(toolCtx);
  if (sessionId && typeof toolCtx?.bus?.request === 'function') {
    try {
      const res = await toolCtx.bus.request('session:get', { sessionId });
      const cwd = res?.session?.cwd;
      if (typeof cwd === 'string' && cwd.trim() !== '') return cwd;
    } catch { /* fall through */ }
  }
  throw new TeamWorkflowError('Could not resolve the workspace root for this session.', 'NO_WORKSPACE');
}

/** Resolve the orchestrating (main) session id. */
export function sessionIdOf(toolCtx) {
  const id = toolCtx?.sessionId;
  if (typeof id === 'string' && id.trim() !== '') return id;
  const refId = toolCtx?.sessionRef?.sessionId;
  if (typeof refId === 'string' && refId.trim() !== '') return refId;
  return null;
}

/** Resolve the session file path when present (for the role index). */
export function sessionPathOf(toolCtx) {
  const p = toolCtx?.sessionPath ?? toolCtx?.sessionRef?.sessionPath;
  return typeof p === 'string' && p.trim() !== '' ? p : null;
}

/** Read the hitl config (defaults to 'on'). */
export async function hitlOf(toolCtx) {
  try {
    const raw = await toolCtx?.config?.get?.('hitl');
    if (raw === 'on' || raw === 'off' || raw === 'auto') return raw;
  } catch { /* fall through to default */ }
  return 'on';
}

/** Read the role-turn timeout (clamped to 60000..1800000 ms; default 900000). */
export async function roleTimeoutOf(toolCtx) {
  const def = 900_000;
  let n;
  try {
    const raw = await toolCtx?.config?.get?.('roleTimeoutMs');
    n = Number(raw);
  } catch {
    n = Number.NaN;
  }
  if (!Number.isFinite(n)) return def;
  return Math.min(1_800_000, Math.max(60_000, Math.floor(n)));
}

async function integerConfigOf(toolCtx, key, def, min, max) {
  try {
    const raw = await toolCtx?.config?.get?.(key);
    if (raw === undefined || raw === null || raw === '') return def;
    const n = Number(raw);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, Math.floor(n)));
  } catch {
    return def;
  }
}

/** Role memory-slice token budget (clamped to 300..4000; default 1200). */
export async function memorySliceTokensOf(toolCtx) {
  return integerConfigOf(toolCtx, 'memorySliceTokens', 1200, 300, 4000);
}

/** Default read_memory page size (clamped to 1..100; default 20). */
export async function memoryReadLimitOf(toolCtx) {
  return integerConfigOf(toolCtx, 'memoryReadLimit', 20, 1, 100);
}

/** Handoff prompt char warning threshold (clamped to 2000..50000; default 12000). */
export async function handoffPromptWarnCharsOf(toolCtx) {
  return integerConfigOf(toolCtx, 'handoffPromptWarnChars', 12000, 2000, 50000);
}

/** Max uses of one role session before a fresh session is created (0=disabled; default 0). */
export async function roleSessionMaxTurnsOf(toolCtx) {
  return integerConfigOf(toolCtx, 'roleSessionMaxTurns', 0, 0, 50);
}

export function asRecord(args, toolName) {
  if (args === undefined || args === null) return {};
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw new TeamWorkflowError(`${toolName}: arguments must be an object.`, 'INVALID_ARGS');
  }
  return args;
}

export function requiredString(raw, field, toolName) {
  const value = raw[field];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TeamWorkflowError(`${toolName}: ${field} must be a non-empty string.`, 'INVALID_ARGS');
  }
  return value.trim();
}

export function optionalString(raw, field, toolName) {
  const value = raw[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new TeamWorkflowError(`${toolName}: ${field} must be a string when supplied.`, 'INVALID_ARGS');
  return value;
}

export function optionalBoolean(raw, field, toolName) {
  const value = raw[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new TeamWorkflowError(`${toolName}: ${field} must be a boolean when supplied.`, 'INVALID_ARGS');
  return value;
}
