import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createWorkflowState } from '../lib/workflow-core.js';
import {
  addTeamMemory, bootstrapTeamMemory, buildMemorySliceText, loadTeamMemory,
  readTeamMemory, redactSecrets, teamMemoryPath, upsertMemoryEntry, saveTeamMemory,
  MAX_ENTRIES_PER_LAYER, MAX_ENTRY_CHARS,
} from '../lib/team-memory.js';
import { syncWorkflowMemory } from '../lib/team-memory.js';
import { recordGuardianReview, recordRoleCompletion } from '../lib/workflow-core.js';
import { saveWorkflowState } from '../lib/store.js';

import { collect } from './helpers.mjs';

const collected = collect();
const { t } = collected;

function tempWorkspace() {
  return mkdtempSync(join(tmpdir(), 'hana-tw-mem-'));
}

function workflow(ws) {
  return createWorkflowState({
    workflowId: 'tw-mem', mainSessionId: 'main-1', workspace: ws, title: 'T', request: 'R',
    changeType: 'new-feature', confirmedSmallBug: false, localOnly: false, now: new Date().toISOString(),
  });
}

t('redactSecrets removes common token shapes', () => {
  assert.match(redactSecrets('use ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345'), /\[REDACTED:github-token\]/);
  assert.match(redactSecrets('token: supersecretvalue123'), /\[REDACTED\]/);
  assert.doesNotMatch(redactSecrets('just a normal sentence'), /REDACTED/);
});

t('bootstrapTeamMemory writes project facts and default consensus', () => {
  const ws = tempWorkspace();
  const state = workflow(ws);
  const store = bootstrapTeamMemory(ws, state, new Date().toISOString());
  assert.ok(store.project.some((e) => e.text.includes('项目：')));
  assert.ok(store.project.some((e) => e.text.includes('技术栈：')));
  assert.ok(store.consensus.some((e) => e.category === 'review'));
  assert.ok(existsSync(teamMemoryPath(ws)));
});

t('upsertMemoryEntry dedupes by fingerprint and bumps seenCount', () => {
  const ws = tempWorkspace();
  const store = loadTeamMemory(ws);
  const r1 = upsertMemoryEntry(store, 'project', { text: 'same text', tags: ['a'] });
  const r2 = upsertMemoryEntry(store, 'project', { text: 'same text', tags: ['b'] });
  assert.equal(r1.deduped, false);
  assert.equal(r2.deduped, true);
  assert.equal(store.project.length, 1);
  assert.equal(store.project[0].seenCount, 2);
});

t('consensus layer compacts to MAX_ENTRIES_PER_LAYER', () => {
  const ws = tempWorkspace();
  const store = loadTeamMemory(ws);
  for (let i = 0; i < MAX_ENTRIES_PER_LAYER + 10; i++) {
    upsertMemoryEntry(store, 'consensus', { text: `entry-${i}`, category: 'general' });
  }
  assert.ok(store.consensus.length <= MAX_ENTRIES_PER_LAYER);
  assert.ok(store.stats.pruned > 0);
});

t('entries are clipped to MAX_ENTRY_CHARS', () => {
  const ws = tempWorkspace();
  const store = loadTeamMemory(ws);
  const long = 'x'.repeat(MAX_ENTRY_CHARS + 500);
  upsertMemoryEntry(store, 'project', { text: long });
  assert.ok(store.project[0].text.length <= MAX_ENTRY_CHARS);
});

t('buildMemorySliceText: coder gets implementation conventions only', () => {
  const ws = tempWorkspace();
  workflow(ws);
  const text = buildMemorySliceText(ws, 'coder');
  assert.match(text, /Coder/);
  assert.match(text, /实施约定/);
  assert.doesNotMatch(text, /发布规范/);
});

t('buildMemorySliceText: ops gets release + token conventions', () => {
  const ws = tempWorkspace();
  workflow(ws);
  const text = buildMemorySliceText(ws, 'ops');
  assert.match(text, /发布规范/);
  assert.match(text, /令牌位置约定/);
});

t('buildMemorySliceText: guardian gets review standards', () => {
  const ws = tempWorkspace();
  workflow(ws);
  const text = buildMemorySliceText(ws, 'guardian');
  assert.match(text, /审查标准/);
});

t('readTeamMemory filters by layer and query', () => {
  const ws = tempWorkspace();
  const store = loadTeamMemory(ws);
  upsertMemoryEntry(store, 'project', { text: 'background about python', tags: ['bg'] });
  saveTeamMemory(store, ws);
  const all = readTeamMemory(ws, 'all');
  assert.ok(all.project.some((e) => e.text.includes('python')));
  const filtered = readTeamMemory(ws, 'project', 'python');
  assert.ok(filtered.project.some((e) => e.text.includes('python')));
});

t('syncWorkflowMemory writes append-only history with wx', () => {
  const ws = tempWorkspace();
  let state = workflow(ws);
  // Establish the baseline snapshot (no reviews yet).
  saveWorkflowState(state);
  syncWorkflowMemory(state);
  // Add the first Guardian review and sync again — old != null, reviewCount 0 → 1.
  state = recordRoleCompletion(state, 'architect', 'completed', 'done', 't1');
  state = recordGuardianReview(state, { verdict: 'pass', issues: [], summary: 'ok' }, 't2');
  saveWorkflowState(state);
  syncWorkflowMemory(state);
  const historyDir = join(ws, '.hana', 'team-workflow', 'history', 'tw-mem');
  assert.ok(existsSync(historyDir));
  const files = readFileSync(join(historyDir, 'review-0001-plan-r1.json'), 'utf8');
  assert.match(files, /"verdict": "pass"/);
});

t('addTeamMemory persists through the lock and returns a path', () => {
  const ws = tempWorkspace();
  const res = addTeamMemory(ws, 'project', { text: 'manual note' });
  assert.equal(res.deduped, false);
  assert.ok(res.path.includes('.hana'));
});

export const cases = collected.cases;
