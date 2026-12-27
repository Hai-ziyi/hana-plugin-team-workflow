import assert from 'node:assert/strict';

import {
  createWorkflowState, decideTriage, recordRoleCompletion, recordGuardianReview,
  escalateWorkflow, composeHandoffPrompt, extractGuardianReview, normalizeGuardianReview,
  assertHandoffAllowed, buildFastTaskBrief, hasFinalGuardianPass, summarizeWorkflow,
  TeamWorkflowError,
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

export const cases = collected.cases;
