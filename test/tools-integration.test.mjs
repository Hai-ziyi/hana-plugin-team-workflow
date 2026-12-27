import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadWorkflowState } from '../lib/store.js';
import { recordPendingApproval } from '../lib/team-approval.js';
import { classifyShellCommand } from '../lib/gate-rules.js';

import { execute as beginExec } from '../tools/begin.js';
import { execute as statusExec } from '../tools/status.js';
import { execute as handoffExec } from '../tools/handoff.js';
import { execute as recordReviewExec } from '../tools/record_review.js';
import { execute as escalateExec } from '../tools/escalate.js';
import { execute as askExec } from '../tools/ask_user.js';
import { execute as approveExec } from '../tools/request_approval.js';
import { execute as readMemoryExec } from '../tools/read_memory.js';

import { collect } from './helpers.mjs';

const collected = collect();
const { t } = collected;

function makeToolCtx(ws, { turns = [], hitl = 'on', sessionId = 'main-1' } = {}) {
  const state = {
    agents: [], created: [], sessions: [], sendCalls: [], subscribers: [], history: [], abortCalls: [],
  };
  const bus = {
    async request(type, payload) {
      if (type === 'agent:list') return { agents: state.agents };
      if (type === 'agent:create') {
        const a = { id: `agent-${state.created.length + 1}`, name: payload.name, initialFiles: payload.initialFiles };
        state.created.push(a); state.agents.push(a);
        return { agent: a };
      }
      if (type === 'session:create') {
        const n = state.sessions.length + 1;
        const s = { sessionId: `sess-${n}`, sessionRef: { sessionId: `sess-${n}`, sessionPath: `/s/role-${n}` }, sessionPath: `/s/role-${n}` };
        state.sessions.push(s);
        return s;
      }
      if (type === 'session:send') {
        state.sendCalls.push(payload);
        const text = turns.shift();
        const assistant = text ? { role: 'assistant', content: text } : null;
        if (assistant) state.history.push(assistant);
        const sp = payload.sessionRef?.sessionPath ?? payload.sessionPath;
        // Emulate Pi 1.7.0 run events: agent_end carries this run's new messages
        // and agent_settled closes the run. Both go only to matching scopes.
        const emit = (event) => {
          for (const s of [...state.subscribers]) {
            if (s.filter?.sessionPath && s.filter.sessionPath !== sp) continue;
            const types = s.filter?.types;
            if (types) {
              const allowed = types instanceof Set ? types.has(event.type) : Array.isArray(types) && types.includes(event.type);
              if (!allowed) continue;
            }
            s.cb(event, sp);
          }
        };
        emit({ type: 'agent_end', messages: assistant ? [assistant] : [], willRetry: false });
        emit({ type: 'agent_settled', aborted: false });
        return { accepted: true };
      }
      if (type === 'session:history') return { messages: [...state.history] };
      if (type === 'session:get') return { session: { cwd: ws } };
      if (type === 'session:abort') { state.abortCalls.push(payload); return { aborted: true }; }
      throw new Error(`unexpected bus request ${type}`);
    },
    subscribe(cb, filter) {
      const entry = { cb, filter };
      state.subscribers.push(entry);
      return () => {
        const i = state.subscribers.indexOf(entry);
        if (i >= 0) state.subscribers.splice(i, 1);
      };
    },
    state,
  };
  const config = { get: async (k) => (k === 'hitl' ? hitl : undefined) };
  return {
    executionBoundary: { workbench: { root: ws } },
    sessionId,
    sessionRef: { sessionId },
    pluginId: 'team-workflow',
    pluginDir: '/plugin',
    dataDir: '/data',
    bus,
    config,
  };
}

function tempWorkspace() {
  return mkdtempSync(join(tmpdir(), 'hana-tw-int-'));
}

function writeTaskMd(ws) {
  writeFileSync(join(ws, 'TASK.md'), '# TASK.md\n\n## 1. 需求概述\n\n模拟 Architect 产出的 TASK.md。\n\n## 5. 验收标准\n1. 通过测试。\n', 'utf8');
}

const GUARDIAN_PASS = JSON.stringify({ verdict: 'pass', issues: [], summary: 'ok' });
const GUARDIAN_FAIL = JSON.stringify({ verdict: 'fail', issues: [{ section: 's', severity: 'major', comment: 'c' }], summary: 'no' });

t('begin + status: slow workflow starts at architect', async () => {
  const ws = tempWorkspace();
  const ctx = makeToolCtx(ws);
  const begin = await beginExec({ title: 'T', request: 'R', change_type: 'new-feature' }, ctx);
  assert.equal(begin.content[0].type, 'text');
  const payload = JSON.parse(begin.content[0].text);
  assert.equal(payload.mode, 'slow');
  assert.equal(payload.nextRole, 'architect');
  const status = await statusExec({}, ctx);
  const statusPayload = JSON.parse(status.content[0].text);
  assert.equal(statusPayload.active, true);
  assert.equal(statusPayload.nextRole, 'architect');
});

t('read_memory lets the main session pull its orchestration memory slice', async () => {
  const ws = tempWorkspace();
  const ctx = makeToolCtx(ws);
  await beginExec({ title: 'T', request: 'R', change_type: 'new-feature' }, ctx);
  const res = await readMemoryExec({ layer: 'all' }, ctx);
  assert.equal(res.content[0].type, 'text');
  const payload = JSON.parse(res.content[0].text);
  assert.equal(payload.ok, true);
  assert.ok(Array.isArray(payload.project) && payload.project.length > 0, 'project memory is readable');
  assert.ok(Array.isArray(payload.consensus) && payload.consensus.length > 0, 'consensus memory is readable');
  assert.ok(payload.workflow && typeof payload.workflow === 'object', 'workflow snapshot is readable');
  // A main-session call must not depend on any system-prompt injection.
  const projectRes = await readMemoryExec({ layer: 'project', query: 'T' }, ctx);
  const projectPayload = JSON.parse(projectRes.content[0].text);
  assert.equal(projectPayload.ok, true);
  assert.ok(Array.isArray(projectPayload.project));
});

t('handoff blocks on a missing workflow', async () => {
  const ws = tempWorkspace();
  const ctx = makeToolCtx(ws);
  await assert.rejects(() => handoffExec({}, ctx), /team-workflow_begin first/);
});

t('full slow loop auto-advances with Guardian session reuse', async () => {
  const ws = tempWorkspace();
  const ctx = makeToolCtx(ws, { turns: [
    'architect wrote TASK.md',            // architect
    GUARDIAN_PASS,                        // guardian (plan)
    'coder implemented',                  // coder
    GUARDIAN_PASS,                        // guardian (implementation, reused session)
    'ops release checklist',              // ops
  ] });
  await beginExec({ title: 'T', request: 'R', change_type: 'new-feature' }, ctx);
  writeTaskMd(ws);
  const h1 = await handoffExec({}, ctx);
  assert.equal(JSON.parse(h1.content[0].text).nextRole, 'guardian');
  const h2 = await handoffExec({}, ctx);
  assert.equal(JSON.parse(h2.content[0].text).nextRole, 'coder');
  const h3 = await handoffExec({}, ctx);
  assert.equal(JSON.parse(h3.content[0].text).nextRole, 'guardian');
  const h4 = await handoffExec({}, ctx);
  const p4 = JSON.parse(h4.content[0].text);
  assert.equal(p4.nextRole, 'ops');
  assert.equal(p4.roleSessionReused, true);
  const h5 = await handoffExec({}, ctx);
  const p5 = JSON.parse(h5.content[0].text);
  assert.equal(p5.nextRole, null);

  // 4 unique roles = 4 sessions; guardian created once and reused.
  assert.equal(ctx.bus.state.sessions.length, 4);
  const state = loadWorkflowState(ws, 'main-1');
  assert.equal(state.status, 'completed');
  assert.equal(state.phase, 'done');
});

t('guardian 3-round fail escalates and rejects further handoff', async () => {
  const ws = tempWorkspace();
  const ctx = makeToolCtx(ws, { turns: [
    'architect r1', GUARDIAN_FAIL,
    'architect r2', GUARDIAN_FAIL,
    'architect r3', GUARDIAN_FAIL,
  ] });
  await beginExec({ title: 'T', request: 'R', change_type: 'new-feature' }, ctx);
  writeTaskMd(ws);
  await handoffExec({}, ctx); // architect
  await handoffExec({}, ctx); // guardian fail -> architect r2
  await handoffExec({}, ctx); // architect
  await handoffExec({}, ctx); // guardian fail -> architect r3
  await handoffExec({}, ctx); // architect
  const h6 = await handoffExec({}, ctx); // guardian fail -> escalated
  const p6 = JSON.parse(h6.content[0].text);
  assert.equal(p6.nextRole, null);
  const state = loadWorkflowState(ws, 'main-1');
  assert.equal(state.status, 'escalated');
  assert.equal(state.escalation.reason, 'max_rounds');
  await assert.rejects(() => handoffExec({}, ctx), /gate is closed/);
});

t('record_review manual fallback advances the gate', async () => {
  const ws = tempWorkspace();
  const ctx = makeToolCtx(ws, { turns: ['architect wrote'] });
  await beginExec({ title: 'T', request: 'R', change_type: 'new-feature' }, ctx);
  await handoffExec({}, ctx); // architect -> guardian
  const res = await recordReviewExec({ verdict: 'pass', summary: 'ok', issues: [] }, ctx);
  const p = JSON.parse(res.content[0].text);
  assert.equal(p.nextRole, 'coder');
});

t('escalate tool closes the gate', async () => {
  const ws = tempWorkspace();
  const ctx = makeToolCtx(ws);
  await beginExec({ title: 'T', request: 'R', change_type: 'new-feature' }, ctx);
  const res = await escalateExec({ reason: 'needs_user', message: 'blocked' }, ctx);
  const p = JSON.parse(res.content[0].text);
  assert.equal(p.nextRole, null);
});

t('request_approval: handler records one-shot grant; self-approval forbidden', async () => {
  const ws = tempWorkspace();
  const ctx = makeToolCtx(ws);
  await beginExec({ title: 'T', request: 'R', change_type: 'new-feature' }, ctx);
  const classification = classifyShellCommand('bash', 'git push origin main');
  const created = recordPendingApproval(ws, {
    workflowId: 'tw-1', mainSessionId: 'main-1', role: 'ops', toolName: 'bash',
    classification, command: 'git push origin main', createdAt: new Date().toISOString(),
  });
  // Self-approval via decision param is forbidden.
  await assert.rejects(() => approveExec({ approval_id: created.id, decision: 'approved' }, ctx), /self-reported/);
  // Handler running (Hana pipeline granted) records the one-shot grant.
  const res = await approveExec({ approval_id: created.id }, ctx);
  const p = JSON.parse(res.content[0].text);
  assert.equal(p.outcome, 'allowed-once');
  assert.equal(p.approved, true);
  assert.equal(p.approvedGrants.length, 1);
});

t('request_approval: rejected escalates the workflow', async () => {
  const ws = tempWorkspace();
  const ctx = makeToolCtx(ws);
  await beginExec({ title: 'T', request: 'R', change_type: 'new-feature' }, ctx);
  const classification = classifyShellCommand('bash', 'git push');
  const created = recordPendingApproval(ws, {
    workflowId: 'tw-1', mainSessionId: 'main-1', role: 'ops', toolName: 'bash',
    classification, command: 'git push', createdAt: new Date().toISOString(),
  });
  const res = await approveExec({ approval_id: created.id, decision: 'rejected' }, ctx);
  const p = JSON.parse(res.content[0].text);
  assert.equal(p.outcome, 'rejected');
  const state = loadWorkflowState(ws, 'main-1');
  assert.equal(state.status, 'escalated');
});

t('ask_user two-stage gate blocks handoff while pending, clears on answer', async () => {
  const ws = tempWorkspace();
  const ctx = makeToolCtx(ws, { turns: ['architect wrote'] });
  await beginExec({ title: 'T', request: 'R', change_type: 'new-feature' }, ctx);
  const ask1 = await askExec({ question: 'which approach?' }, ctx);
  const q1 = JSON.parse(ask1.content[0].text);
  assert.equal(q1.awaiting_user, true);
  assert.ok(q1.questionId);
  // handoff is refused while the question is pending
  await assert.rejects(() => handoffExec({}, ctx), /HITL_ASK_REQUIRED/);
  const ask2 = await askExec({ question_id: q1.questionId, answer: 'option A' }, ctx);
  const q2 = JSON.parse(ask2.content[0].text);
  assert.equal(q2.decisionRecorded, true);
  // now handoff can proceed
  const h1 = await handoffExec({}, ctx);
  assert.equal(JSON.parse(h1.content[0].text).nextRole, 'guardian');
});

t('handoff refuses when a pending approval exists (hitl on)', async () => {
  const ws = tempWorkspace();
  const ctx = makeToolCtx(ws, { turns: ['architect wrote'] });
  await beginExec({ title: 'T', request: 'R', change_type: 'new-feature' }, ctx);
  const classification = classifyShellCommand('bash', 'git push');
  recordPendingApproval(ws, {
    workflowId: 'tw-1', mainSessionId: 'main-1', role: 'ops', toolName: 'bash',
    classification, command: 'git push', createdAt: new Date().toISOString(),
  });
  await assert.rejects(() => handoffExec({}, ctx), /HITL_APPROVAL_REQUIRED/);
});

export const cases = collected.cases;
