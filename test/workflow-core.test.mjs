import assert from 'node:assert/strict';

import {
  createWorkflowState, decideTriage, recordRoleCompletion, recordGuardianReview,
  escalateWorkflow, composeHandoffPrompt, extractGuardianReview, normalizeGuardianReview,
  assertHandoffAllowed, buildFastTaskBrief, hasFinalGuardianPass, summarizeWorkflow,
  composeHandoffPromptDetailed, handoffContextHashes, estimateTokens, TeamWorkflowError,
} from '../lib/workflow-core.js';

import { collect } from './helpers.mjs';

const collected = collect();
const { t } = collected;

const base = {
  workflowId: 'tw-test',
  mainSessionId: 'main-1',
  workspace: '/ws',
  title: '测试任务',
  request: '做一个等价插件',
  now: '2026-01-01T00:00:00.000Z',
};

function slowState() {
  return createWorkflowState({ ...base, changeType: 'new-feature', confirmedSmallBug: false, localOnly: false });
}

t('decideTriage: only confirmed local small bug is fast', () => {
  assert.equal(decideTriage({ changeType: 'small-bug', confirmedSmallBug: true, localOnly: true }).mode, 'fast');
  assert.equal(decideTriage({ changeType: 'small-bug', confirmedSmallBug: true, localOnly: false }).mode, 'slow');
  assert.equal(decideTriage({ changeType: 'small-bug', confirmedSmallBug: false, localOnly: true }).mode, 'slow');
  assert.equal(decideTriage({ changeType: 'new-feature', confirmedSmallBug: false, localOnly: false }).mode, 'slow');
  assert.equal(decideTriage({ changeType: 'external-impact', confirmedSmallBug: false, localOnly: false }).mode, 'slow');
  assert.equal(decideTriage({ changeType: 'uncertain', confirmedSmallBug: false, localOnly: false }).mode, 'slow');
});

t('decideTriage: unknown change type throws', () => {
  assert.throws(() => decideTriage({ changeType: 'bogus' }), TeamWorkflowError);
});

t('createWorkflowState: slow path starts at architect/plan', () => {
  const s = slowState();
  assert.equal(s.mode, 'slow');
  assert.equal(s.phase, 'plan');
  assert.equal(s.nextRole, 'architect');
  assert.equal(s.status, 'active');
});

t('createWorkflowState: fast path starts at coder/fast-fix', () => {
  const s = createWorkflowState({ ...base, changeType: 'small-bug', confirmedSmallBug: true, localOnly: true });
  assert.equal(s.mode, 'fast');
  assert.equal(s.phase, 'fast-fix');
  assert.equal(s.nextRole, 'coder');
});

t('recordRoleCompletion: architect -> guardian', () => {
  const s = slowState();
  const next = recordRoleCompletion(s, 'architect', 'completed', 'done', '2026-01-01T00:01:00.000Z');
  assert.equal(next.nextRole, 'guardian');
  assert.equal(next.phase, 'plan');
});

t('recordGuardianReview: plan pass advances to implementation/coder', () => {
  const s = recordRoleCompletion(slowState(), 'architect', 'completed', 'done', 't1');
  const next = recordGuardianReview(s, { verdict: 'pass', issues: [], summary: 'ok' }, 't2');
  assert.equal(next.phase, 'implementation');
  assert.equal(next.nextRole, 'coder');
  assert.equal(next.round, 1);
});

t('recordGuardianReview: plan fail returns to architect round+1', () => {
  const s = recordRoleCompletion(slowState(), 'architect', 'completed', 'done', 't1');
  const next = recordGuardianReview(s, { verdict: 'fail', issues: [{ section: 's', severity: 'major', comment: 'c' }], summary: 'no' }, 't2');
  assert.equal(next.phase, 'plan');
  assert.equal(next.nextRole, 'architect');
  assert.equal(next.round, 2);
});

t('recordGuardianReview: 3rd fail escalates and closes gate', () => {
  let s = recordRoleCompletion(slowState(), 'architect', 'completed', 'done', 't1');
  s = recordGuardianReview(s, { verdict: 'fail', issues: [{ section: 's', severity: 'major', comment: 'c' }], summary: 'no' }, 't2');
  s = recordRoleCompletion(s, 'architect', 'completed', 'done', 't3');
  s = recordGuardianReview(s, { verdict: 'fail', issues: [{ section: 's', severity: 'major', comment: 'c' }], summary: 'no' }, 't4');
  s = recordRoleCompletion(s, 'architect', 'completed', 'done', 't5');
  const next = recordGuardianReview(s, { verdict: 'fail', issues: [{ section: 's', severity: 'major', comment: 'c' }], summary: 'no' }, 't6');
  assert.equal(next.status, 'escalated');
  assert.equal(next.nextRole, null);
  assert.equal(next.escalation.reason, 'max_rounds');
  assert.throws(() => recordGuardianReview(next, { verdict: 'pass', issues: [], summary: 'ok' }, 't7'), TeamWorkflowError);
});

t('full slow loop reaches completed', () => {
  let s = slowState();
  s = recordRoleCompletion(s, 'architect', 'completed', 'done', 't1');
  s = recordGuardianReview(s, { verdict: 'pass', issues: [], summary: 'plan ok' }, 't2');
  s = recordRoleCompletion(s, 'coder', 'completed', 'done', 't3');
  s = recordGuardianReview(s, { verdict: 'pass', issues: [], summary: 'impl ok' }, 't4');
  assert.equal(s.phase, 'release');
  assert.equal(s.nextRole, 'ops');
  s = recordRoleCompletion(s, 'ops', 'completed', 'done', 't5');
  assert.equal(s.status, 'completed');
  assert.equal(s.phase, 'done');
  assert.equal(s.nextRole, null);
});

t('hasFinalGuardianPass only true after implementation-phase pass', () => {
  let s = slowState();
  assert.equal(hasFinalGuardianPass(s), false);
  s = recordRoleCompletion(s, 'architect', 'completed', 'done', 't1');
  s = recordGuardianReview(s, { verdict: 'pass', issues: [], summary: 'plan ok' }, 't2');
  assert.equal(hasFinalGuardianPass(s), false);
  s = recordRoleCompletion(s, 'coder', 'completed', 'done', 't3');
  s = recordGuardianReview(s, { verdict: 'pass', issues: [], summary: 'impl ok' }, 't4');
  assert.equal(hasFinalGuardianPass(s), true);
});

t('assertHandoffAllowed blocks wrong role', () => {
  const s = slowState();
  assert.throws(() => assertHandoffAllowed(s, 'coder'), TeamWorkflowError);
  assert.doesNotThrow(() => assertHandoffAllowed(s, 'architect'));
});

t('composeHandoffPrompt includes task and guardian review', () => {
  const s = slowState();
  const prompt = composeHandoffPrompt(s, 'architect', { taskMode: 'full', taskMd: '# TASK.md 正文' });
  assert.match(prompt, /\[TEAM WORKFLOW HANDOFF\]/);
  assert.match(prompt, /# TASK\.md 正文/);
  assert.match(prompt, /workflow_id: tw-test/);
  assert.match(prompt, /role: architect/);
});

t('composeHandoffPrompt requires TASK.md for non-architect', () => {
  const s = recordRoleCompletion(slowState(), 'architect', 'completed', 'done', 't1');
  assert.throws(() => composeHandoffPrompt(s, 'guardian', { taskMode: 'full', taskMd: null }), TeamWorkflowError);
});

t('extractGuardianReview parses fenced JSON', () => {
  const text = '```json\n{"verdict":"pass","issues":[],"summary":"ok"}\n```';
  const review = extractGuardianReview(text);
  assert.equal(review.verdict, 'pass');
});

t('extractGuardianReview parses prose with trailing JSON', () => {
  const text = '结论如下：\n{"verdict":"fail","issues":[{"section":"s","severity":"major","comment":"c"}],"summary":"no"}';
  const review = extractGuardianReview(text);
  assert.equal(review.verdict, 'fail');
  assert.equal(review.issues.length, 1);
});

t('extractGuardianReview throws on unparseable text', () => {
  assert.throws(() => extractGuardianReview('no json here'), TeamWorkflowError);
});

t('normalizeGuardianReview rejects fail without issues', () => {
  assert.throws(() => normalizeGuardianReview({ verdict: 'fail', issues: [], summary: 'x' }), TeamWorkflowError);
});

t('escalateWorkflow closes gate', () => {
  const s = slowState();
  const next = escalateWorkflow(s, 'needs_user', 'please decide', 't1');
  assert.equal(next.status, 'escalated');
  assert.equal(next.nextRole, null);
  assert.throws(() => escalateWorkflow(next, 'needs_user', 'again', 't2'), TeamWorkflowError);
});

t('buildFastTaskBrief is self-contained', () => {
  const s = createWorkflowState({ ...base, changeType: 'small-bug', confirmedSmallBug: true, localOnly: true });
  const brief = buildFastTaskBrief(s);
  assert.match(brief, /快路径任务简报/);
  assert.match(brief, /测试任务/);
});

t('summarizeWorkflow exposes key gate fields', () => {
  const s = slowState();
  const summary = summarizeWorkflow(s);
  assert.equal(summary.nextRole, 'architect');
  assert.equal(summary.workflowId, 'tw-test');
  assert.equal(summary.reviewCount, 0);
});

t('handoffContextHashes is stable and content-addressed', () => {
  const a = slowState();
  const b = slowState();
  assert.deepEqual(handoffContextHashes(a), handoffContextHashes(b));
  const h = handoffContextHashes(a);
  for (const key of ['request', 'background', 'review']) assert.match(h[key], /^[0-9a-f]{64}$/);
  const req = { ...a, request: '另一个请求' };
  assert.notEqual(handoffContextHashes(req).request, h.request);
  assert.equal(handoffContextHashes(req).background, h.background);
  assert.equal(handoffContextHashes(req).review, h.review);
  const bg = { ...a, background: '新背景' };
  assert.notEqual(handoffContextHashes(bg).background, h.background);
  const review = { ...a, lastReview: { verdict: 'pass', issues: [], summary: 'ok', phase: 'plan', round: 1, receivedAt: 't' } };
  assert.notEqual(handoffContextHashes(review).review, h.review);
  assert.equal(estimateTokens('abcd'), 1);
});

t('composeHandoffPromptDetailed: full mode deduplicates request/background already in TASK.md', () => {
  const fast = createWorkflowState({ ...base, changeType: 'small-bug', confirmedSmallBug: true, localOnly: true });
  const detailed = composeHandoffPromptDetailed(fast, 'coder', { taskMode: 'full', taskMd: buildFastTaskBrief(fast) });
  assert.ok(detailed.omittedSections.includes('request'));
  assert.equal(detailed.text.split(base.request).length - 1, 1);
  assert.match(detailed.text, /用户原始请求：（已包含在下方 TASK\.md 中）/);
  assert.equal(detailed.text, composeHandoffPrompt(fast, 'coder', { taskMode: 'full', taskMd: buildFastTaskBrief(fast) }));

  const s = createWorkflowState({ ...base, background: 'BG_UNIQUE_MARKER_42', changeType: 'new-feature', confirmedSmallBug: false, localOnly: false });
  const taskMd = `# TASK.md\n\n## 1. 需求概述\n\n${base.request}\n\n背景：BG_UNIQUE_MARKER_42\n`;
  const slow = composeHandoffPromptDetailed(s, 'architect', { taskMode: 'full', taskMd });
  assert.ok(slow.omittedSections.includes('request'));
  assert.ok(slow.omittedSections.includes('background'));
  assert.equal(slow.text.split(base.request).length - 1, 1);
  assert.equal(slow.text.split('BG_UNIQUE_MARKER_42').length - 1, 1);
  assert.match(slow.text, /编排背景：（已包含在下方 TASK\.md 中）/);
});

t('composeHandoffPromptDetailed: extraBackground deduplicates against orchestration background', () => {
  const s = createWorkflowState({ ...base, background: 'SHARED_BG_MARKER_ABC 后续', changeType: 'new-feature', confirmedSmallBug: false, localOnly: false });
  const taskMd = '# TASK.md 正文';
  const equal = composeHandoffPromptDetailed(s, 'architect', { taskMode: 'full', taskMd, extraBackground: 'SHARED_BG_MARKER_ABC 后续' });
  assert.ok(equal.omittedSections.includes('extraBackground'));
  assert.equal(equal.text.split('SHARED_BG_MARKER_ABC 后续').length - 1, 1);
  const bgContainsExtra = composeHandoffPromptDetailed(s, 'architect', { taskMode: 'full', taskMd, extraBackground: 'SHARED_BG_MARKER_ABC' });
  assert.ok(bgContainsExtra.omittedSections.includes('extraBackground'));
  assert.equal(bgContainsExtra.text.split('SHARED_BG_MARKER_ABC').length - 1, 1);
  const extraContainsBg = composeHandoffPromptDetailed(s, 'architect', {
    taskMode: 'full', taskMd, extraBackground: '本轮补充：SHARED_BG_MARKER_ABC 后续 EXTRA_ONLY_MARKER',
  });
  assert.ok(extraContainsBg.omittedSections.includes('background'));
  assert.match(extraContainsBg.text, /内容已包含在本轮补充背景中/);
  assert.match(extraContainsBg.text, /EXTRA_ONLY_MARKER/);
  assert.equal(extraContainsBg.text.split('SHARED_BG_MARKER_ABC 后续').length - 1, 1);
});

t('composeHandoffPromptDetailed: delta + reused session omits unchanged request/background/review', () => {
  let s = createWorkflowState({ ...base, request: 'REQ_UNIQUE_MARKER_12345', background: 'BG_UNIQUE_MARKER_67890', changeType: 'new-feature', confirmedSmallBug: false, localOnly: false });
  s = recordRoleCompletion(s, 'architect', 'completed', 'done', 't1');
  s = recordGuardianReview(s, {
    verdict: 'fail', summary: 'REVIEW_UNIQUE_MARKER',
    issues: [{ section: 'S-UNIQUE', severity: 'major', comment: 'ISSUE_UNIQUE_MARKER' }],
  }, 't2');
  const previousContext = handoffContextHashes(s);
  const detailed = composeHandoffPromptDetailed(s, 'architect', {
    taskMode: 'delta', taskMd: '# TASK.md 现行', taskDelta: 'DELTA_ONLY_MARKER',
    previousContext, reusedSession: true,
  });
  assert.deepEqual(detailed.omittedSections, ['request', 'background', 'review']);
  assert.match(detailed.text, /task_mode: delta/);
  assert.match(detailed.text, /DELTA_ONLY_MARKER/);
  assert.match(detailed.text, /TASK\.md 本轮增量/);
  assert.ok(!detailed.text.includes('REQ_UNIQUE_MARKER_12345'));
  assert.ok(!detailed.text.includes('BG_UNIQUE_MARKER_67890'));
  assert.ok(!detailed.text.includes('REVIEW_UNIQUE_MARKER'));
  assert.ok(!detailed.text.includes('ISSUE_UNIQUE_MARKER'));
  assert.ok(detailed.text.includes('（与上一轮相同，见本会话历史）'));
});

t('composeHandoffPromptDetailed: delta outputs changed context and never omits without a reused previous context', () => {
  let s = createWorkflowState({ ...base, request: 'REQ_OLD_MARKER', background: 'BG_OLD_MARKER', changeType: 'new-feature', confirmedSmallBug: false, localOnly: false });
  s = recordRoleCompletion(s, 'architect', 'completed', 'done', 't1');
  s = recordGuardianReview(s, {
    verdict: 'fail', summary: 'REVIEW_OLD_MARKER',
    issues: [{ section: 'S', severity: 'major', comment: 'c' }],
  }, 't2');
  const previousContext = handoffContextHashes(s);
  const changed = { ...s, request: 'REQ_NEW_MARKER', lastReview: { ...s.lastReview, summary: 'REVIEW_NEW_MARKER' } };
  const detailed = composeHandoffPromptDetailed(changed, 'architect', {
    taskMode: 'delta', taskMd: '# TASK.md 现行', taskDelta: 'DELTA_2', previousContext, reusedSession: true,
  });
  assert.deepEqual(detailed.omittedSections, ['background']);
  assert.ok(detailed.text.includes('REQ_NEW_MARKER'));
  assert.ok(!detailed.text.includes('REQ_OLD_MARKER'));
  assert.ok(detailed.text.includes('REVIEW_NEW_MARKER'));
  assert.ok(!detailed.text.includes('BG_OLD_MARKER'));

  const noPrevious = composeHandoffPromptDetailed(changed, 'architect', {
    taskMode: 'delta', taskMd: '# TASK.md 现行', taskDelta: 'DELTA_2', reusedSession: true,
  });
  assert.deepEqual(noPrevious.omittedSections, []);
  assert.ok(noPrevious.text.includes('BG_OLD_MARKER'));
  assert.ok(noPrevious.text.includes('REQ_NEW_MARKER'));
  const notReused = composeHandoffPromptDetailed(changed, 'architect', {
    taskMode: 'delta', taskMd: '# TASK.md 现行', taskDelta: 'DELTA_2', previousContext, reusedSession: false,
  });
  assert.deepEqual(notReused.omittedSections, []);
  assert.ok(notReused.text.includes('BG_OLD_MARKER'));
  const full = composeHandoffPromptDetailed(changed, 'architect', {
    taskMode: 'full', taskMd: '# TASK.md 现行', previousContext, reusedSession: true,
  });
  assert.ok(!full.omittedSections.includes('request'));
  assert.ok(!full.omittedSections.includes('review'));
  assert.ok(full.text.includes('REQ_NEW_MARKER'));
});

t('composeHandoffPromptDetailed: Guardian review is compact and ordered', () => {
  const review = {
    verdict: 'fail', phase: 'implementation', round: 2, receivedAt: 't',
    summary: `SUMMARY_START_${'s'.repeat(600)}`,
    issues: [
      { section: 'minor-section', severity: 'minor', comment: 'MINOR_COMMENT' },
      { section: 'major-section', severity: 'major', comment: 'MAJOR_COMMENT' },
      { section: 'blocker-section', severity: 'blocker', comment: 'BLOCKER_COMMENT' },
    ],
  };
  const s = { ...slowState(), lastReview: review };
  const { text } = composeHandoffPromptDetailed(s, 'architect', { taskMode: 'full', taskMd: '# TASK.md 正文' });
  assert.ok(!text.includes('"verdict":'));
  assert.ok(!text.includes('"issues":'));
  assert.ok(text.includes('verdict: fail；阶段：implementation 第 2 轮'));
  assert.match(text, /摘要：SUMMARY_START_/);
  assert.ok(!text.includes('s'.repeat(501)));
  const blocker = text.indexOf('- [blocker] blocker-section：BLOCKER_COMMENT');
  const major = text.indexOf('- [major] major-section：MAJOR_COMMENT');
  const minor = text.indexOf('- [minor] minor-section：MINOR_COMMENT');
  assert.ok(blocker >= 0 && major > blocker && minor > major, 'issues must be sorted blocker → major → minor');
  assert.match(text, /问题：/);
});

t('composeHandoffPromptDetailed: compact review truncates long issue lists and points to history', () => {
  const issues = Array.from({ length: 20 }, (_, i) => ({
    section: `S-${i}`, severity: 'blocker', comment: `${'Z'.repeat(400)}${i}`,
  }));
  const s = { ...slowState(), lastReview: { verdict: 'fail', phase: 'plan', round: 3, receivedAt: 't', summary: 'SUMMARY', issues } };
  const { text } = composeHandoffPromptDetailed(s, 'architect', { taskMode: 'full', taskMd: '# TASK.md 正文' });
  assert.ok(text.includes('verdict: fail；阶段：plan 第 3 轮'));
  assert.ok(text.includes('摘要：SUMMARY'));
  assert.ok(text.includes('- [blocker] S-0：'));
  assert.ok(!text.includes('Z'.repeat(401)), 'comment must be clipped to about 300 chars');
  assert.ok(text.includes(`${'Z'.repeat(300)}…`));
  assert.match(text, /- …其余 \d+ 条见历史审查文件（\.hana\/team-workflow\/history\/tw-test\/）/);
  const issueLines = text.split('\n').filter((line) => line.startsWith('- [blocker]'));
  assert.ok(issueLines.length > 0 && issueLines.length < 20);

  const pass = { ...slowState(), lastReview: { verdict: 'pass', phase: 'plan', round: 1, receivedAt: 't', summary: 'ok', issues: [] } };
  const passText = composeHandoffPromptDetailed(pass, 'architect', { taskMode: 'full', taskMd: '# TASK.md 正文' }).text;
  assert.ok(passText.includes('问题：（无）'));
});

export const cases = collected.cases;
