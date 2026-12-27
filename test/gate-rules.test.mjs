import assert from 'node:assert/strict';

import {
  SHELL_TOOL_NAMES, SHELL_TOOL_SET, SHELL_TOOL_ALIASES,
  classifyShellCommand, classifyProtectedVcsAction,
  roleToolBoundaryViolation, decideToolGate,
} from '../lib/gate-rules.js';

import { collect } from './helpers.mjs';

const collected = collect();
const { t } = collected;

function stateWithFinalPass() {
  return { lastReview: { verdict: 'pass', phase: 'implementation' } };
}

// A workflow exists but has no final Guardian pass yet.
function stateWithoutFinalPass() {
  return { lastReview: null };
}

t('shell tool names: exec_command + write_stdin are actual, aliases kept for compat', () => {
  assert.deepEqual([...SHELL_TOOL_NAMES].sort(), ['exec_command', 'write_stdin'].sort());
  assert.deepEqual([...SHELL_TOOL_ALIASES].sort(), ['bash', 'powershell', 'terminal'].sort());
  assert.ok(SHELL_TOOL_SET.has('exec_command'));
  assert.ok(SHELL_TOOL_SET.has('write_stdin'));
  assert.ok(SHELL_TOOL_SET.has('bash')); // legacy alias still classified
});

t('classifyShellCommand catches external-publish', () => {
  assert.equal(classifyShellCommand('bash', 'git push origin main')?.action, 'external-publish');
  assert.equal(classifyShellCommand('exec_command', 'npm publish')?.action, 'external-publish');
  assert.equal(classifyShellCommand('powershell', 'Invoke-RestMethod -Method Post https://x')?.action, 'external-publish');
});

t('classifyShellCommand catches dangerous operations', () => {
  assert.equal(classifyShellCommand('bash', 'rm -rf /tmp/x')?.action, 'dangerous-operation');
  assert.equal(classifyShellCommand('bash', 'git reset --hard HEAD~1')?.action, 'dangerous-operation');
  assert.equal(classifyShellCommand('powershell', 'Remove-Item -Recurse C:\\x')?.action, 'dangerous-operation');
});

t('classifyShellCommand ignores non-shell tools and benign commands', () => {
  assert.equal(classifyShellCommand('read', 'git push'), undefined);
  assert.equal(classifyShellCommand('bash', 'echo hello'), undefined);
});

t('classifyProtectedVcsAction detects commit and tag', () => {
  assert.equal(classifyProtectedVcsAction('bash', 'git commit -m x'), 'commit');
  assert.equal(classifyProtectedVcsAction('bash', 'git tag v1.0.0'), 'tag');
  assert.equal(classifyProtectedVcsAction('bash', 'git status'), undefined);
});

t('roleToolBoundaryViolation blocks guardian shell and name-based writes', () => {
  assert.match(roleToolBoundaryViolation('guardian', 'bash'), /禁止执行 shell/);
  assert.match(roleToolBoundaryViolation('guardian', 'edit'), /只读角色/);
  assert.equal(roleToolBoundaryViolation('guardian', 'read'), null);
});

t('roleToolBoundaryViolation judges the file tool by action', () => {
  assert.equal(roleToolBoundaryViolation('guardian', 'file', { action: 'read' }), null);
  assert.equal(roleToolBoundaryViolation('guardian', 'file', { action: 'stat' }), null);
  assert.match(roleToolBoundaryViolation('guardian', 'file', { action: 'copy' }), /只读角色/);
  assert.match(roleToolBoundaryViolation('guardian', 'file', { action: 'extract' }), /只读角色/);
  assert.match(roleToolBoundaryViolation('guardian', 'file', { action: 'delete' }), /只读角色/);
  // unknown action fails closed
  assert.match(roleToolBoundaryViolation('guardian', 'file', {}), /只读角色/);
});

t('roleToolBoundaryViolation blocks architect shell and coder/ops delegate + automation', () => {
  assert.match(roleToolBoundaryViolation('architect', 'bash'), /禁止执行 shell/);
  assert.match(roleToolBoundaryViolation('coder', 'agent'), /禁止调用委派/);
  assert.match(roleToolBoundaryViolation('ops', 'team-workflow_handoff'), /禁止调用委派/);
  assert.match(roleToolBoundaryViolation('coder', 'computer'), /禁止调用委派/);
  assert.match(roleToolBoundaryViolation('ops', 'automation'), /禁止调用委派/);
  assert.match(roleToolBoundaryViolation('coder', 'install_skill'), /禁止调用委派/);
  assert.equal(roleToolBoundaryViolation('coder', 'read'), null);
});

t('decideToolGate: commit before final pass blocked (all hitl modes) when workflow exists', () => {
  const state = stateWithoutFinalPass();
  for (const hitl of ['on', 'off', 'auto']) {
    const d = decideToolGate({ state, role: 'coder', toolName: 'bash', command: 'git commit -m x', hitl });
    assert.equal(d.block, true, `hitl=${hitl}`);
    assert.match(d.reason, /PASS_REQUIRED/);
  }
});

t('decideToolGate: external publish before final pass blocked (all hitl modes)', () => {
  const state = stateWithoutFinalPass();
  for (const hitl of ['on', 'off', 'auto']) {
    const d = decideToolGate({ state, role: 'ops', toolName: 'bash', command: 'git push', hitl });
    assert.equal(d.block, true, `hitl=${hitl}`);
    assert.match(d.reason, /PASS_REQUIRED/);
  }
});

t('decideToolGate: no workflow state (null) passes git commit/push through', () => {
  for (const command of ['git commit -m x', 'git push origin main', 'git tag v1.0.0']) {
    const d = decideToolGate({ state: null, role: 'coder', toolName: 'bash', command, hitl: 'on' });
    assert.equal(d.block, false, command);
  }
});

t('decideToolGate: dangerous command after final pass blocked only when hitl=on', () => {
  const state = stateWithFinalPass();
  assert.equal(decideToolGate({ state, role: 'coder', toolName: 'bash', command: 'rm -rf /tmp/x', hitl: 'on' }).block, true);
  assert.equal(decideToolGate({ state, role: 'coder', toolName: 'bash', command: 'rm -rf /tmp/x', hitl: 'off' }).block, false);
  assert.equal(decideToolGate({ state, role: 'coder', toolName: 'bash', command: 'rm -rf /tmp/x', hitl: 'auto' }).block, false);
});

t('decideToolGate: commit after final pass allowed when hitl=on (not a classification)', () => {
  const state = stateWithFinalPass();
  const d = decideToolGate({ state, role: 'coder', toolName: 'bash', command: 'git commit -m x', hitl: 'on' });
  assert.equal(d.block, false);
});

t('decideToolGate: write_stdin chars carrying git push is intercepted (m2)', () => {
  const state = stateWithFinalPass();
  const d = decideToolGate({ state, role: 'coder', toolName: 'write_stdin', command: 'git push origin main', hitl: 'on' });
  // external-publish after final pass + hitl on → hard block
  assert.equal(d.block, true);
  assert.match(d.reason, /HITL_APPROVAL_REQUIRED/);
});

t('decideToolGate: role boundary wins over everything', () => {
  const d = decideToolGate({ state: stateWithFinalPass(), role: 'guardian', toolName: 'bash', command: 'echo hi', hitl: 'off' });
  assert.equal(d.block, true);
  assert.match(d.reason, /禁止执行 shell/);
});

t('decideToolGate: guardian file copy is blocked via action', () => {
  const d = decideToolGate({ state: stateWithFinalPass(), role: 'guardian', toolName: 'file', command: undefined, hitl: 'off', toolInput: { action: 'copy' } });
  assert.equal(d.block, true);
  assert.match(d.reason, /只读角色/);
});

export const cases = collected.cases;
