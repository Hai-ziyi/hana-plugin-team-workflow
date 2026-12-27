/**
 * Team-workflow hard gate (Pi SDK extension).
 *
 * The extension factory receives only `pi`; event handlers receive `(event, ctx)`
 * where `ctx` is the Pi SDK session context (NOT the plugin HanaToolContext).
 * This module therefore never touches ctx.resources / ctx.config / ctx.bus and
 * never keeps plugin ctx in a module-level singleton. It reads `.hana/team-workflow`
 * through the synchronous raw-fs helpers (store / team-approval / team-memory).
 *
 * It registers EXACTLY ONE handler: `tool_call`. It deliberately registers no
 * pre-agent prompt hook and never reads or returns a system prompt: in
 * @earendil-works/pi-coding-agent, the pre-agent result's `systemPrompt` is a
 * complete replacement for the turn's system prompt, not an append. The
 * main-session protocol lives in skills/team-workflow/SKILL.md, and the
 * orchestrator pulls its memory slice by calling team-workflow_read_memory.
 */

import { decideToolGate } from '../lib/gate-rules.js';
import { consumeApprovalGrant, recordPendingApproval } from '../lib/team-approval.js';
import {
  readRoleIndex, loadWorkflowState, readHitl, saveWorkflowState,
} from '../lib/store.js';

function cwdOf(ctx) {
  try {
    const c = ctx?.sessionManager?.getCwd?.();
    if (typeof c === 'string' && c.trim() !== '') return c;
  } catch { /* fall through */ }
  const c = ctx?.cwd;
  return typeof c === 'string' && c.trim() !== '' ? c : null;
}

function sessionPathOf(ctx) {
  try {
    const p = ctx?.sessionManager?.getSessionFile?.();
    if (typeof p === 'string' && p.trim() !== '') return p;
  } catch { /* fall through */ }
  const p = ctx?.sessionPath;
  return typeof p === 'string' && p.trim() !== '' ? p : null;
}

function toolNameOf(event) {
  return event?.toolName || event?.name || event?.tool?.name || null;
}

function rawInputOf(event) {
  return event?.input ?? event?.arguments ?? event?.params ?? null;
}

function shellCommandOf(event) {
  const input = rawInputOf(event);
  if (typeof input === 'string') return input;
  if (input && typeof input === 'object') {
    for (const key of ['command', 'cmd', 'script', 'code', 'chars', 'input', 'text', 'prompt']) {
      if (typeof input[key] === 'string' && input[key].trim() !== '') return input[key];
    }
  }
  return undefined;
}

/**
 * Resolve the gate context only for a session the plugin owns: either the
 * current sessionPath is a recorded role session, or it is the recorded main
 * session of a workflow. Any other (unrelated / no-workflow) session returns
 * null so the gate is skipped entirely.
 */
function resolveGateContext(ctx) {
  const cwd = cwdOf(ctx);
  if (!cwd) return null;
  const sessionPath = sessionPathOf(ctx);
  const index = readRoleIndex(cwd);
  const roleInfo = sessionPath ? index.roles[sessionPath] : null;
  const mappedMain = sessionPath ? index.main[sessionPath] : null;
  if (!roleInfo && !mappedMain) return null; // no workflow ownership → skip
  const mainSessionId = roleInfo?.mainSessionId ?? mappedMain ?? null;
  const state = mainSessionId ? loadWorkflowState(cwd, mainSessionId) : undefined;
  return {
    cwd,
    sessionPath,
    role: roleInfo?.role ?? null,
    mainSessionId: state?.mainSessionId ?? mainSessionId ?? null,
    state: state ?? null,
    hitl: readHitl(cwd),
  };
}

export default function (pi) {
  pi.on('tool_call', (event, ctx) => {
    try {
      const gate = resolveGateContext(ctx);
      if (!gate) return undefined;
      const toolName = toolNameOf(event);
      const command = shellCommandOf(event);
      const decision = decideToolGate({
        state: gate.state,
        role: gate.role,
        toolName,
        command,
        hitl: gate.hitl,
        toolInput: rawInputOf(event),
      });
      if (!decision.block) return undefined;

      // For a lexical hitl classification, a previously approved one-shot grant
      // for this exact operation is consumed first and lets this retry through.
      // Only when no grant matches do we persist the pending approval and set lastError.
      if (decision.classification) {
        const now = new Date().toISOString();
        const consumed = consumeApprovalGrant(gate.cwd, {
          mainSessionId: gate.mainSessionId ?? 'unknown',
          role: gate.role ?? 'orchestrator',
          toolName: toolName ?? 'unknown',
          command: command ?? '',
          at: now,
        });
        if (consumed) return undefined;
        const action = recordPendingApproval(gate.cwd, {
          workflowId: gate.state?.workflowId ?? 'unknown',
          mainSessionId: gate.mainSessionId ?? 'unknown',
          role: gate.role ?? 'orchestrator',
          toolName: toolName ?? 'unknown',
          classification: decision.classification,
          command: command ?? '',
          createdAt: now,
        });
        if (gate.state && gate.mainSessionId) {
          saveWorkflowState({
            ...gate.state,
            lastError: `HITL approval required (${action.id}): ${action.label}. The blocked command has not executed; call team-workflow_request_approval before continuing.`,
            updatedAt: now,
          });
        }
        return { block: true, reason: `${decision.reason} [${action.id}]` };
      }

      return { block: true, reason: decision.reason };
    } catch {
      // The gate must never break the tool pipeline.
      return undefined;
    }
  });
}
