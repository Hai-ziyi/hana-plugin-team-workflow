/**
 * One-shot HITL approval ledger (`.hana/team-workflow/approvals.json`).
 *
 * The `tool_call` extension records a pending approval for an exact blocked
 * shell command; the orchestrating Agent calls team-workflow_request_approval,
 * and the next matching call consumes the one-shot grant. Matching is exact on
 * root session, caller role, tool name and normalized command.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { withFileLockSync, teamWorkflowDir } from './store.js';

export const APPROVALS_FILENAME = 'approvals.json';

function approvalsPath(workspace) {
  return join(teamWorkflowDir(workspace), APPROVALS_FILENAME);
}

function emptyStore() {
  return { version: 1, actions: [] };
}

function load(workspace) {
  const path = approvalsPath(workspace);
  if (!existsSync(path)) return emptyStore();
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`team approval: cannot parse ${path}: ${error.message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || parsed.version !== 1 || !Array.isArray(parsed.actions)) {
    throw new Error(`team approval: ${path} is not a version 1 approval store`);
  }
  return parsed;
}

function save(workspace, store) {
  const dir = teamWorkflowDir(workspace);
  mkdirSync(dir, { recursive: true });
  const path = approvalsPath(workspace);
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
  renameSync(temp, path);
}

function normalizeCommand(command) {
  return String(command ?? '').replace(/\r\n/g, '\n').trim().replace(/[ \t]+/g, ' ');
}

export function approvalFingerprint(input) {
  return createHash('sha256')
    .update(`${input.mainSessionId}\n${input.role}\n${input.toolName}\n${normalizeCommand(input.command)}`)
    .digest('hex');
}

export function readApprovalActions(workspace) {
  return [...load(workspace).actions];
}

export function pendingApprovalActions(workspace, mainSessionId) {
  return readApprovalActions(workspace).filter((a) => a.mainSessionId === mainSessionId && a.status === 'pending');
}

export function openApprovalGrants(workspace, mainSessionId, role) {
  return readApprovalActions(workspace).filter((a) => a.mainSessionId === mainSessionId
    && a.status === 'approved'
    && (role === undefined || a.role === role));
}

/** Record or reuse the pending approval for an exact blocked operation. */
export function recordPendingApproval(workspace, input) {
  return withFileLockSync(approvalsPath(workspace), () => {
    const store = load(workspace);
    const fingerprint = approvalFingerprint(input);
    const existing = store.actions.find((a) => a.status === 'pending' && approvalFingerprint(a) === fingerprint);
    if (existing !== undefined) return existing;
    const action = {
      id: `approval-${randomUUID()}`,
      workflowId: input.workflowId,
      mainSessionId: input.mainSessionId,
      role: input.role,
      toolName: input.toolName,
      callId: input.callId ?? null,
      action: input.classification.action,
      label: input.classification.label,
      command: input.command,
      reason: `团队工作流 ${input.workflowId} 的 ${input.role} 请求执行${input.classification.label}：${String(input.command).slice(0, 500)}`,
      createdAt: input.createdAt,
      status: 'pending',
    };
    store.actions.push(action);
    save(workspace, store);
    return action;
  });
}

/** Mark a pending action as decided (approved / rejected / retryable outcome). */
export function setApprovalOutcome(workspace, id, outcome, at) {
  return withFileLockSync(approvalsPath(workspace), () => {
    const store = load(workspace);
    const index = store.actions.findIndex((a) => a.id === id);
    if (index < 0) throw new Error(`team approval: unknown approval id ${id}`);
    const current = store.actions[index];
    const next = {
      ...current,
      status: outcome === 'allowed-once' ? 'approved' : outcome === 'rejected' ? 'rejected' : current.status,
      decidedAt: at,
      lastOutcome: outcome,
    };
    store.actions.splice(index, 1, next);
    save(workspace, store);
    return next;
  });
}

/** Match an approved one-shot grant and consume it. */
export function consumeApprovalGrant(workspace, input) {
  return withFileLockSync(approvalsPath(workspace), () => {
    const store = load(workspace);
    const fingerprint = approvalFingerprint(input);
    const index = store.actions.findIndex((a) => a.status === 'approved' && approvalFingerprint(a) === fingerprint);
    if (index < 0) return undefined;
    const current = store.actions[index];
    const next = { ...current, status: 'consumed', consumedAt: input.at, lastOutcome: 'allowed-once' };
    store.actions.splice(index, 1, next);
    save(workspace, store);
    return next;
  });
}
