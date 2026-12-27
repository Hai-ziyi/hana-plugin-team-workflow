import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createWorkflowState, estimateTokens } from '../lib/workflow-core.js';
import {
  addTeamMemory, bootstrapTeamMemory, buildMemorySliceText, loadTeamMemory,
  readTeamMemory, readTeamMemoryView, redactSecrets, teamMemoryPath, upsertMemoryEntry, saveTeamMemory,
  recordUserDecision, memoryArchivePath, memoryEntryPreview,
  MAX_ENTRIES_PER_LAYER, MAX_ENTRY_CHARS, MAX_LAYER_CHARS, MEMORY_VERSION, MEMORY_KINDS, MEMORY_IMPORTANCE,
  SLICE_MAX_ENTRIES, SLICE_PREVIEW_CHARS,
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

function workflow(ws, overrides = {}) {
  return createWorkflowState({
    workflowId: 'tw-mem', mainSessionId: 'main-1', workspace: ws, title: 'T', request: 'R',
    changeType: 'new-feature', confirmedSmallBug: false, localOnly: false, now: new Date().toISOString(),
    ...overrides,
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

t('consensus layer compacts to MAX_ENTRIES_PER_LAYER while default seeds stay pinned', () => {
  const ws = tempWorkspace();
  const store = loadTeamMemory(ws);
  const seedIds = store.consensus.map((entry) => entry.id);
  assert.ok(seedIds.length > 0);
  assert.ok(store.consensus.every((entry) => entry.kind === 'fact' && entry.importance === 'pinned'));
  for (let i = 0; i < MAX_ENTRIES_PER_LAYER + 10; i++) {
    upsertMemoryEntry(store, 'consensus', { text: `entry-${i}`, category: 'general' });
  }
  assert.ok(store.consensus.length <= MAX_ENTRIES_PER_LAYER);
  assert.ok(store.stats.pruned > 0);
  assert.ok(store.stats.archived > 0);
  // Default consensus seeds are pinned and survive compaction; user-added
  // consensus entries default to normal importance and are evictable.
  for (const id of seedIds) assert.ok(store.consensus.some((entry) => entry.id === id));
  const userEntries = store.consensus.filter((entry) => !seedIds.includes(entry.id));
  assert.ok(userEntries.length > 0);
  assert.ok(userEntries.every((entry) => entry.importance === 'normal'));
  assert.ok(store.consensus.length === seedIds.length + userEntries.length);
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

t('estimateTokens is a cheap CJK-aware estimate', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('abcde'), 2);
  assert.equal(estimateTokens('测试'), 2);
  assert.equal(estimateTokens('测试abcd'), 3);
  assert.equal(estimateTokens('十个中文字符测试一下abcd1234'), 12);
  assert.equal(estimateTokens(null), 0);
});

t('loadTeamMemory migrates a v1 file to v2 in memory without touching the v1 file', () => {
  const ws = tempWorkspace();
  mkdirSync(join(ws, '.hana', 'team-workflow'), { recursive: true });
  const legacy = {
    version: 1,
    workspace: ws,
    project: [
      { id: 'p-plan', fingerprint: 'project|project|legacy plan', text: 'legacy plan', tags: ['plan'], createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-02T00:00:00.000Z', source: 'trigger:plan-passed', seenCount: 3 },
      { id: 'p-bg', fingerprint: 'project|project|legacy bg', text: 'legacy bg', tags: ['bg'], createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-02T00:00:00.000Z', source: 'trigger:workflow-begin', seenCount: 1 },
      { id: 'p-manual', fingerprint: 'project|project|legacy manual', text: 'legacy manual', createdAt: '2025-01-01T00:00:00.000Z', source: 'manual' },
    ],
    consensus: [
      { id: 'c-legacy', fingerprint: 'consensus|review|legacy review', text: 'legacy review norm', category: 'review', tags: ['review'], createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z', source: 'manual', seenCount: 2 },
    ],
    workflow: null,
    stats: { writes: 4, deduped: 1, pruned: 0, lastCompactedAt: null },
    updatedAt: '2025-01-01T00:00:00.000Z',
  };
  const path = teamMemoryPath(ws);
  const rawV1 = `${JSON.stringify(legacy, null, 2)}\n`;
  writeFileSync(path, rawV1, 'utf8');
  const store = loadTeamMemory(ws);
  assert.equal(store.version, MEMORY_VERSION);
  assert.equal(store.version, 2);
  assert.equal(readFileSync(path, 'utf8'), rawV1, 'load must not rewrite the v1 file');
  const plan = store.project.find((e) => e.id === 'p-plan');
  assert.equal(plan.kind, 'decision');
  assert.equal(plan.importance, 'high');
  assert.equal(plan.seenCount, 3);
  const bg = store.project.find((e) => e.id === 'p-bg');
  assert.equal(bg.kind, 'event');
  assert.equal(bg.importance, 'low');
  const manual = store.project.find((e) => e.id === 'p-manual');
  assert.deepEqual(manual.tags, []);
  assert.equal(manual.kind, 'fact');
  assert.equal(manual.importance, 'normal');
  assert.equal(manual.updatedAt, manual.createdAt);
  assert.equal(manual.seenCount, 1);
  const legacyConsensus = store.consensus.find((e) => e.id === 'c-legacy');
  assert.equal(legacyConsensus.kind, 'fact');
  assert.equal(legacyConsensus.importance, 'normal');
  assert.ok(store.consensus.some((e) => e.source === 'seed:consensus-v1'));
  assert.equal(store.stats.archived, 0);
  assert.equal(store.stats.maxLayerChars.project, MAX_LAYER_CHARS.project);
  // The next save persists the migrated v2 store with all legacy entries intact.
  saveTeamMemory(store, ws);
  const persisted = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(persisted.version, 2);
  assert.equal(persisted.project.length, 3);
  assert.ok(persisted.project.every((e) => MEMORY_KINDS.includes(e.kind) && MEMORY_IMPORTANCE.includes(e.importance)));
});

t('bootstrapTeamMemory: stable keyed slots update in place and background is an event', () => {
  const ws = tempWorkspace();
  writeFileSync(join(ws, 'package.json'), JSON.stringify({ name: 'fixture', dependencies: { typescript: '^5.0.0' } }), 'utf8');
  const first = workflow(ws, { workflowId: 'tw-a', title: 'A' });
  const store1 = bootstrapTeamMemory(ws, first, '2026-01-01T00:00:00.000Z');
  const ids = Object.fromEntries(store1.project.filter((e) => e.key).map((e) => [e.key, e.id]));
  assert.deepEqual(Object.keys(ids).sort(), ['project.root', 'project.structure', 'project.tech-stack']);
  const stack1 = store1.project.find((e) => e.key === 'project.tech-stack');
  assert.match(stack1.text, /Node\.js/);
  assert.equal(stack1.kind, 'fact');
  assert.equal(stack1.importance, 'high');
  // Change the workspace so both stack and structure contents change.
  writeFileSync(join(ws, 'package.json'), JSON.stringify({ name: 'fixture', dependencies: { typescript: '^5.0.0', 'left-pad': '^1.0.0' } }), 'utf8');
  writeFileSync(join(ws, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n', 'utf8');
  mkdirSync(join(ws, 'src'));
  const second = workflow(ws, { workflowId: 'tw-b', title: 'B', request: 'R2' });
  const store2 = bootstrapTeamMemory(ws, second, '2026-01-02T00:00:00.000Z');
  for (const key of ['project.root', 'project.tech-stack', 'project.structure']) {
    const matches = store2.project.filter((e) => e.key === key);
    assert.equal(matches.length, 1, `${key} must stay unique`);
    assert.equal(matches[0].id, ids[key], `${key} id must stay stable`);
    assert.equal(matches[0].seenCount, 2);
    assert.equal(matches[0].kind, 'fact');
    assert.equal(matches[0].importance, 'high');
  }
  const stack2 = store2.project.find((e) => e.key === 'project.tech-stack');
  assert.notEqual(stack2.text, stack1.text);
  assert.match(stack2.text, /left-pad/);
  assert.match(stack2.text, /pnpm/);
  const structure2 = store2.project.find((e) => e.key === 'project.structure');
  assert.match(structure2.text, /src\//);
  const backgrounds = store2.project.filter((e) => e.source === 'trigger:workflow-begin');
  assert.equal(backgrounds.length, 2);
  for (const bg of backgrounds) {
    assert.equal(bg.kind, 'event');
    assert.equal(bg.importance, 'low');
    assert.ok(bg.tags.includes('background'));
    assert.ok(bg.tags.includes('tw-a') || bg.tags.includes('tw-b'));
  }
});

t('syncWorkflowMemory auto triggers: plan/final are high decisions, fast/release are low events, summaries clipped', () => {
  const ws = tempWorkspace();
  let state = workflow(ws, { workflowId: 'tw-auto', title: 'AutoT', request: 'R' });
  syncWorkflowMemory(state); // baseline snapshot, reviewCount 0
  const longSummary = `PLAN_${'p'.repeat(700)}`;
  state = recordRoleCompletion(state, 'architect', 'completed', 'done', 't1');
  state = recordGuardianReview(state, { verdict: 'pass', issues: [], summary: longSummary }, 't2');
  state = recordRoleCompletion(state, 'coder', 'completed', 'done', 't3');
  state = recordGuardianReview(state, { verdict: 'pass', issues: [], summary: 'FINAL_OK_MARKER' }, 't4');
  state = recordRoleCompletion(state, 'ops', 'completed', 'done', 't5');
  assert.equal(state.status, 'completed');
  syncWorkflowMemory(state);
  const store = loadTeamMemory(ws);
  const plan = store.project.find((e) => e.source === 'trigger:plan-passed');
  assert.equal(plan.kind, 'decision');
  assert.equal(plan.importance, 'high');
  assert.ok(plan.text.includes('PLAN_'));
  assert.ok(plan.text.includes('…'));
  assert.ok(plan.text.length < longSummary.length);
  assert.ok(!plan.text.includes('p'.repeat(500)));
  const final = store.project.find((e) => e.source === 'trigger:final-review-passed');
  assert.equal(final.kind, 'decision');
  assert.equal(final.importance, 'high');
  assert.match(final.text, /终审通过/);
  assert.match(final.text, /FINAL_OK_MARKER/);
  const release = store.project.find((e) => e.source === 'trigger:release-completed');
  assert.equal(release.kind, 'event');
  assert.equal(release.importance, 'low');

  const fastWs = tempWorkspace();
  const fast = workflow(fastWs, {
    workflowId: 'tw-fast', title: 'FastT', request: `FAST_REQUEST_SECRET_${'q'.repeat(400)}`,
    changeType: 'small-bug', confirmedSmallBug: true, localOnly: true,
  });
  syncWorkflowMemory(fast);
  const fastDone = recordRoleCompletion(fast, 'coder', 'completed', 'done', 't1');
  assert.equal(fastDone.status, 'completed');
  syncWorkflowMemory(fastDone);
  const fastStore = loadTeamMemory(fastWs);
  const doneEntry = fastStore.project.find((e) => e.source === 'trigger:fast-fix-completed');
  assert.equal(doneEntry.kind, 'event');
  assert.equal(doneEntry.importance, 'low');
  assert.match(doneEntry.text, /FastT/);
  assert.match(doneEntry.text, /快路径任务简报版本/);
  assert.ok(!doneEntry.text.includes('FAST_REQUEST_SECRET_'));
});

t('recordUserDecision: approvals are low events with clipped commands; asks are high decisions', () => {
  const ws = tempWorkspace();
  const state = workflow(ws, { workflowId: 'tw-dec', title: 'DecT' });
  saveWorkflowState(state);
  syncWorkflowMemory(state);
  const longCommand = `rm -rf /tmp/${'x'.repeat(1200)}`;
  recordUserDecision(ws, {
    workflowId: 'tw-dec', kind: 'approval', approved: true,
    question: `批准 危险操作（bash）：${longCommand}`, answer: 'allowed-once', at: '2026-01-03T00:00:00.000Z',
  });
  let store = loadTeamMemory(ws);
  const approval = store.project.find((e) => e.source === 'trigger:user-decision' && e.tags.includes('approval'));
  assert.equal(approval.kind, 'event');
  assert.equal(approval.importance, 'low');
  assert.ok(!approval.text.includes('x'.repeat(400)), 'long command must not be copied into durable memory');
  assert.ok(approval.text.length < 700);
  assert.ok(approval.tags.includes('approved'));
  assert.ok(store.workflow.lastDecision.question.length <= 181);
  assert.ok(!store.workflow.lastDecision.question.includes('x'.repeat(200)));
  recordUserDecision(ws, {
    workflowId: 'tw-dec', kind: 'ask', question: `Q_${'q'.repeat(900)}`, answer: `A_${'a'.repeat(900)}`, at: '2026-01-04T00:00:00.000Z',
  });
  store = loadTeamMemory(ws);
  const ask = store.project.find((e) => e.source === 'trigger:user-decision' && !e.tags.includes('approval'));
  assert.equal(ask.kind, 'decision');
  assert.equal(ask.importance, 'high');
  assert.ok(!ask.text.includes('q'.repeat(700)));
  assert.ok(!ask.text.includes('a'.repeat(700)));
  assert.ok(ask.text.length < 1400);
  assert.ok(store.workflow.lastDecision.question.length <= 601);
});

t('role slices exclude events; architect sees durable project facts/decisions plus consensus', () => {
  const ws = tempWorkspace();
  const store = loadTeamMemory(ws);
  upsertMemoryEntry(store, 'project', { text: 'PROJECT_FACT_MARKER', kind: 'fact', importance: 'high', tags: ['fact'] });
  upsertMemoryEntry(store, 'project', { text: 'PROJECT_DECISION_MARKER', kind: 'decision', importance: 'high', tags: ['decision'] });
  upsertMemoryEntry(store, 'project', { text: 'PROJECT_EVENT_MARKER', kind: 'event', importance: 'low', tags: ['event'] });
  saveTeamMemory(store, ws);
  for (const role of ['architect', 'guardian', 'coder', 'ops', 'orchestrator']) {
    const text = buildMemorySliceText(ws, role, { tokenBudget: 4000 });
    assert.ok(!text.includes('PROJECT_EVENT_MARKER'), `${role} slice must exclude events`);
  }
  const architect = buildMemorySliceText(ws, 'architect', { tokenBudget: 4000 });
  assert.match(architect, /### 项目记忆/);
  assert.match(architect, /### 团队共识/);
  assert.match(architect, /PROJECT_FACT_MARKER/);
  assert.match(architect, /PROJECT_DECISION_MARKER/);
  assert.match(architect, /审查标准/);
  assert.match(architect, /令牌位置约定/);
});

t('role slices are static: no workflow snapshot, last review JSON or TASK path', () => {
  const ws = tempWorkspace();
  let state = workflow(ws, { workflowId: 'tw-static', title: 'DYNAMIC_TITLE_MARKER', request: 'DYNAMIC_REQUEST_MARKER' });
  syncWorkflowMemory(state);
  state = recordRoleCompletion(state, 'architect', 'completed', 'done', 't1');
  state = recordGuardianReview(state, {
    verdict: 'fail', summary: 'REVIEW_SUMMARY_MARKER',
    issues: [{ section: 'S', severity: 'major', comment: 'REVIEW_ISSUE_MARKER' }],
  }, 't2');
  syncWorkflowMemory(state);
  for (const role of ['architect', 'guardian', 'coder', 'ops']) {
    const text = buildMemorySliceText(ws, role, { tokenBudget: 4000 });
    assert.ok(!text.includes('DYNAMIC_TITLE_MARKER'), `${role} must not embed the workflow title`);
    assert.ok(!text.includes('REVIEW_SUMMARY_MARKER'), `${role} must not embed the last review`);
    assert.ok(!text.includes('REVIEW_ISSUE_MARKER'));
    assert.ok(!text.includes('上次审查结论'));
    assert.ok(!text.includes('当前待办'));
    assert.ok(!text.includes('TASK.md 路径'));
    assert.ok(!text.includes(join(ws, 'TASK.md')));
  }
  const orchestrator = buildMemorySliceText(ws, 'orchestrator', { tokenBudget: 4000 });
  assert.ok(orchestrator.includes('DYNAMIC_TITLE_MARKER'));
  assert.ok(orchestrator.includes('REVIEW_SUMMARY_MARKER'));
});

t('role slices respect per-role token budgets and report omissions', () => {
  const ws = tempWorkspace();
  const store = loadTeamMemory(ws);
  const longCjk = (marker, count = 300) => `${marker}${'记'.repeat(count)}`;
  const consensus = (prefix, category) => {
    // Keep the fixture under MAX_LAYER_CHARS.consensus so this test exercises
    // the slice budget rather than layer compaction.
    for (let i = 0; i < 8; i++) upsertMemoryEntry(store, 'consensus', { text: longCjk(`${prefix}-${i}-`, 150), category });
  };
  for (let i = 0; i < 8; i++) upsertMemoryEntry(store, 'project', { text: longCjk(`PROJECT-${i}-`), kind: 'fact', importance: 'high' });
  consensus('REVIEW', 'review');
  consensus('IMPL', 'implementation');
  consensus('RELEASE', 'release');
  consensus('TOKENS', 'tokens');
  saveTeamMemory(store, ws);
  const budget = 600;
  const entryLineTokens = (text) => estimateTokens(text.split('\n').filter((line) => line.startsWith('- [')).join('\n'));
  for (const role of ['architect', 'guardian', 'coder', 'ops']) {
    const text = buildMemorySliceText(ws, role, { tokenBudget: budget });
    assert.ok(text.includes('…另有 '), `${role} should omit entries under a tight budget`);
    assert.ok(text.includes('team-workflow_read_memory'));
    assert.ok(text.includes('.hana/team-workflow/memory.json'));
    assert.ok(text.includes('tokens 上限'));
    assert.ok(entryLineTokens(text) <= budget + SLICE_PREVIEW_CHARS + 100,
      `${role} entry lines should stay near the budget (got ${entryLineTokens(text)})`);
  }
  // Clamp: below 300 behaves like 300, above 4000 behaves like 4000.
  const clamped = buildMemorySliceText(ws, 'guardian', { tokenBudget: 1 });
  assert.ok(entryLineTokens(clamped) <= 300 + SLICE_PREVIEW_CHARS + 100);
});

t('role slices cap selected entries at SLICE_MAX_ENTRIES', () => {
  const ws = tempWorkspace();
  const store = loadTeamMemory(ws);
  for (let i = 0; i < 40; i++) upsertMemoryEntry(store, 'consensus', { text: `review-short-${i}`, category: 'review' });
  saveTeamMemory(store, ws);
  const text = buildMemorySliceText(ws, 'guardian', { tokenBudget: 4000 });
  const entryLines = text.split('\n').filter((line) => line.startsWith('- ['));
  const omission = text.split('\n').find((line) => line.startsWith('- …另有 '));
  const totalReview = 41; // 40 added + 1 default review seed
  assert.equal(entryLines.length, SLICE_MAX_ENTRIES);
  assert.ok(omission);
  assert.ok(omission.includes(`${totalReview - SLICE_MAX_ENTRIES} 条`));
  assert.ok(omission.includes(`保留 ${SLICE_MAX_ENTRIES}/${totalReview} 条`));
});

t('compaction evicts low-value project entries, archives them, and never evicts pinned', () => {
  const ws = tempWorkspace();
  const store = loadTeamMemory(ws);
  const base = Date.parse('2026-01-01T00:00:00.000Z');
  const at = (i) => new Date(base + i * 1000).toISOString();
  upsertMemoryEntry(store, 'project', { text: 'PINNED_PROJECT_ENTRY', kind: 'fact', importance: 'pinned' }, at(0));
  for (let i = 0; i < MAX_ENTRIES_PER_LAYER + 1; i++) {
    upsertMemoryEntry(store, 'project', { text: `normal-entry-${String(i).padStart(3, '0')}`, kind: 'fact', importance: 'normal' }, at(i + 1));
  }
  assert.equal(store.project.length, MAX_ENTRIES_PER_LAYER);
  assert.ok(store.project.some((e) => e.text === 'PINNED_PROJECT_ENTRY'));
  assert.ok(!store.project.some((e) => e.text === 'normal-entry-000'));
  assert.ok(!store.project.some((e) => e.text === 'normal-entry-001'));
  assert.equal(store.stats.pruned, 2);
  assert.equal(store.stats.archived, 2);
  const archivePath = memoryArchivePath(ws);
  assert.ok(existsSync(archivePath));
  const archived = readFileSync(archivePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(archived.length, 2);
  assert.equal(archived[0].layer, 'project');
  assert.equal(archived[0].reason, 'over_max_entries');
  assert.ok(archived[0].archivedAt);
  assert.ok(archived[0].entry && archived[0].entry.id);
  assert.deepEqual(archived.map((a) => a.entry.text).sort(), ['normal-entry-000', 'normal-entry-001']);

  // Layer-char limit: the low-value event is evicted before high facts.
  const charWs = tempWorkspace();
  const charStore = loadTeamMemory(charWs);
  upsertMemoryEntry(charStore, 'project', { text: `OLD_EVENT_MARKER ${'e'.repeat(2350)}`, kind: 'event', importance: 'low' }, at(0));
  for (let i = 0; i < 6; i++) {
    upsertMemoryEntry(charStore, 'project', { text: `HIGH_FACT_${i} ${'h'.repeat(2350)}`, kind: 'fact', importance: 'high' }, at(i + 1));
  }
  assert.equal(charStore.project.length, 6);
  assert.ok(!charStore.project.some((e) => e.text.startsWith('OLD_EVENT_MARKER')));
  assert.equal(charStore.stats.pruned, 1);
  assert.equal(charStore.stats.archived, 1);
  const charArchived = readFileSync(memoryArchivePath(charWs), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(charArchived.length, 1);
  assert.equal(charArchived[0].reason, 'over_max_layer_chars');
  assert.ok(charArchived[0].entry.text.startsWith('OLD_EVENT_MARKER'));
});

t('upsertMemoryEntry: a key hit updates text/kind/importance in place with a stable id', () => {
  const ws = tempWorkspace();
  const store = loadTeamMemory(ws);
  const r1 = upsertMemoryEntry(store, 'project', {
    text: 'slot v1', key: 'project.slot', kind: 'fact', importance: 'high', tags: ['a'], source: 'bootstrap',
  }, '2026-01-01T00:00:00.000Z');
  const id = r1.entry.id;
  const r2 = upsertMemoryEntry(store, 'project', {
    text: 'slot v2 changed', key: 'project.slot', kind: 'decision', importance: 'normal', tags: ['b', 'a'], source: 'bootstrap',
  }, '2026-01-02T00:00:00.000Z');
  assert.equal(r2.deduped, true);
  assert.equal(r2.entry.id, id);
  assert.equal(r2.entry.text, 'slot v2 changed');
  assert.ok(r2.entry.fingerprint.includes('slot v2 changed'));
  assert.equal(r2.entry.kind, 'decision');
  assert.equal(r2.entry.importance, 'normal');
  assert.deepEqual([...r2.entry.tags].sort(), ['a', 'b']);
  assert.equal(r2.entry.updatedAt, '2026-01-02T00:00:00.000Z');
  assert.equal(r2.entry.seenCount, 2);
  assert.equal(store.project.filter((e) => e.key === 'project.slot').length, 1);
});

t('readTeamMemoryView: default summary hides internals, pages entries, and filters by query', () => {
  const ws = tempWorkspace();
  const store = loadTeamMemory(ws);
  const at = (i) => new Date(Date.parse('2026-02-01T00:00:00.000Z') + i * 1000).toISOString();
  upsertMemoryEntry(store, 'project', { text: 'PINNED_OLD_MARKER', kind: 'fact', importance: 'pinned', tags: ['pin'] }, at(0));
  upsertMemoryEntry(store, 'project', { text: 'HIGH_OLD_ALPHA', kind: 'fact', importance: 'high', tags: ['alpha-tag'] }, at(1));
  upsertMemoryEntry(store, 'project', { text: 'HIGH_NEW_BETA', kind: 'fact', importance: 'high', tags: ['beta-tag'] }, at(2));
  upsertMemoryEntry(store, 'project', { text: 'NORMAL_GAMMA', kind: 'fact', importance: 'normal', tags: ['gamma-tag'] }, at(3));
  const longLow = `LOW_DELTA ${'d'.repeat(300)}`;
  upsertMemoryEntry(store, 'project', { text: longLow, kind: 'fact', importance: 'low', tags: ['delta-tag'] }, at(4));
  upsertMemoryEntry(store, 'project', { text: 'EVENT_EPSILON', kind: 'event', importance: 'low', tags: ['event-tag'] }, at(5));
  saveTeamMemory(store, ws);

  const view = readTeamMemoryView(ws, {});
  assert.equal(view.ok, true);
  assert.equal(view.layer, 'all');
  assert.equal(view.project.length, 5);
  assert.ok(view.project.every((e) => e.kind !== 'event'));
  assert.equal(view.eventsOmitted, 1);
  assert.deepEqual(view.project.map((e) => e.text.slice(0, 15)), [
    'PINNED_OLD_MARK', 'HIGH_NEW_BETA', 'HIGH_OLD_ALPHA', 'NORMAL_GAMMA', 'LOW_DELTA ddddd',
  ]);
  const compact = view.project[0];
  for (const field of ['fingerprint', 'source', 'seenCount', 'createdAt', 'workspace', 'key']) {
    assert.equal(compact[field], undefined);
  }
  assert.equal(compact.importance, 'pinned');
  assert.equal(compact.kind, 'fact');
  const truncated = view.project[4];
  assert.equal(truncated.textTruncated, true);
  assert.equal(truncated.textChars, longLow.length);
  assert.equal(truncated.text.length, 241);
  assert.ok(truncated.text.endsWith('…'));
  assert.equal(view.stats, undefined);
  assert.equal(view.path, undefined);
  assert.equal('workflow' in view, true);
  assert.equal(view.workflow, null);
  assert.equal(view.paging.offset, 0);
  assert.equal(view.paging.limit, 20);
  assert.equal(view.paging.detail, 'summary');
  assert.deepEqual(view.paging.layers.project, { total: 5, returned: 5, hasMore: false, nextOffset: null });
  assert.equal(view.paging.layers.consensus.total, 4);
  assert.equal(view.paging.layers.consensus.returned, 4);

  const page = readTeamMemoryView(ws, { layer: 'project', limit: 2, offset: 1 });
  assert.equal(page.project.length, 2);
  assert.equal(page.consensus, undefined);
  assert.equal(page.paging.limit, 2);
  assert.equal(page.paging.offset, 1);
  assert.deepEqual(page.paging.layers.project, { total: 5, returned: 2, hasMore: true, nextOffset: 3 });
  assert.equal(page.paging.layers.consensus, undefined);
  const lastPage = readTeamMemoryView(ws, { layer: 'project', limit: 2, offset: 4 });
  assert.equal(lastPage.project.length, 1);
  assert.deepEqual(lastPage.paging.layers.project, { total: 5, returned: 1, hasMore: false, nextOffset: null });

  const beta = readTeamMemoryView(ws, { layer: 'project', query: 'beta' });
  assert.deepEqual(beta.project.map((e) => e.id), [view.project[1].id]);
  const tag = readTeamMemoryView(ws, { layer: 'project', query: 'alpha-tag' });
  assert.deepEqual(tag.project.map((e) => e.id), [view.project[2].id]);
  const byId = readTeamMemoryView(ws, { layer: 'project', query: view.project[3].id.slice(0, 8) });
  assert.ok(byId.project.some((e) => e.id === view.project[3].id));
  const legacy = readTeamMemory(ws, 'all');
  assert.ok(JSON.stringify(view).length < JSON.stringify(legacy).length);
});

t('readTeamMemoryView: includeEvents, ids force full entries, full workflow issues, summary much smaller', () => {
  const ws = tempWorkspace();
  let state = workflow(ws, { workflowId: 'tw-view', title: 'ViewT', request: 'R' });
  syncWorkflowMemory(state);
  state = recordRoleCompletion(state, 'architect', 'completed', 'done', 't1');
  const issues = Array.from({ length: 8 }, (_, i) => ({
    section: `S-${i}`, severity: 'major', comment: `ISSUE_${i}_${'c'.repeat(500)}`,
  }));
  state = recordGuardianReview(state, { verdict: 'fail', issues, summary: `REVIEW_SUMMARY_${'s'.repeat(600)}` }, 't2');
  syncWorkflowMemory(state);
  const store = loadTeamMemory(ws);
  const at = (i) => new Date(Date.parse('2026-03-01T00:00:00.000Z') + i * 1000).toISOString();
  const longText = `DURABLE_TEXT_${'x'.repeat(400)}`;
  upsertMemoryEntry(store, 'project', { text: longText, kind: 'fact', importance: 'high', tags: ['durable'] }, at(0));
  upsertMemoryEntry(store, 'project', { text: 'EVENT_ONLY_MARKER', kind: 'event', importance: 'low', tags: ['event'] }, at(1));
  saveTeamMemory(store, ws);

  const summary = readTeamMemoryView(ws, {});
  assert.equal(summary.eventsOmitted, 1);
  assert.ok(!summary.project.some((e) => e.text.includes('EVENT_ONLY_MARKER')));
  assert.equal(summary.workflow.lastReview.verdict, 'fail');
  assert.equal(summary.workflow.lastReview.phase, 'plan');
  assert.equal(summary.workflow.lastReview.round, 1);
  assert.equal(summary.workflow.lastReview.issueCount, 8);
  assert.equal('issues' in summary.workflow.lastReview, false);
  assert.equal(summary.workflow.lastReview.summary.length, 301);
  assert.ok(summary.workflow.lastReview.summary.endsWith('…'));
  assert.equal(summary.stats, undefined);
  assert.equal(summary.path, undefined);
  const compactDurable = summary.project[0];
  assert.equal(compactDurable.textTruncated, true);
  assert.equal(compactDurable.textChars, longText.length);
  assert.equal(compactDurable.text.length, 241);
  assert.equal(compactDurable.fingerprint, undefined);

  const withEvents = readTeamMemoryView(ws, { layer: 'project', includeEvents: true });
  assert.ok(withEvents.project.some((e) => e.kind === 'event' && e.text === 'EVENT_ONLY_MARKER'));
  assert.equal(withEvents.eventsOmitted, undefined);

  const fullById = readTeamMemoryView(ws, { layer: 'project', ids: [compactDurable.id] });
  assert.equal(fullById.paging.detail, 'summary');
  assert.equal(fullById.project.length, 1);
  assert.equal(fullById.project[0].id, compactDurable.id);
  assert.equal(fullById.project[0].text, longText);
  assert.ok(fullById.project[0].fingerprint);
  assert.ok(fullById.project[0].source);
  assert.equal(fullById.project[0].textTruncated, undefined);
  assert.equal(fullById.project[0].createdAt, at(0));
  assert.equal(fullById.stats, undefined);

  const full = readTeamMemoryView(ws, { layer: 'all', detail: 'full' });
  assert.ok(full.path.endsWith(join('.hana', 'team-workflow', 'memory.json')));
  assert.ok(full.stats && typeof full.stats.archived === 'number');
  assert.equal(full.workflow.lastReview.issues.length, 8);
  assert.equal(full.workflow.lastReview.summary, `REVIEW_SUMMARY_${'s'.repeat(600)}`);
  assert.equal(full.project.length, 1);
  assert.ok(full.project[0].fingerprint);
  assert.equal(full.project[0].text, longText);

  const legacy = readTeamMemory(ws, 'project');
  assert.ok(legacy.project.some((e) => e.text === 'EVENT_ONLY_MARKER'));
  const summaryJson = JSON.stringify(summary);
  const fullJson = JSON.stringify(full);
  assert.ok(summaryJson.length < fullJson.length * 0.5,
    `summary ${summaryJson.length} should be much smaller than full ${fullJson.length}`);
});

export const cases = collected.cases;
