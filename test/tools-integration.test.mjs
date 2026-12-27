import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadWorkflowState } from '../lib/store.js';
import { recordPendingApproval, setApprovalOutcome } from '../lib/team-approval.js';
import { classifyShellCommand } from '../lib/gate-rules.js';
import { estimateTokens } from '../lib/workflow-core.js';

import { execute as beginExec } from '../tools/begin.js';
import { execute as statusExec } from '../tools/status.js';
import { execute as handoffExec } from '../tools/handoff.js';
import { execute as recordReviewExec } from '../tools/record_review.js';
import { execute as escalateExec } from '../tools/escalate.js';
import { execute as askExec } from '../tools/ask_user.js';
import { execute as approveExec } from '../tools/request_approval.js';
import { execute as readMemoryExec } from '../tools/read_memory.js';
import { execute as addMemoryExec } from '../tools/add_memory.js';

import { collect } from './helpers.mjs';

const collected = collect();
const { t } = collected;

function makeToolCtx(ws, { turns = [], hitl = 'on', sessionId = 'main-1', config: extraConfig = {} } = {}) {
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
  const config = { get: async (k) => (k === 'hitl' ? hitl : extraConfig[k]) };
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

t('read_memory: compact summary by default, with paging/query/detail/ids/includeEvents', async () => {
  const ws = tempWorkspace();
  const ctx = makeToolCtx(ws);
  await beginExec({ title: 'ReadT', request: 'ReadR', change_type: 'new-feature' }, ctx);
  const longText = `LONG_ENTRY_${'y'.repeat(320)}`;
  const addLong = JSON.parse((await addMemoryExec({
    layer: 'project', text: longText, kind: 'fact', importance: 'high', tags: ['long-tag'],
  }, ctx)).content[0].text);
  const addBeta = JSON.parse((await addMemoryExec({
    layer: 'project', text: 'BETA_QUERY_TARGET', kind: 'decision', importance: 'normal', tags: ['beta-tag'],
  }, ctx)).content[0].text);
  JSON.parse((await addMemoryExec({ layer: 'project', text: 'EVENT_QUERY_TARGET', kind: 'event', importance: 'low' }, ctx)).content[0].text);
  assert.equal(addLong.entry.kind, 'fact');
  assert.equal(addLong.entry.importance, 'high');
  assert.equal(addLong.archived, 0);

  const payload = JSON.parse((await readMemoryExec({}, ctx)).content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.layer, 'all');
  assert.equal(payload.stats, undefined);
  assert.equal(payload.path, undefined);
  assert.ok(payload.paging && typeof payload.paging === 'object');
  assert.equal(payload.paging.limit, 20);
  assert.equal(payload.paging.offset, 0);
  assert.equal(payload.paging.detail, 'summary');
  assert.ok(payload.paging.layers.project.total >= 5);
  assert.ok(payload.paging.layers.consensus.total >= 4);
  assert.ok(Array.isArray(payload.project) && Array.isArray(payload.consensus));
  assert.ok(payload.workflow && typeof payload.workflow === 'object');
  assert.equal(payload.workflow.status, 'active');
  const compact = payload.project.find((e) => e.id === addLong.entry.id);
  assert.equal(compact.textTruncated, true);
  assert.equal(compact.textChars, longText.length);
  assert.equal(compact.fingerprint, undefined);
  assert.equal(compact.source, undefined);
  assert.equal(compact.seenCount, undefined);
  assert.equal(compact.createdAt, undefined);
  // begin() wrote a workflow-begin event; add_memory added another event.
  assert.equal(payload.eventsOmitted, 2);
  assert.ok(!payload.project.some((e) => e.text === 'EVENT_QUERY_TARGET'));

  const page = JSON.parse((await readMemoryExec({ layer: 'project', limit: 2, offset: 1 }, ctx)).content[0].text);
  assert.equal(page.project.length, 2);
  assert.equal(page.consensus, undefined);
  assert.equal(page.paging.limit, 2);
  assert.equal(page.paging.offset, 1);
  assert.equal(page.paging.layers.project.returned, 2);
  assert.equal(page.paging.layers.project.hasMore, true);
  assert.equal(page.paging.layers.project.nextOffset, 3);
  assert.equal(page.paging.layers.consensus, undefined);

  const filtered = JSON.parse((await readMemoryExec({ layer: 'project', query: 'BETA_QUERY_TARGET' }, ctx)).content[0].text);
  assert.deepEqual(filtered.project.map((e) => e.id), [addBeta.entry.id]);
  assert.equal(filtered.paging.layers.project.total, 1);

  const withEvents = JSON.parse((await readMemoryExec({
    layer: 'project', includeEvents: true, query: 'EVENT_QUERY_TARGET',
  }, ctx)).content[0].text);
  assert.equal(withEvents.project.length, 1);
  assert.equal(withEvents.project[0].kind, 'event');
  assert.equal(withEvents.eventsOmitted, undefined);

  const full = JSON.parse((await readMemoryExec({ layer: 'all', detail: 'full' }, ctx)).content[0].text);
  assert.ok(full.stats && typeof full.stats.archived === 'number');
  assert.ok(typeof full.path === 'string' && full.path.includes('memory.json'));
  assert.ok(full.project.some((e) => e.id === addLong.entry.id && e.fingerprint !== undefined));

  const byId = JSON.parse((await readMemoryExec({ layer: 'project', ids: [addLong.entry.id] }, ctx)).content[0].text);
  assert.equal(byId.project.length, 1);
  assert.equal(byId.project[0].text, longText);
  assert.ok(byId.project[0].fingerprint);
  assert.equal(byId.stats, undefined);
  const bySingleId = JSON.parse((await readMemoryExec({ layer: 'project', id: addBeta.entry.id }, ctx)).content[0].text);
  assert.equal(bySingleId.project.length, 1);
  assert.equal(bySingleId.project[0].id, addBeta.entry.id);
  assert.ok(bySingleId.project[0].fingerprint);

  await assert.rejects(() => readMemoryExec({ limit: 0 }, ctx), /limit must be an integer/);
  await assert.rejects(() => readMemoryExec({ limit: 101 }, ctx), /limit must be an integer/);
  await assert.rejects(() => readMemoryExec({ limit: 1.5 }, ctx), /limit must be an integer/);
  await assert.rejects(() => readMemoryExec({ offset: -1 }, ctx), /offset must be an integer/);
  await assert.rejects(() => readMemoryExec({ detail: 'everything' }, ctx), /detail must be summary or full/);
  await assert.rejects(() => readMemoryExec({ ids: [''] }, ctx), /ids must be an array/);
  await assert.rejects(() => readMemoryExec({ id: '' }, ctx), /id must be a non-empty string/);
});

t('read_memory: memoryReadLimit config supplies the default limit and is clamped', async () => {
  const ws = tempWorkspace();
  const ctx = makeToolCtx(ws, { config: { memoryReadLimit: 2 } });
  await beginExec({ title: 'CfgT', request: 'CfgR', change_type: 'new-feature' }, ctx);
  const p = JSON.parse((await readMemoryExec({}, ctx)).content[0].text);
  assert.equal(p.paging.limit, 2);
  const pLow = JSON.parse((await readMemoryExec({}, makeToolCtx(ws, { config: { memoryReadLimit: 0 } }))).content[0].text);
  assert.equal(pLow.paging.limit, 1);
  const pHigh = JSON.parse((await readMemoryExec({}, makeToolCtx(ws, { config: { memoryReadLimit: 999 } }))).content[0].text);
  assert.equal(pHigh.paging.limit, 100);
  const pExplicit = JSON.parse((await readMemoryExec({ limit: 7 }, ctx)).content[0].text);
  assert.equal(pExplicit.paging.limit, 7);
});

t('handoff returns prompt/token/slice metrics and injects static role slices', async () => {
  const ws = tempWorkspace();
  const ctx = makeToolCtx(ws, {
    turns: ['architect wrote', GUARDIAN_PASS, 'coder implemented', GUARDIAN_PASS, 'ops done'],
  });
  await beginExec({ title: 'MetricsT', request: 'MetricsR', change_type: 'new-feature' }, ctx);
  writeTaskMd(ws);
  const p1 = JSON.parse((await handoffExec({}, ctx)).content[0].text);
  assert.equal(p1.ok, true);
  assert.equal(typeof p1.promptChars, 'number');
  assert.ok(p1.promptChars > 0);
  assert.equal(p1.promptChars, ctx.bus.state.sendCalls[0].text.length);
  assert.equal(p1.estimatedPromptTokens, estimateTokens(ctx.bus.state.sendCalls[0].text));
  assert.ok(p1.systemSliceChars > 0);
  assert.ok(p1.estimatedSystemTokens > 0);
  assert.ok(Array.isArray(p1.omittedSections));
  assert.equal(p1.memorySliceTokens, 1200);
  assert.equal(p1.roleSessionReset, false);
  assert.equal(p1.roleSessionReused, false);
  assert.equal(p1.promptWarn, undefined);
  const system1 = ctx.bus.state.sendCalls[0].context.system.join('\n');
  assert.ok(!system1.includes('上次审查结论'));
  assert.ok(!system1.includes('当前待办'));
  assert.ok(!system1.includes('TASK.md 路径'));
  assert.ok(!system1.includes('### 工作流状态'));

  const p2 = JSON.parse((await handoffExec({}, ctx)).content[0].text);
  assert.equal(p2.nextRole, 'coder');
  const p3 = JSON.parse((await handoffExec({}, ctx)).content[0].text);
  assert.equal(p3.role, 'coder');
  assert.equal(p3.roleSessionReused, false);
  const coderPrompt = ctx.bus.state.sendCalls[2].text;
  assert.ok(coderPrompt.includes('verdict: pass；阶段：plan 第 1 轮'));
  assert.ok(!coderPrompt.includes('"verdict":'));
  assert.ok(!coderPrompt.includes('上次审查结论'));
  const system3 = ctx.bus.state.sendCalls[2].context.system.join('\n');
  assert.ok(!system3.includes('上次审查结论'));
  assert.ok(!system3.includes('### 当前 TASK.md / 工作流状态'));
  assert.ok(system3.includes('实施约定'));
  assert.ok(system3.includes('Coder'));
  const p4 = JSON.parse((await handoffExec({}, ctx)).content[0].text);
  assert.equal(p4.role, 'guardian');
  assert.equal(p4.roleSessionReused, true);
  assert.equal(p4.roleSessionReset, false);
  const guardianFinalPrompt = ctx.bus.state.sendCalls[3].text;
  // The implementation-phase Guardian still sees the previous (plan) review in its prompt.
  assert.ok(guardianFinalPrompt.includes('verdict: pass；阶段：plan 第 1 轮'));
  const p5 = JSON.parse((await handoffExec({}, ctx)).content[0].text);
  assert.equal(p5.role, 'ops');
  assert.equal(p5.nextRole, null);
  const opsPrompt = ctx.bus.state.sendCalls[4].text;
  assert.ok(opsPrompt.includes('verdict: pass；阶段：implementation 第 1 轮'));
  assert.ok(!opsPrompt.includes('"verdict":'));
});

t('handoff honors memorySliceTokens and handoffPromptWarnChars config', async () => {
  const ws = tempWorkspace();
  const ctx = makeToolCtx(ws, {
    turns: ['architect wrote'],
    config: { memorySliceTokens: 300, handoffPromptWarnChars: 2000 },
  });
  await beginExec({ title: 'WarnT', request: `LONG_REQUEST_${'r'.repeat(2500)}`, change_type: 'new-feature' }, ctx);
  const p = JSON.parse((await handoffExec({}, ctx)).content[0].text);
  assert.equal(p.memorySliceTokens, 300);
  assert.ok(p.promptChars > 2000);
  assert.equal(typeof p.promptWarn, 'string');
  assert.match(p.promptWarn, /超过告警阈值 2000/);
  assert.match(p.promptWarn, /字符/);
});

t('handoff shows a one-shot approval only to the role that owns it', async () => {
  const ws = tempWorkspace();
  const ctx = makeToolCtx(ws, {
    turns: ['architect wrote', GUARDIAN_PASS, 'coder implemented', GUARDIAN_PASS, 'ops done'],
  });
  const begin = JSON.parse((await beginExec({ title: 'GrantT', request: 'GrantR', change_type: 'new-feature' }, ctx)).content[0].text);
  writeTaskMd(ws);
  const command = 'rm -rf /tmp/ops-approved-marker';
  const classification = classifyShellCommand('bash', command);
  const grant = recordPendingApproval(ws, {
    workflowId: begin.workflowId, mainSessionId: 'main-1', role: 'ops', toolName: 'bash',
    classification, command, createdAt: new Date().toISOString(),
  });
  setApprovalOutcome(ws, grant.id, 'allowed-once', new Date().toISOString());
  await handoffExec({}, ctx); // architect
  assert.ok(!ctx.bus.state.sendCalls[0].text.includes('ops-approved-marker'));
  assert.ok(!ctx.bus.state.sendCalls[0].text.includes('已获用户一次性批准的动作'));
  await handoffExec({}, ctx); // guardian plan
  assert.ok(!ctx.bus.state.sendCalls[1].text.includes('ops-approved-marker'));
  await handoffExec({}, ctx); // coder
  assert.ok(!ctx.bus.state.sendCalls[2].text.includes('ops-approved-marker'));
  await handoffExec({}, ctx); // guardian final
  assert.ok(!ctx.bus.state.sendCalls[3].text.includes('ops-approved-marker'));
  const h5 = JSON.parse((await handoffExec({}, ctx)).content[0].text);
  assert.equal(h5.role, 'ops');
  assert.equal(h5.nextRole, null);
  const opsPrompt = ctx.bus.state.sendCalls[4].text;
  assert.ok(opsPrompt.includes('## 已获用户一次性批准的动作'));
  assert.ok(opsPrompt.includes(`命令：\n${command}`));
  assert.ok(opsPrompt.includes('allowed-once'));
  assert.ok(opsPrompt.includes('授权用后即消费'));
});

t('roleSessionMaxTurns=1 resets the Guardian session on its second use', async () => {
  const ws = tempWorkspace();
  const ctx = makeToolCtx(ws, {
    turns: ['architect wrote', GUARDIAN_PASS, 'coder implemented', GUARDIAN_PASS, 'ops done'],
    config: { roleSessionMaxTurns: 1 },
  });
  await beginExec({ title: 'ResetT', request: 'ResetR', change_type: 'new-feature' }, ctx);
  writeTaskMd(ws);
  const p1 = JSON.parse((await handoffExec({}, ctx)).content[0].text);
  const p2 = JSON.parse((await handoffExec({}, ctx)).content[0].text);
  const p3 = JSON.parse((await handoffExec({}, ctx)).content[0].text);
  assert.equal(p1.roleSessionReset, false);
  assert.equal(p2.roleSessionReset, false);
  assert.equal(p3.roleSessionReset, false);
  assert.equal(ctx.bus.state.sessions.length, 3);
  const p4 = JSON.parse((await handoffExec({}, ctx)).content[0].text);
  assert.equal(p4.role, 'guardian');
  assert.equal(p4.roleSessionReset, true);
  assert.equal(p4.roleSessionReused, false);
  assert.equal(ctx.bus.state.sessions.length, 4);
  assert.equal(p4.nextRole, 'ops');
  assert.ok(ctx.bus.state.sendCalls[3].text.includes('task_mode: full'));
  assert.ok(ctx.bus.state.sendCalls[3].text.includes('## TASK.md 全文'));
  let state = loadWorkflowState(ws, 'main-1');
  assert.equal(state.roleSessions.guardian.sessionId, 'sess-4');
  assert.equal(state.roleSessions.guardian.turns, 1);
  assert.equal(state.roleSessions.coder.turns, 1);
  const p5 = JSON.parse((await handoffExec({}, ctx)).content[0].text);
  assert.equal(p5.role, 'ops');
  assert.equal(ctx.bus.state.sessions.length, 5);
  state = loadWorkflowState(ws, 'main-1');
  assert.equal(state.status, 'completed');
});

t('a role-session reset promotes a delta handoff to full', async () => {
  const ws = tempWorkspace();
  const ctx = makeToolCtx(ws, {
    turns: ['architect r1', GUARDIAN_FAIL, 'architect r2'],
    config: { roleSessionMaxTurns: 1 },
  });
  await beginExec({ title: 'PromoteT', request: 'PromoteR', change_type: 'new-feature' }, ctx);
  writeTaskMd(ws);
  await handoffExec({}, ctx); // architect, session 1
  await handoffExec({}, ctx); // guardian fail -> architect r2
  const h3 = JSON.parse((await handoffExec({ task_mode: 'delta', task_delta: 'DELTA_AFTER_RESET' }, ctx)).content[0].text);
  assert.equal(h3.ok, true);
  assert.equal(h3.role, 'architect');
  assert.equal(h3.roleSessionReset, true);
  assert.equal(h3.roleSessionReused, false);
  assert.ok(Array.isArray(h3.omittedSections));
  const prompt = ctx.bus.state.sendCalls[2].text;
  assert.ok(prompt.includes('task_mode: full'));
  assert.ok(prompt.includes('## TASK.md 全文'));
  assert.ok(prompt.includes('## 本次补充的 TASK.md 增量/修订说明'));
  assert.ok(prompt.includes('DELTA_AFTER_RESET'));
  assert.ok(!prompt.includes('task_mode: delta'));
  assert.equal(ctx.bus.state.sessions.length, 3);
  const state = loadWorkflowState(ws, 'main-1');
  assert.equal(state.handoffs[state.handoffs.length - 1].taskMode, 'full');
  assert.equal(state.roleSessions.architect.turns, 1);
  assert.notEqual(state.roleSessions.architect.sessionId, 'sess-1');
});

t('delta handoff reuses the role session and omits unchanged request/background with task_delta', async () => {
  const ws = tempWorkspace();
  const ctx = makeToolCtx(ws, { turns: ['architect r1', GUARDIAN_FAIL, 'architect r2'] });
  await beginExec({ title: 'DeltaT', request: 'REQ_TOOL_DELTA_MARKER_XYZ', change_type: 'new-feature' }, ctx);
  writeTaskMd(ws);
  await handoffExec({}, ctx);
  await handoffExec({}, ctx);
  const h3 = JSON.parse((await handoffExec({ task_mode: 'delta', task_delta: 'DELTA_CHANGE_MARKER' }, ctx)).content[0].text);
  assert.equal(h3.ok, true);
  assert.equal(h3.role, 'architect');
  assert.equal(h3.roleSessionReused, true);
  assert.equal(h3.roleSessionReset, false);
  assert.ok(h3.omittedSections.includes('request'));
  assert.ok(h3.omittedSections.includes('background'));
  assert.ok(!h3.omittedSections.includes('review'));
  const prompt = ctx.bus.state.sendCalls[2].text;
  assert.ok(prompt.includes('task_mode: delta'));
  assert.ok(prompt.includes('DELTA_CHANGE_MARKER'));
  assert.ok(prompt.includes('TASK.md 本轮增量'));
  assert.ok(prompt.includes('（与上一轮相同，见本会话历史）'));
  assert.ok(!prompt.includes('REQ_TOOL_DELTA_MARKER_XYZ'));
  const state = loadWorkflowState(ws, 'main-1');
  const lastHandoff = state.handoffs[state.handoffs.length - 1];
  assert.equal(lastHandoff.role, 'architect');
  assert.equal(lastHandoff.taskMode, 'delta');
  assert.ok(Array.isArray(lastHandoff.omittedSections));
  assert.equal(typeof lastHandoff.contextHashes.request, 'string');
});

t('add_memory: kind/importance/key are project-only and persisted', async () => {
  const ws = tempWorkspace();
  const ctx = makeToolCtx(ws);
  await assert.rejects(() => addMemoryExec({ layer: 'consensus', text: 'x', category: 'general', kind: 'fact' }, ctx), /only allowed when layer=project/);
  await assert.rejects(() => addMemoryExec({ layer: 'consensus', text: 'x', category: 'general', importance: 'pinned' }, ctx), /only allowed when layer=project/);
  await assert.rejects(() => addMemoryExec({ layer: 'consensus', text: 'x', category: 'general', key: 'slot.consensus' }, ctx), /only allowed when layer=project/);
  await assert.rejects(() => addMemoryExec({ layer: 'project', text: 'x', kind: 'bogus' }, ctx), /kind must be one of/);
  await assert.rejects(() => addMemoryExec({ layer: 'project', text: 'x', importance: 'bogus' }, ctx), /importance must be one of/);
  const r1 = JSON.parse((await addMemoryExec({
    layer: 'project', text: 'SLOT_V1', kind: 'decision', importance: 'high', key: 'slot.tool', tags: ['a'],
  }, ctx)).content[0].text);
  assert.equal(r1.deduped, false);
  assert.equal(r1.entry.kind, 'decision');
  assert.equal(r1.entry.importance, 'high');
  assert.equal(r1.entry.key, 'slot.tool');
  const r2 = JSON.parse((await addMemoryExec({
    layer: 'project', text: 'SLOT_V2 changed', kind: 'fact', importance: 'normal', key: 'slot.tool', tags: ['b'],
  }, ctx)).content[0].text);
  assert.equal(r2.deduped, true);
  assert.equal(r2.entry.id, r1.entry.id);
  assert.equal(r2.entry.text, 'SLOT_V2 changed');
  assert.equal(r2.entry.kind, 'fact');
  assert.equal(r2.entry.importance, 'normal');
  assert.deepEqual([...r2.entry.tags].sort(), ['a', 'b']);
  assert.ok(r2.memoryFile.includes('.hana'));
});

export const cases = collected.cases;
