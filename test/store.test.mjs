import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  withFileLockSync, saveWorkflowState, loadWorkflowState, workflowStatePath,
  appendHistoryFile, readRoleIndex, writeRoleIndex, readHitl, writeHitl, teamWorkflowDir,
} from '../lib/store.js';
import { createWorkflowState } from '../lib/workflow-core.js';

import { collect } from './helpers.mjs';

const collected = collect();
const { t } = collected;

function tempWorkspace() {
  return mkdtempSync(join(tmpdir(), 'hana-tw-store-'));
}

t('withFileLockSync runs the critical section and releases the lock', () => {
  const ws = tempWorkspace();
  const target = join(ws, 'x.json');
  let ran = 0;
  withFileLockSync(target, () => { ran++; });
  withFileLockSync(target, () => { ran++; });
  assert.equal(ran, 2);
  assert.ok(!existsSync(`${target}.lock`));
});

t('saveWorkflowState + loadWorkflowState round-trips atomically', () => {
  const ws = tempWorkspace();
  const state = createWorkflowState({
    workflowId: 'tw-s', mainSessionId: 'main-1', workspace: ws, title: 'T', request: 'R',
    changeType: 'new-feature', confirmedSmallBug: false, localOnly: false, now: new Date().toISOString(),
  });
  saveWorkflowState(state);
  const loaded = loadWorkflowState(ws, 'main-1');
  assert.equal(loaded.workflowId, 'tw-s');
  assert.equal(loaded.nextRole, 'architect');
  assert.ok(existsSync(workflowStatePath(ws, 'main-1')));
});

t('loadWorkflowState returns undefined when missing', () => {
  const ws = tempWorkspace();
  assert.equal(loadWorkflowState(ws, 'nope'), undefined);
});

t('appendHistoryFile uses wx and never overwrites', () => {
  const ws = tempWorkspace();
  const first = appendHistoryFile(ws, 'tw-h', 'TASK-0001-plan-r1.md', 'v1');
  const second = appendHistoryFile(ws, 'tw-h', 'TASK-0001-plan-r1.md', 'v2');
  assert.equal(first, true);
  assert.equal(second, false);
  const content = readFileSync(join(teamWorkflowDir(ws), 'history', 'tw-h', 'TASK-0001-plan-r1.md'), 'utf8');
  assert.equal(content, 'v1');
});

t('role index round-trips main and role mappings', () => {
  const ws = tempWorkspace();
  const index = { main: { '/s/main': 'main-1' }, roles: { '/s/role': { role: 'coder', sessionId: 's1', agentId: 'a1', mainSessionId: 'main-1' } } };
  writeRoleIndex(ws, index);
  const read = readRoleIndex(ws);
  assert.equal(read.main['/s/main'], 'main-1');
  assert.equal(read.roles['/s/role'].role, 'coder');
});

t('readRoleIndex returns empty index when missing', () => {
  const ws = tempWorkspace();
  assert.deepEqual(readRoleIndex(ws), { main: {}, roles: {} });
});

t('readHitl defaults to on and round-trips off/auto', () => {
  const ws = tempWorkspace();
  assert.equal(readHitl(ws), 'on');
  writeHitl(ws, 'off');
  assert.equal(readHitl(ws), 'off');
  writeHitl(ws, 'auto');
  assert.equal(readHitl(ws), 'auto');
  writeHitl(ws, 'bogus');
  assert.equal(readHitl(ws), 'on');
});

export const cases = collected.cases;
