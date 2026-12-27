import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createWorkflowState } from '../lib/workflow-core.js';
import { bootstrapTeamMemory } from '../lib/team-memory.js';
import { saveWorkflowState, writeRoleIndex } from '../lib/store.js';
import {
  recordPendingApproval, setApprovalOutcome, readApprovalActions, approvalFingerprint,
} from '../lib/team-approval.js';
import { classifyShellCommand } from '../lib/gate-rules.js';

import { collect } from './helpers.mjs';

const collected = collect();
const { t } = collected;

const gateModule = await import('../extensions/gate.js');
const gateFactory = gateModule.default;

function makePi() {
  const handlers = {};
  return {
    handlers,
    on(event, fn) { handlers[event] = fn; },
  };
}

function ctxFor(ws, sessionPath) {
  return {
    sessionManager: {
      getCwd: () => ws,
      getSessionFile: () => sessionPath,
    },
  };
}

const ROLE_PATH = '/s/role';
const MAIN_PATH = '/s/main';

/**
 * Build a workspace with a workflow state (mainSessionId main-1), memory, and a
 * role index. `role` registers ROLE_PATH as that role; `registerMain` maps
 * MAIN_PATH → main-1.
 */
function setupWorkspace({ role = null, registerMain = false, withFinalPass = false, withMemory = true } = {}) {
  const ws = mkdtempSync(join(tmpdir(), 'hana-tw-gate-'));
  const mainSessionId = 'main-1';
  let state = createWorkflowState({
    workflowId: 'tw-gate', mainSessionId, workspace: ws, title: 'T', request: 'R',
    changeType: 'new-feature', confirmedSmallBug: false, localOnly: false, now: new Date().toISOString(),
  });
  if (withFinalPass) {
    state = { ...state, lastReview: { verdict: 'pass', phase: 'implementation' } };
  }
  if (withMemory) bootstrapTeamMemory(ws, state, new Date().toISOString());
  saveWorkflowState(state);
  const index = { main: {}, roles: {} };
  if (role) index.roles[ROLE_PATH] = { role, sessionId: 's1', agentId: 'a1', mainSessionId };
  if (registerMain) index.main[MAIN_PATH] = mainSessionId;
  writeRoleIndex(ws, index);
  return { ws, mainSessionId, state };
}

// ── registration: tool_call only, no system-prompt replacement path ─────────

t('gate factory registers only tool_call and never before_agent_start', () => {
  const pi = makePi();
  // The main-session context is fully resolved here, so a legacy
  // before_agent_start handler would have had every reason to run.
  const { ws } = setupWorkspace({ registerMain: true });
  gateFactory(pi);
  assert.deepEqual(Object.keys(pi.handlers), ['tool_call']);
  assert.equal(pi.handlers.before_agent_start, undefined);
  assert.equal(typeof pi.handlers.tool_call, 'function');
  // An allowed main-session tool call returns no prompt-bearing payload.
  const res = pi.handlers.tool_call({ toolName: 'read', input: { path: 'README.md' } }, ctxFor(ws, MAIN_PATH));
  assert.equal(res, undefined);
  assert.equal(res?.systemPrompt, undefined);
});

// ── tool_call (B2 + hard gate) ─────────────────────────────────────────────

t('tool_call blocks git commit before final pass for a main session', () => {
  const { ws } = setupWorkspace({ registerMain: true });
  const pi = makePi();
  gateFactory(pi);
  const res = pi.handlers.tool_call({ toolName: 'bash', input: { command: 'git commit -m x' } }, ctxFor(ws, MAIN_PATH));
  assert.equal(res.block, true);
  assert.match(res.reason, /PASS_REQUIRED/);
});

t('tool_call does not block when there is no workflow (unknown session)', () => {
  const { ws } = setupWorkspace({ registerMain: true });
  const pi = makePi();
  gateFactory(pi);
  const res = pi.handlers.tool_call({ toolName: 'bash', input: { command: 'git commit -m x' } }, ctxFor(ws, '/s/unrelated'));
  assert.equal(res, undefined);
});

t('tool_call does not block a different session in the same workspace', () => {
  const { ws } = setupWorkspace({ registerMain: true });
  const pi = makePi();
  gateFactory(pi);
  // Another session in the same workspace, not the recorded main, not a role.
  const res = pi.handlers.tool_call({ toolName: 'bash', input: { command: 'git push origin main' } }, ctxFor(ws, '/s/another'));
  assert.equal(res, undefined);
});

t('tool_call blocks dangerous shell and records pending approval (hitl on)', () => {
  const { ws } = setupWorkspace({ role: 'coder', withFinalPass: true });
  const pi = makePi();
  gateFactory(pi);
  const res = pi.handlers.tool_call({ toolName: 'bash', input: { command: 'rm -rf /tmp/x' } }, ctxFor(ws, ROLE_PATH));
  assert.equal(res.block, true);
  assert.match(res.reason, /HITL_APPROVAL_REQUIRED/);
  assert.ok(existsSync(join(ws, '.hana', 'team-workflow', 'approvals.json')));
  const approvals = JSON.parse(readFileSync(join(ws, '.hana', 'team-workflow', 'approvals.json'), 'utf8'));
  assert.equal(approvals.actions.length, 1);
  assert.equal(approvals.actions[0].status, 'pending');
});

t('tool_call blocks guardian shell even with hitl off', () => {
  const { ws } = setupWorkspace({ role: 'guardian', withFinalPass: true });
  const pi = makePi();
  gateFactory(pi);
  const res = pi.handlers.tool_call({ toolName: 'bash', input: { command: 'echo hi' } }, ctxFor(ws, ROLE_PATH));
  assert.equal(res.block, true);
  assert.match(res.reason, /禁止执行 shell/);
});

t('tool_call blocks guardian file copy via action (m1)', () => {
  const { ws } = setupWorkspace({ role: 'guardian', withFinalPass: true });
  const pi = makePi();
  gateFactory(pi);
  const res = pi.handlers.tool_call({ toolName: 'file', input: { action: 'copy', path: 'x' } }, ctxFor(ws, ROLE_PATH));
  assert.equal(res.block, true);
  assert.match(res.reason, /只读角色/);
});

t('tool_call allows guardian file read via action (m1)', () => {
  const { ws } = setupWorkspace({ role: 'guardian', withFinalPass: true });
  const pi = makePi();
  gateFactory(pi);
  const res = pi.handlers.tool_call({ toolName: 'file', input: { action: 'read', path: 'x' } }, ctxFor(ws, ROLE_PATH));
  assert.equal(res, undefined);
});

t('tool_call intercepts write_stdin chars carrying git push (m2)', () => {
  const { ws } = setupWorkspace({ role: 'coder', withFinalPass: true });
  const pi = makePi();
  gateFactory(pi);
  const res = pi.handlers.tool_call({ toolName: 'write_stdin', input: { chars: 'git push origin main\n' } }, ctxFor(ws, ROLE_PATH));
  assert.equal(res.block, true);
  assert.match(res.reason, /HITL_APPROVAL_REQUIRED/);
});

t('tool_call is defensive when ctx has no cwd', () => {
  const pi = makePi();
  gateFactory(pi);
  assert.equal(pi.handlers.tool_call({ toolName: 'bash', input: { command: 'git push' } }, { sessionManager: {} }), undefined);
});

// ── one-shot approval grant consumption ─────────────────────────────────────

t('approved grant is consumed by the next matching tool_call, allowing exactly one retry (main session)', () => {
  const { ws } = setupWorkspace({ registerMain: true });
  const pi = makePi();
  gateFactory(pi);
  const call = () => pi.handlers.tool_call({ toolName: 'bash', input: { command: 'rm -rf /tmp/x' } }, ctxFor(ws, MAIN_PATH));

  // 1st call: lexically dangerous, hitl=on (default) → blocked, pending recorded.
  const first = call();
  assert.equal(first.block, true);
  assert.match(first.reason, /TEAM_HITL_APPROVAL_REQUIRED/);
  let actions = readApprovalActions(ws);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].status, 'pending');
  assert.equal(actions[0].mainSessionId, 'main-1');
  assert.equal(actions[0].role, 'orchestrator');
  assert.equal(actions[0].toolName, 'bash');
  assert.equal(actions[0].command, 'rm -rf /tmp/x');
  const approvalId = actions[0].id;
  assert.ok(first.reason.includes(`[${approvalId}]`));

  // Retry before approval: still blocked; the pending action is reused, not consumed.
  const beforeApproval = call();
  assert.equal(beforeApproval.block, true);
  assert.match(beforeApproval.reason, /TEAM_HITL_APPROVAL_REQUIRED/);
  actions = readApprovalActions(ws);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].id, approvalId);
  assert.equal(actions[0].status, 'pending');
  assert.equal(actions[0].consumedAt, undefined);

  // What team-workflow_request_approval does after Hana's permission pipeline passes.
  const approved = setApprovalOutcome(ws, approvalId, 'allowed-once', new Date().toISOString());
  assert.equal(approved.status, 'approved');

  // Matching retry: the gate consumes the grant and lets this one call through.
  const retry = call();
  assert.equal(retry, undefined);
  actions = readApprovalActions(ws);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].id, approvalId);
  assert.equal(actions[0].status, 'consumed');
  assert.equal(typeof actions[0].consumedAt, 'string');
  assert.ok(actions[0].consumedAt.length > 0);
  assert.equal(actions[0].lastOutcome, 'allowed-once');

  // Third identical call: the grant is gone → blocked again with a NEW pending.
  const third = call();
  assert.equal(third.block, true);
  assert.match(third.reason, /TEAM_HITL_APPROVAL_REQUIRED/);
  actions = readApprovalActions(ws);
  assert.equal(actions.length, 2);
  assert.equal(actions[0].id, approvalId);
  assert.equal(actions[0].status, 'consumed');
  assert.equal(actions[1].status, 'pending');
  assert.notEqual(actions[1].id, approvalId);
  assert.equal(actions[1].command, 'rm -rf /tmp/x');
  assert.ok(third.reason.includes(`[${actions[1].id}]`));
});

t('role session (coder) consumes an approved grant and is allowed exactly once', () => {
  const { ws } = setupWorkspace({ role: 'coder', withFinalPass: true });
  const pi = makePi();
  gateFactory(pi);
  const retryEvent = () => ({ toolName: 'bash', input: { command: 'rm -rf /tmp/x' } });

  const blocked = pi.handlers.tool_call(retryEvent(), ctxFor(ws, ROLE_PATH));
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /TEAM_HITL_APPROVAL_REQUIRED/);
  let actions = readApprovalActions(ws);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].role, 'coder');
  assert.equal(actions[0].mainSessionId, 'main-1');
  assert.equal(actions[0].status, 'pending');

  // The handoff prompt offers this approved grant to the coder role to retry once.
  setApprovalOutcome(ws, actions[0].id, 'allowed-once', new Date().toISOString());
  assert.equal(readApprovalActions(ws)[0].status, 'approved');

  const retry = pi.handlers.tool_call(retryEvent(), ctxFor(ws, ROLE_PATH));
  assert.equal(retry, undefined);
  actions = readApprovalActions(ws);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].role, 'coder');
  assert.equal(actions[0].status, 'consumed');
  assert.ok(actions[0].consumedAt);
  assert.equal(actions[0].lastOutcome, 'allowed-once');
});

t('grant matching normalizes command whitespace and CRLF like normalizeCommand', () => {
  const { ws } = setupWorkspace({ role: 'coder', withFinalPass: true });
  const approvedCommand = '  rm   -rf    /tmp/x \r\n';
  const normalizedCommand = 'rm -rf /tmp/x';
  const classification = classifyShellCommand('bash', approvedCommand);
  assert.equal(classification?.action, 'dangerous-operation');
  assert.equal(classification.label, classifyShellCommand('bash', normalizedCommand).label);

  const created = recordPendingApproval(ws, {
    workflowId: 'tw-gate', mainSessionId: 'main-1', role: 'coder', toolName: 'bash',
    classification, command: approvedCommand, createdAt: new Date().toISOString(),
  });
  setApprovalOutcome(ws, created.id, 'allowed-once', new Date().toISOString());
  assert.equal(
    approvalFingerprint(created),
    approvalFingerprint({ mainSessionId: 'main-1', role: 'coder', toolName: 'bash', command: normalizedCommand }),
  );

  const pi = makePi();
  gateFactory(pi);
  const res = pi.handlers.tool_call({ toolName: 'bash', input: { command: normalizedCommand } }, ctxFor(ws, ROLE_PATH));
  assert.equal(res, undefined);
  const actions = readApprovalActions(ws);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].id, created.id);
  assert.equal(actions[0].status, 'consumed');
  assert.ok(actions[0].consumedAt);
});

t('PASS_REQUIRED still blocks protected commands and never consumes a matching approved grant', () => {
  // external-publish (git push) without a final pass takes the PASS_REQUIRED
  // branch, which carries no classification and therefore must not consume.
  const push = setupWorkspace({ registerMain: true });
  const pushCommand = 'git push origin main';
  const pushClassification = classifyShellCommand('bash', pushCommand);
  assert.equal(pushClassification?.action, 'external-publish');
  const pushGrant = recordPendingApproval(push.ws, {
    workflowId: 'tw-gate', mainSessionId: 'main-1', role: 'orchestrator', toolName: 'bash',
    classification: pushClassification, command: pushCommand, createdAt: new Date().toISOString(),
  });
  setApprovalOutcome(push.ws, pushGrant.id, 'allowed-once', new Date().toISOString());

  const pi = makePi();
  gateFactory(pi);
  const pushRes = pi.handlers.tool_call({ toolName: 'bash', input: { command: pushCommand } }, ctxFor(push.ws, MAIN_PATH));
  assert.equal(pushRes.block, true);
  assert.match(pushRes.reason, /TEAM_WORKFLOW_PASS_REQUIRED/);
  assert.doesNotMatch(pushRes.reason, /TEAM_HITL_APPROVAL_REQUIRED/);
  assert.doesNotMatch(pushRes.reason, /\[approval-/);
  let pushActions = readApprovalActions(push.ws);
  assert.equal(pushActions.length, 1);
  assert.equal(pushActions[0].id, pushGrant.id);
  assert.equal(pushActions[0].status, 'approved');
  assert.equal(pushActions[0].consumedAt, undefined);

  // Protected VCS (git commit) without a final pass behaves the same even with a
  // pre-built approved grant whose fingerprint matches exactly.
  const commit = setupWorkspace({ registerMain: true });
  const commitCommand = 'git commit -m x';
  const commitClassification = classifyShellCommand('bash', commitCommand)
    ?? { action: 'dangerous-operation', label: 'protected VCS fixture' };
  const commitGrant = recordPendingApproval(commit.ws, {
    workflowId: 'tw-gate', mainSessionId: 'main-1', role: 'orchestrator', toolName: 'bash',
    classification: commitClassification, command: commitCommand, createdAt: new Date().toISOString(),
  });
  setApprovalOutcome(commit.ws, commitGrant.id, 'allowed-once', new Date().toISOString());

  const commitRes = pi.handlers.tool_call({ toolName: 'bash', input: { command: commitCommand } }, ctxFor(commit.ws, MAIN_PATH));
  assert.equal(commitRes.block, true);
  assert.match(commitRes.reason, /TEAM_WORKFLOW_PASS_REQUIRED/);
  assert.doesNotMatch(commitRes.reason, /\[approval-/);
  const commitActions = readApprovalActions(commit.ws);
  assert.equal(commitActions.length, 1);
  assert.equal(commitActions[0].id, commitGrant.id);
  assert.equal(commitActions[0].status, 'approved');
  assert.equal(commitActions[0].consumedAt, undefined);
});

t('approved grants with a different command or role are not consumed and the call records a new pending', () => {
  // Command mismatch: same role/tool/session, different normalized command.
  {
    const { ws } = setupWorkspace({ role: 'coder', withFinalPass: true });
    const approvedCommand = 'rm -rf /tmp/approved';
    const blockedCommand = 'rm -rf /tmp/other';
    const created = recordPendingApproval(ws, {
      workflowId: 'tw-gate', mainSessionId: 'main-1', role: 'coder', toolName: 'bash',
      classification: classifyShellCommand('bash', approvedCommand),
      command: approvedCommand, createdAt: new Date().toISOString(),
    });
    setApprovalOutcome(ws, created.id, 'allowed-once', new Date().toISOString());

    const pi = makePi();
    gateFactory(pi);
    const res = pi.handlers.tool_call({ toolName: 'bash', input: { command: blockedCommand } }, ctxFor(ws, ROLE_PATH));
    assert.equal(res.block, true);
    assert.match(res.reason, /TEAM_HITL_APPROVAL_REQUIRED/);
    const actions = readApprovalActions(ws);
    assert.equal(actions.length, 2);
    const original = actions.find((a) => a.id === created.id);
    assert.equal(original.status, 'approved');
    assert.equal(original.consumedAt, undefined);
    const pending = actions.find((a) => a.id !== created.id);
    assert.equal(pending.status, 'pending');
    assert.equal(pending.command, blockedCommand);
    assert.ok(res.reason.includes(`[${pending.id}]`));
  }

  // Role mismatch: same command/tool/session, grant approved for another role.
  {
    const { ws } = setupWorkspace({ role: 'coder', withFinalPass: true });
    const command = 'rm -rf /tmp/x';
    const created = recordPendingApproval(ws, {
      workflowId: 'tw-gate', mainSessionId: 'main-1', role: 'ops', toolName: 'bash',
      classification: classifyShellCommand('bash', command),
      command, createdAt: new Date().toISOString(),
    });
    setApprovalOutcome(ws, created.id, 'allowed-once', new Date().toISOString());

    const pi = makePi();
    gateFactory(pi);
    const res = pi.handlers.tool_call({ toolName: 'bash', input: { command } }, ctxFor(ws, ROLE_PATH));
    assert.equal(res.block, true);
    assert.match(res.reason, /TEAM_HITL_APPROVAL_REQUIRED/);
    const actions = readApprovalActions(ws);
    assert.equal(actions.length, 2);
    const original = actions.find((a) => a.id === created.id);
    assert.equal(original.role, 'ops');
    assert.equal(original.status, 'approved');
    assert.equal(original.consumedAt, undefined);
    const pending = actions.find((a) => a.id !== created.id);
    assert.equal(pending.status, 'pending');
    assert.equal(pending.role, 'coder');
    assert.equal(pending.command, command);
  }
});

t('role boundary block does not consume a matching approved grant', () => {
  const { ws } = setupWorkspace({ role: 'guardian', withFinalPass: true });
  const command = 'rm -rf /tmp/x';
  const created = recordPendingApproval(ws, {
    workflowId: 'tw-gate', mainSessionId: 'main-1', role: 'guardian', toolName: 'bash',
    classification: classifyShellCommand('bash', command),
    command, createdAt: new Date().toISOString(),
  });
  setApprovalOutcome(ws, created.id, 'allowed-once', new Date().toISOString());

  const pi = makePi();
  gateFactory(pi);
  const res = pi.handlers.tool_call({ toolName: 'bash', input: { command } }, ctxFor(ws, ROLE_PATH));
  assert.equal(res.block, true);
  assert.match(res.reason, /禁止执行 shell/);
  assert.doesNotMatch(res.reason, /\[approval-/);
  const actions = readApprovalActions(ws);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].id, created.id);
  assert.equal(actions[0].status, 'approved');
  assert.equal(actions[0].consumedAt, undefined);
});

export const cases = collected.cases;
