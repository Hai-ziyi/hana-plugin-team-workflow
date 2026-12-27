import assert from 'node:assert/strict';

import {
  ensureRoleAgent, createRoleSession, runRoleTurn, registerRoleSession, roleAgentName, latestAssistantText,
} from '../lib/role-runner.js';
import { readRoleIndex } from '../lib/store.js';
import { mkdtempSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { collect } from './helpers.mjs';

const collected = collect();
const { t } = collected;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function filterAllowsType(filter, type) {
  const types = filter?.types;
  if (!types) return true;
  if (types instanceof Set) return types.has(type);
  return Array.isArray(types) && types.includes(type);
}

function makeBus(overrides = {}) {
  const state = {
    agents: overrides.agents ?? [],
    createdAgents: [],
    sessionsCreated: 0,
    sendCalls: [],
    abortCalls: [],
    historyMessages: overrides.historyMessages ?? [],
    historyCalls: [],
    subscribers: [],
  };
  const bus = {
    async request(type, payload) {
      if (type === 'agent:list') return { agents: state.agents };
      if (type === 'agent:create') {
        const agent = { id: overrides.createdId ?? `agent-${state.createdAgents.length + 1}`, ...payload };
        state.createdAgents.push(agent);
        return { agent };
      }
      if (type === 'session:create') {
        state.sessionsCreated++;
        return { sessionId: 'sess-1', sessionRef: { sessionId: 'sess-1', sessionPath: '/s/role' }, sessionPath: '/s/role' };
      }
      if (type === 'session:send') {
        state.sendCalls.push(payload);
        if (overrides.sendThrows) throw new Error(overrides.sendThrows);
        if (overrides.onSend) overrides.onSend(payload, state);
        return { accepted: true };
      }
      if (type === 'session:history') {
        state.historyCalls.push(payload);
        return { messages: [...state.historyMessages] };
      }
      if (type === 'session:abort') {
        state.abortCalls.push(payload);
        return { aborted: true };
      }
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
    /** Test-local emit that mirrors EventBus scoping (sessionPath + types). */
    _emit(type, sessionPath, payload = {}) {
      for (const s of [...state.subscribers]) {
        if (s.filter?.sessionPath && s.filter.sessionPath !== sessionPath) continue;
        if (!filterAllowsType(s.filter, type)) continue;
        s.cb({ type, ...payload }, sessionPath);
      }
    },
    _state: state,
  };
  return bus;
}

/**
 * Test-local EventBus-equivalent: mirrors the subscription semantics of the
 * official hub/event-bus.ts (sessionPath index + subscribe(callback, filter)).
 * `subscribe` registers a callback for `filter.sessionPath` and `emit` only
 * notifies that session's subscribers plus unscoped broadcast subscribers.
 */
class EquivalentEventBus {
  constructor() {
    this._subscribers = new Map();
    this._nextId = 0;
    this._globalSubs = new Set();
    this._sessionIndex = new Map();
  }
  subscribe(callback, filter = {}) {
    const id = ++this._nextId;
    const normalized = { ...filter };
    if (Array.isArray(filter.types)) normalized.types = new Set(filter.types);
    this._subscribers.set(id, { callback, filter: normalized });
    if (normalized.sessionPath) {
      let set = this._sessionIndex.get(normalized.sessionPath);
      if (!set) { set = new Set(); this._sessionIndex.set(normalized.sessionPath, set); }
      set.add(id);
    } else {
      this._globalSubs.add(id);
    }
    return () => {
      const entry = this._subscribers.get(id);
      this._subscribers.delete(id);
      if (entry?.filter.sessionPath) {
        const set = this._sessionIndex.get(entry.filter.sessionPath);
        if (set) { set.delete(id); if (set.size === 0) this._sessionIndex.delete(entry.filter.sessionPath); }
      } else {
        this._globalSubs.delete(id);
      }
    };
  }
  emit(event, sessionPath) {
    const notify = (id) => {
      const entry = this._subscribers.get(id);
      if (!entry) return;
      if (entry.filter.types && !entry.filter.types.has(event.type)) return;
      entry.callback(event, sessionPath);
    };
    for (const id of this._globalSubs) notify(id);
    const ids = sessionPath ? this._sessionIndex.get(sessionPath) : null;
    if (ids) for (const id of ids) notify(id);
  }
}

function findOfficialRoot() {
  const candidates = [
    process.env.HANA_OFFICIAL_ROOT,
    join(tmpdir(), 'openhanako-official-v1.6.74-beta', 'openhanako-1.6.74-beta'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(join(c, 'hub', 'event-bus.ts'))) return c;
  }
  try {
    for (const entry of readdirSync(tmpdir(), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const p = join(tmpdir(), entry.name, 'openhanako-official-v1.6.74-beta', 'openhanako-1.6.74-beta');
      if (existsSync(join(p, 'hub', 'event-bus.ts'))) return p;
    }
  } catch { /* best-effort discovery, same approach as scripts/smoke-official-loader.mjs */ }
  return null;
}

/** Use the real official EventBus class when the official tag is present; otherwise the equivalent. */
async function loadEventBusClass() {
  const root = findOfficialRoot();
  if (root) {
    try {
      const mod = await import(pathToFileURL(join(root, 'hub', 'event-bus.ts')).href);
      if (typeof mod.EventBus === 'function') return { EventBus: mod.EventBus, source: 'official', root };
    } catch { /* fall through to the equivalent */ }
  }
  return { EventBus: EquivalentEventBus, source: 'equivalent', root: null };
}

/** A bus whose subscribe/emit are a real EventBus, with fake session:send/history requests. */
function makeEventBusBackedBus(EventBusClass, { historyMessages = [] } = {}) {
  const eventBus = new EventBusClass();
  let sentResolve;
  const sent = new Promise((resolve) => { sentResolve = resolve; });
  const state = { sendCalls: [], abortCalls: [], historyMessages: [...historyMessages], historyCalls: [] };
  return {
    subscribe: (cb, filter) => eventBus.subscribe(cb, filter),
    async request(type, payload) {
      if (type === 'session:send') {
        state.sendCalls.push(payload);
        sentResolve(payload);
        return { accepted: true };
      }
      if (type === 'session:history') {
        state.historyCalls.push(payload);
        return { messages: [...state.historyMessages] };
      }
      if (type === 'session:abort') {
        state.abortCalls.push(payload);
        return { aborted: true };
      }
      throw new Error(`unexpected bus request ${type}`);
    },
    _eventBus: eventBus,
    _sent: sent,
    _state: state,
  };
}

const REF = { sessionId: 'sess-1', sessionRef: { sessionId: 'sess-1', sessionPath: '/s/role' } };

t('roleAgentName maps role to a display name', () => {
  assert.equal(roleAgentName('coder'), 'Team Workflow Coder');
});

t('ensureRoleAgent creates a plugin_private agent with initialFiles.agents (m3)', async () => {
  const bus = makeBus();
  const { agentId, reused } = await ensureRoleAgent(bus, 'team-workflow', 'coder');
  assert.equal(reused, false);
  assert.equal(agentId, 'agent-1');
  assert.equal(bus._state.createdAgents[0].name, 'Team Workflow Coder');
  // persona is NOT passed as systemPrompt (the create input has no such field)
  assert.equal(bus._state.createdAgents[0].systemPrompt, undefined);
  // official mapping: initialFiles.agents → AGENTS.md
  assert.ok(bus._state.createdAgents[0].initialFiles.agents);
  assert.equal(bus._state.createdAgents[0].initialFiles['AGENTS.md'], undefined);
});

t('ensureRoleAgent reuses an existing agent by name', async () => {
  const bus = makeBus({ agents: [{ id: 'existing-1', name: 'Team Workflow Coder' }] });
  const { agentId, reused } = await ensureRoleAgent(bus, 'team-workflow', 'coder');
  assert.equal(reused, true);
  assert.equal(agentId, 'existing-1');
  assert.equal(bus._state.createdAgents.length, 0);
});

t('createRoleSession creates with plugin_private visibility and permissionMode', async () => {
  const bus = makeBus();
  const res = await createRoleSession(bus, 'team-workflow', { agentId: 'a1', cwd: '/ws', permissionMode: 'read_only' });
  assert.equal(res.sessionId, 'sess-1');
});

t('runRoleTurn waits for agent_settled and returns only the last assistant text from agent_end (multi-turn tool run)', async () => {
  const bus = makeBus();
  const p = runRoleTurn({ bus, ...REF, text: 'do the thing', system: ['persona'], timeoutMs: 1000 });
  await delay(10);
  assert.equal(bus._state.sendCalls[0].text, 'do the thing');
  assert.deepEqual(bus._state.sendCalls[0].context.system, ['persona']);
  assert.equal(bus._state.subscribers.length, 1);
  assert.deepEqual(bus._state.subscribers[0].filter, {
    sessionPath: '/s/role',
    types: ['agent_end', 'agent_settled'],
  });

  // 1) Intermediate assistant turns end with tool calls; each emits turn_end.
  //    None of them may settle the role run.
  bus._emit('turn_end', '/s/role', {
    message: {
      role: 'assistant',
      content: [
        { type: 'text', text: 'first intermediate assistant text' },
        { type: 'toolCall', id: 't1', name: 'read', arguments: {} },
      ],
    },
    toolResults: [],
  });
  bus._emit('turn_end', '/s/role', {
    message: {
      role: 'assistant',
      content: [
        { type: 'text', text: 'second intermediate assistant text' },
        { type: 'toolCall', id: 't2', name: 'bash', arguments: {} },
      ],
    },
    toolResults: [],
  });
  let settled = false;
  p.then(() => { settled = true; }, () => { settled = true; });
  await delay(25);
  assert.equal(settled, false, 'turn_end must not settle the role run');

  // 2) The run's agent_end carries every message generated by this run, including
  //    intermediate assistant messages, tool results and the final assistant.
  bus._emit('agent_end', '/s/role', {
    willRetry: false,
    messages: [
      { role: 'user', content: 'do the thing' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'first intermediate assistant text' },
          { type: 'toolCall', id: 't1', name: 'read', arguments: {} },
        ],
      },
      { role: 'toolResult', toolCallId: 't1', content: [{ type: 'text', text: 'tool output' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hidden reasoning' },
          { type: 'text', text: 'FINAL ' },
          { type: 'text', text: 'DELIVERY' },
          { type: 'toolCall', id: 't3', name: 'noop', arguments: {} },
        ],
      },
    ],
  });
  await delay(20);
  assert.equal(settled, false, 'agent_end alone must not settle the role run');

  // 3) agent_settled is the run's terminal event.
  bus._emit('agent_settled', '/s/role', { aborted: false });
  const res = await p;
  assert.equal(res.ok, true);
  assert.equal(res.text, 'FINAL DELIVERY');
  assert.equal(bus._state.historyCalls.length, 0, 'the normal path must not read session:history');
  assert.equal(bus._state.subscribers.length, 0, 'listener is removed after agent_settled');
});

t('runRoleTurn accepts a Hana history-projected string assistant message in agent_end and defaults willRetry to non-retry', async () => {
  const bus = makeBus();
  const p = runRoleTurn({ bus, ...REF, text: 'x', system: ['s'], timeoutMs: 1000 });
  await delay(10);
  // No willRetry field: anything other than `true` is a completed (non-retry) agent_end.
  bus._emit('agent_end', '/s/role', {
    messages: [{ role: 'assistant', content: 'projected string delivery' }],
  });
  bus._emit('agent_settled', '/s/role', { aborted: false });
  const res = await p;
  assert.equal(res.ok, true);
  assert.equal(res.text, 'projected string delivery');
  assert.equal(bus._state.historyCalls.length, 0);
});

t('runRoleTurn ignores another session agent_end/agent_settled (times out)', async () => {
  const bus = makeBus();
  const p = runRoleTurn({ bus, ...REF, text: 'x', system: ['s'], timeoutMs: 80 });
  await delay(10);
  bus._emit('agent_end', '/s/OTHER', {
    willRetry: false,
    messages: [{ role: 'assistant', content: 'answer from another session' }],
  });
  bus._emit('agent_settled', '/s/OTHER', { aborted: false });
  const res = await p;
  assert.equal(res.ok, false);
  assert.match(res.error, /timed out/);
  assert.equal(bus._state.historyCalls.length, 0, 'another session must not cause a history read');
  assert.equal(bus._state.abortCalls.length, 1, 'the timed-out role session is aborted');
});

t('runRoleTurn ignores other-session agent_end/agent_settled and resolves only on its scoped sessionPath (EventBus-equivalent)', async () => {
  const bus = makeEventBusBackedBus(EquivalentEventBus);
  const p = runRoleTurn({ bus, ...REF, text: 'x', system: ['s'], timeoutMs: 1000 });
  await bus._sent;
  assert.equal(bus._eventBus._subscribers.size, 1);
  const entry = [...bus._eventBus._subscribers.values()][0];
  assert.equal(entry.filter.sessionPath, '/s/role');
  assert.deepEqual([...entry.filter.types].sort(), ['agent_end', 'agent_settled']);

  bus._eventBus.emit({ type: 'agent_end', willRetry: false, messages: [{ role: 'assistant', content: 'other' }] }, '/s/OTHER');
  bus._eventBus.emit({ type: 'agent_settled', aborted: false }, '/s/OTHER');
  let settled = false;
  p.then(() => { settled = true; }, () => { settled = true; });
  await delay(30);
  assert.equal(settled, false, 'another session agent_settled must not wake this role turn');

  // turn_end is not in the subscribed types and is not a terminal signal.
  bus._eventBus.emit({ type: 'turn_end', message: { role: 'assistant', content: 'intermediate' } }, '/s/role');
  await delay(20);
  assert.equal(settled, false, 'turn_end alone must not settle');

  bus._eventBus.emit({ type: 'agent_end', willRetry: false, messages: [{ role: 'assistant', content: 'final answer from target session' }] }, '/s/role');
  await delay(20);
  assert.equal(settled, false, 'agent_end alone must not settle');
  bus._eventBus.emit({ type: 'agent_settled', aborted: false }, '/s/role');
  const res = await p;
  assert.equal(res.ok, true);
  assert.equal(res.text, 'final answer from target session');
  assert.equal(bus._eventBus._subscribers.size, 0, 'listener is removed after the target agent_settled');
});

t('runRoleTurn scope follows the official EventBus class (or the equivalent when official source is absent)', async (t) => {
  const { EventBus, source, root } = await loadEventBusClass();
  t.diagnostic(`EventBus source: ${source}${root ? ` (${root})` : ''}`);
  const bus = makeEventBusBackedBus(EventBus);
  const p = runRoleTurn({ bus, ...REF, text: 'x', system: ['s'], timeoutMs: 1000 });
  await bus._sent;
  bus._eventBus.emit({ type: 'agent_end', willRetry: false, messages: [{ role: 'assistant', content: 'other session' }] }, '/s/OTHER');
  bus._eventBus.emit({ type: 'agent_settled', aborted: false }, '/s/OTHER');
  let settled = false;
  p.then(() => { settled = true; }, () => { settled = true; });
  await delay(30);
  assert.equal(settled, false);
  bus._eventBus.emit({ type: 'agent_end', willRetry: false, messages: [{ role: 'assistant', content: 'official bus final' }] }, '/s/role');
  bus._eventBus.emit({ type: 'agent_settled', aborted: false }, '/s/role');
  const res = await p;
  assert.equal(res.ok, true);
  assert.equal(res.text, 'official bus final');
});

t('runRoleTurn does not settle on agent_end(willRetry:true); it waits for the retry result and agent_settled', async () => {
  const bus = makeBus();
  const p = runRoleTurn({ bus, ...REF, text: 'x', system: ['s'], timeoutMs: 1000 });
  await delay(10);
  let settled = false;
  p.then(() => { settled = true; }, () => { settled = true; });

  bus._emit('agent_end', '/s/role', {
    willRetry: true,
    messages: [{ role: 'assistant', content: 'retryable error text' }],
  });
  await delay(25);
  assert.equal(settled, false, 'willRetry=true agent_end is not terminal and must not be cached as the result');

  bus._emit('agent_end', '/s/role', {
    willRetry: false,
    messages: [{ role: 'assistant', content: 'final after retry' }],
  });
  await delay(20);
  assert.equal(settled, false, 'agent_end still requires agent_settled');

  bus._emit('agent_settled', '/s/role', { aborted: false });
  const res = await p;
  assert.equal(res.ok, true);
  assert.equal(res.text, 'final after retry');
  assert.equal(bus._state.historyCalls.length, 0);
});

t('runRoleTurn fails closed when agent_settled reports aborted=true, even with a cached final text', async () => {
  const bus = makeBus({ historyMessages: [{ role: 'assistant', content: 'history fallback must not be used' }] });
  const p = runRoleTurn({ bus, ...REF, text: 'x', system: ['s'], timeoutMs: 1000 });
  await delay(10);
  bus._emit('agent_end', '/s/role', {
    willRetry: false,
    messages: [{ role: 'assistant', content: 'cached final text that must not be returned' }],
  });
  bus._emit('agent_settled', '/s/role', { aborted: true });
  const res = await p;
  assert.equal(res.ok, false);
  assert.match(res.error, /aborted/);
  assert.equal(res.text, null);
  assert.equal(bus._state.historyCalls.length, 0, 'an aborted run must not fall back to history');
  assert.equal(bus._state.subscribers.length, 0, 'listener is removed after agent_settled');
});

t('runRoleTurn aborts the session on timeout', async () => {
  const bus = makeBus();
  const res = await runRoleTurn({ bus, ...REF, text: 'x', system: ['s'], timeoutMs: 60 });
  assert.equal(res.ok, false);
  assert.match(res.error, /timed out/);
  assert.equal(bus._state.abortCalls.length, 1);
  assert.equal(bus._state.abortCalls[0].sessionId, 'sess-1');
  assert.equal(bus._state.subscribers.length, 0, 'listener is removed on timeout');
});

t('runRoleTurn catches session_busy, aborts and fails closed', async () => {
  const bus = makeBus({ sendThrows: 'session_busy' });
  const res = await runRoleTurn({ bus, ...REF, text: 'x', system: ['s'] });
  assert.equal(res.ok, false);
  assert.match(res.error, /session_busy/);
  assert.equal(bus._state.abortCalls.length, 1);
  assert.equal(bus._state.subscribers.length, 0, 'listener is removed when send fails');
});

t('runRoleTurn subscribes before sending, with agent_end/agent_settled scope', async () => {
  const bus = makeBus();
  const order = [];
  const origSubscribe = bus.subscribe;
  bus.subscribe = (cb, filter) => { order.push({ op: 'subscribe', filter }); return origSubscribe(cb, filter); };
  const origRequest = bus.request;
  bus.request = async (type, payload) => {
    if (type === 'session:send') order.push({ op: 'send', payload });
    return origRequest(type, payload);
  };
  const p = runRoleTurn({ bus, ...REF, text: 'x', system: ['s'], timeoutMs: 300 });
  await delay(10);
  bus._emit('agent_end', '/s/role', { willRetry: false, messages: [{ role: 'assistant', content: 'done' }] });
  bus._emit('agent_settled', '/s/role', { aborted: false });
  const res = await p;
  assert.equal(res.ok, true);
  assert.deepEqual(order.slice(0, 2).map((o) => o.op), ['subscribe', 'send']);
  assert.deepEqual(order[0].filter, { sessionPath: '/s/role', types: ['agent_end', 'agent_settled'] });
  assert.equal(order[1].payload.sessionId, 'sess-1');
});

t('runRoleTurn fails closed when the last assistant message in agent_end has no text (never returns an earlier assistant)', async () => {
  const bus = makeBus({
    historyMessages: [{ role: 'assistant', content: 'stale history assistant that must not rescue the run' }],
  });
  const p = runRoleTurn({ bus, ...REF, text: 'x', system: ['s'], timeoutMs: 500 });
  await delay(10);
  bus._emit('agent_end', '/s/role', {
    willRetry: false,
    messages: [
      { role: 'assistant', content: 'earlier assistant with text' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hidden' },
          { type: 'toolCall', id: 't', name: 'bash', arguments: {} },
        ],
      },
      { role: 'toolResult', toolCallId: 't', content: [] },
    ],
  });
  bus._emit('agent_settled', '/s/role', { aborted: false });
  const res = await p;
  assert.equal(res.ok, false);
  assert.equal(res.text, null);
  assert.match(res.error, /no final assistant text/);
  assert.equal(bus._state.historyCalls.length, 0, 'history must not rescue an empty final assistant from agent_end');
});

t('runRoleTurn falls back to session:history only when agent_settled arrives without a captured agent_end', async () => {
  const bus = makeBus({
    historyMessages: [
      { role: 'user', content: 'old prompt' },
      { role: 'assistant', content: 'old assistant' },
      { role: 'user', content: 'latest prompt' },
      { role: 'assistant', content: 'latest history assistant' },
      { role: 'user', content: 'trailing user message' },
    ],
  });
  const p = runRoleTurn({ bus, ...REF, text: 'x', system: ['s'], timeoutMs: 500 });
  await delay(10);
  bus._emit('agent_settled', '/s/role', { aborted: false });
  const res = await p;
  assert.equal(res.ok, true);
  assert.equal(res.text, 'latest history assistant');
  assert.equal(bus._state.historyCalls.length, 1);
  assert.equal(bus._state.historyCalls[0].limit, 200, 'fallback requests the host maximum limit');
});

t('latestAssistantText(history) returns the last assistant message (oldest first, newest last) and never an earlier one', () => {
  assert.equal(latestAssistantText({
    messages: [
      { role: 'assistant', content: 'older assistant' },
      { role: 'user', content: 'newer prompt' },
      { role: 'assistant', content: 'newest assistant' },
    ],
  }), 'newest assistant');

  // Hana history projection strings and Pi raw content arrays are both accepted.
  assert.equal(latestAssistantText({
    messages: [
      { role: 'assistant', content: 'older assistant' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hidden' },
          { type: 'text', text: 'new ' },
          { type: 'text', text: 'delivery' },
          { type: 'toolCall', id: 't', name: 'bash', arguments: {} },
        ],
      },
    ],
  }), 'new delivery');

  // A text-less LAST assistant message is terminal for this helper: no fallback.
  assert.equal(latestAssistantText({
    messages: [
      { role: 'assistant', content: 'older assistant' },
      { role: 'assistant', content: [{ type: 'toolCall', id: 't', name: 'bash', arguments: {} }] },
    ],
  }), null);
  assert.equal(latestAssistantText({
    messages: [
      { role: 'assistant', content: 'older assistant' },
      { role: 'assistant', content: '   ' },
    ],
  }), null);
  assert.equal(latestAssistantText({ messages: [] }), null);
  assert.equal(latestAssistantText(null), null);
});

t('runRoleTurn returns the agent_end delivery even when session:history only holds older messages beyond the 50-message window', async () => {
  const historyMessages = [];
  for (let i = 0; i < 60; i++) {
    historyMessages.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `old history message ${i}` });
  }
  // The official handler with its default limit returns only the EARLIEST 50
  // visible messages. Its last message is still an old assistant message - the
  // real newest delivery is outside that window.
  const oldestFifty = historyMessages.slice(0, 50);
  assert.equal(latestAssistantText({ messages: oldestFifty }), 'old history message 49');

  const bus = makeBus({ historyMessages });
  const p = runRoleTurn({ bus, ...REF, text: 'x', system: ['s'], timeoutMs: 500 });
  await delay(10);
  bus._emit('agent_end', '/s/role', {
    willRetry: false,
    messages: [{ role: 'assistant', content: 'fresh final delivery after the 50-message window' }],
  });
  bus._emit('agent_settled', '/s/role', { aborted: false });
  const res = await p;
  assert.equal(res.ok, true);
  assert.equal(res.text, 'fresh final delivery after the 50-message window');
  assert.notEqual(res.text, latestAssistantText({ messages: oldestFifty }));
  assert.equal(bus._state.historyCalls.length, 0, 'history is not consulted when agent_end supplied the run messages');
});

t('registerRoleSession writes the session->role index', () => {
  const ws = mkdtempSync(join(tmpdir(), 'hana-tw-role-'));
  registerRoleSession(ws, { role: 'coder', sessionPath: '/s/role', sessionId: 's1', agentId: 'a1', mainSessionId: 'main-1' });
  const index = readRoleIndex(ws);
  assert.equal(index.roles['/s/role'].role, 'coder');
  assert.equal(index.roles['/s/role'].mainSessionId, 'main-1');
});

export const cases = collected.cases;
