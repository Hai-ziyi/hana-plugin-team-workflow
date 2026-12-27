import assert from 'node:assert/strict';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  recordPendingApproval, setApprovalOutcome, consumeApprovalGrant,
  pendingApprovalActions, openApprovalGrants, readApprovalActions, approvalFingerprint,
} from '../lib/team-approval.js';
import { classifyShellCommand } from '../lib/gate-rules.js';

import { collect } from './helpers.mjs';

const collected = collect();
const { t } = collected;

function tempWorkspace() {
  return mkdtempSync(join(tmpdir(), 'hana-tw-approval-'));
}

t('recordPendingApproval creates a pending action with a stable fingerprint', () => {
  const ws = tempWorkspace();
  const classification = classifyShellCommand('bash', 'git push origin main');
  const action = recordPendingApproval(ws, {
    workflowId: 'tw-1',
    mainSessionId: 'main-1',
    role: 'ops',
    toolName: 'bash',
    classification,
    command: 'git push origin main',
    createdAt: new Date().toISOString(),
  });
  assert.equal(action.status, 'pending');
  assert.equal(action.action, 'external-publish');
  assert.ok(action.id.startsWith('approval-'));
  assert.equal(pendingApprovalActions(ws, 'main-1').length, 1);
  assert.ok(existsSync(join(ws, '.hana', 'team-workflow', 'approvals.json')));
});

t('recordPendingApproval dedupes identical pending commands', () => {
  const ws = tempWorkspace();
  const classification = classifyShellCommand('bash', 'git push');
  const input = {
    workflowId: 'tw-1', mainSessionId: 'main-1', role: 'ops', toolName: 'bash',
    classification, command: 'git push', createdAt: new Date().toISOString(),
  };
  const a1 = recordPendingApproval(ws, input);
  const a2 = recordPendingApproval(ws, input);
  assert.equal(a1.id, a2.id);
  assert.equal(pendingApprovalActions(ws, 'main-1').length, 1);
});

t('one-shot grant: approve then consume exactly once', () => {
  const ws = tempWorkspace();
  const classification = classifyShellCommand('bash', 'git push');
  const created = recordPendingApproval(ws, {
    workflowId: 'tw-1', mainSessionId: 'main-1', role: 'ops', toolName: 'bash',
    classification, command: 'git push', createdAt: new Date().toISOString(),
  });
  const approved = setApprovalOutcome(ws, created.id, 'allowed-once', new Date().toISOString());
  assert.equal(approved.status, 'approved');
  assert.equal(openApprovalGrants(ws, 'main-1', 'ops').length, 1);

  const consumed = consumeApprovalGrant(ws, {
    mainSessionId: 'main-1', role: 'ops', toolName: 'bash', command: 'git push', at: new Date().toISOString(),
  });
  assert.equal(consumed.status, 'consumed');
  assert.equal(openApprovalGrants(ws, 'main-1', 'ops').length, 0);
  // Second consumption finds nothing.
  assert.equal(consumeApprovalGrant(ws, {
    mainSessionId: 'main-1', role: 'ops', toolName: 'bash', command: 'git push', at: new Date().toISOString(),
  }), undefined);
});

t('grant matching is exact on command and role', () => {
  const ws = tempWorkspace();
  const classification = classifyShellCommand('bash', 'git push origin main');
  recordPendingApproval(ws, {
    workflowId: 'tw-1', mainSessionId: 'main-1', role: 'ops', toolName: 'bash',
    classification, command: 'git push origin main', createdAt: new Date().toISOString(),
  });
  assert.equal(consumeApprovalGrant(ws, {
    mainSessionId: 'main-1', role: 'ops', toolName: 'bash', command: 'git push origin OTHER', at: new Date().toISOString(),
  }), undefined);
  assert.equal(consumeApprovalGrant(ws, {
    mainSessionId: 'main-1', role: 'coder', toolName: 'bash', command: 'git push origin main', at: new Date().toISOString(),
  }), undefined);
});

t('setApprovalOutcome rejected marks rejected and clears pending', () => {
  const ws = tempWorkspace();
  const classification = classifyShellCommand('bash', 'git push');
  const created = recordPendingApproval(ws, {
    workflowId: 'tw-1', mainSessionId: 'main-1', role: 'ops', toolName: 'bash',
    classification, command: 'git push', createdAt: new Date().toISOString(),
  });
  const rejected = setApprovalOutcome(ws, created.id, 'rejected', new Date().toISOString());
  assert.equal(rejected.status, 'rejected');
  assert.equal(pendingApprovalActions(ws, 'main-1').length, 0);
});

t('approvalFingerprint normalizes whitespace and case', () => {
  const a = approvalFingerprint({ mainSessionId: 'm', role: 'ops', toolName: 'bash', command: 'git push  origin' });
  const b = approvalFingerprint({ mainSessionId: 'm', role: 'ops', toolName: 'bash', command: '  git push origin ' });
  assert.equal(a, b);
});

t('readApprovalActions returns a detached copy', () => {
  const ws = tempWorkspace();
  const actions = readApprovalActions(ws);
  assert.deepEqual(actions, []);
});

export const cases = collected.cases;
