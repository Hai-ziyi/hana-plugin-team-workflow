/**
 * Role runner: drive a role's turn through the public EventBus session API.
 *
 * - ensureRoleAgent: find-or-create a plugin_private role agent (agent:list →
 *   agent:create). Persona is never passed as systemPrompt (the create input has
 *   no such field); it is seeded via initialFiles["agents"] (the official
 *   `agents → AGENTS.md` mapping) and injected per turn via context.system.
 * - createRoleSession: session:create (guardian=read_only, others=operate).
 * - runRoleTurn: subscribe BEFORE session:send to
 *   {sessionPath, types:['agent_end','agent_settled']} (the callback also
 *   re-checks the EventBus second argument sessionPath). A Pi run may emit
 *   several turn_end events (one per assistant turn) and several agent_end
 *   events (retry/compaction/queued continuation); only agent_settled is
 *   terminal. agent_end.messages is cached for the latest agent_end whose
 *   willRetry !== true, and is overwritten by later agent_end events; a
 *   willRetry===true agent_end invalidates the cache because the run retries.
 *   The final text is read from the LAST assistant message of the cached
 *   agent_end.messages (raw Pi content arrays: join text blocks, ignore
 *   thinking/toolCall; Hana history projection strings: use as-is). If that
 *   last assistant message has no text the result is {ok:false}; earlier
 *   assistant messages are never returned. agent_settled.aborted===true fails
 *   closed. Only when agent_settled arrives without any cached non-retry
 *   agent_end.messages does runRoleTurn read session:history as a fallback;
 *   it takes the last assistant message of the returned list (which the host
 *   builds oldest-first and caps at 200, so this is best-effort only).
 *   Timeout aborts the role session and fails closed; session_busy is caught,
 *   aborted and failed closed.
 *
 * Source basis (verified 2026-12-27):
 * - Official tag core/session-coordinator.ts L2242-2274 forwards every Pi
 *   session event to the EventBus via this._d.emitEvent(event, sessionPath).
 * - Installed Hana 1.6.74-beta server seed bundles Pi 1.7.0:
 *   @earendil-works/pi-agent-core/dist/agent-loop.js L145-212 emits turn_end
 *   per assistant turn and agent_end at loop end;
 *   @earendil-works/pi-coding-agent/dist/core/agent-session.js L816 adds
 *   willRetry to agent_end, L1521-1545 continues after agent_end for
 *   retry/compaction/queues, and L742-750 emits the terminal agent_settled
 *   {aborted} from finally.
 * - Installed Hana bundle/index.js tracks a run's end on agent_settled and
 *   comments: "Pi's settled event closes a run, not agent_end".
 * - Official tag hub/index.ts L562-595: session:history limit defaults to 50,
 *   caps at 200, and iterates messages oldest → newest, breaking after limit.
 * - Official tag locks pi-coding-agent 0.80.3, which has no agent_settled;
 *   that runtime exposes no terminal event this plugin can observe, so there
 *   is intentionally no fixed-delay fallback and the turn fails closed at
 *   timeout. Supported/verified target: installed Hana 1.6.74-beta (Pi 1.7.0).
 */

import { readRoleIndex, writeRoleIndex } from './store.js';
import { ROLE_DEFS } from './roles.js';

export const DEFAULT_ROLE_TIMEOUT_MS = 900_000;

const RUN_EVENT_TYPES = ['agent_end', 'agent_settled'];
// Official hub/index.ts L570-593 caps limit at 200 and still returns the
// OLDEST N visible messages. Asking for the cap only widens the window; it
// cannot turn the fallback into a guaranteed "latest message" read.
const HISTORY_FALLBACK_LIMIT = 200;

export function roleAgentName(role) {
  return ROLE_DEFS[role]?.name ?? `Team Workflow ${role}`;
}

export async function listPluginAgents(bus, pluginId) {
  const res = await bus.request('agent:list', { ownerPluginId: pluginId, includePluginPrivate: true });
  return res?.agents ?? [];
}

/** Find or create the plugin_private role agent. Returns its agentId. */
export async function ensureRoleAgent(bus, pluginId, role) {
  const name = roleAgentName(role);
  const agents = await listPluginAgents(bus, pluginId);
  const found = agents.find((a) => a.name === name);
  if (found) return { agentId: found.id, reused: true };
  const res = await bus.request('agent:create', {
    name,
    ownerPluginId: pluginId,
    visibility: 'plugin_private',
    // Official engine.createAgent maps `agents` → AGENTS.md.
    initialFiles: { agents: ROLE_DEFS[role]?.agendaMd ?? '' },
  });
  const agentId = res?.agent?.id ?? res?.id ?? res?.agentId;
  if (!agentId) throw new Error(`agent:create returned no agent id for role ${role}`);
  return { agentId, reused: false };
}

/** Create a plugin_private role session. */
export async function createRoleSession(bus, pluginId, { agentId, cwd, permissionMode }) {
  const res = await bus.request('session:create', {
    agentId,
    cwd,
    memoryEnabled: false,
    ownerPluginId: pluginId,
    visibility: 'plugin_private',
    permissionMode,
  });
  return {
    sessionId: res?.sessionId ?? null,
    sessionRef: res?.sessionRef ?? null,
    sessionPath: res?.sessionPath ?? res?.path ?? null,
  };
}

/** Record sessionPath → role in the role index (used by the extension gate). */
export function registerRoleSession(workspace, { role, sessionPath, sessionId, agentId, mainSessionId }) {
  if (!sessionPath) return;
  const index = readRoleIndex(workspace);
  index.roles[sessionPath] = { role, sessionId: sessionId ?? null, agentId: agentId ?? null, mainSessionId };
  writeRoleIndex(workspace, index);
}

/** Record main sessionPath → mainSessionId (used by the extension gate). */
export function registerMainSession(workspace, { sessionPath, mainSessionId }) {
  if (!sessionPath) return;
  const index = readRoleIndex(workspace);
  index.main[sessionPath] = mainSessionId;
  writeRoleIndex(workspace, index);
}

/**
 * Extract an assistant message's visible text.
 * - Pi raw assistant messages carry a content block array; concatenate text
 *   blocks exactly like the official hub text extraction (join with '') and
 *   ignore thinking / toolCall / image blocks.
 * - Hana's session:history projection already reduces assistant content to a
 *   string, which is returned as-is.
 */
function assistantMessageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let text = '';
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') text += block.text;
  }
  return text;
}

/**
 * Locate the LAST assistant message (messages are oldest → newest) and extract
 * its text. Deliberately does not skip a text-less trailing assistant message:
 * returning an earlier assistant message would be a wrong final delivery.
 */
function lastAssistantMessageInfo(messages) {
  if (!Array.isArray(messages)) return { found: false, text: '' };
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'assistant') {
      return { found: true, text: assistantMessageText(m.content) };
    }
  }
  return { found: false, text: '' };
}

/**
 * Last assistant text in a session:history payload (`messages` oldest → newest).
 * Only the last assistant message is considered; if it has no text this returns
 * null and never falls back to an earlier assistant message.
 */
export function latestAssistantText(history) {
  const { text } = lastAssistantMessageInfo(history?.messages ?? []);
  return text.trim() === '' ? null : text;
}

/**
 * Send a self-contained prompt to a role session and block until the whole run
 * reaches its terminal state (agent_settled), then return the last assistant
 * text of that run.
 *
 * - The agent_end/agent_settled subscription is registered BEFORE session:send
 *   and scoped to the role session path (plus event types) so another session's
 *   events cannot wake it; the callback also re-checks the sessionPath argument.
 * - agent_end(willRetry !== true) only caches this run's messages. A run is not
 *   finished until agent_settled; a retryable agent_end is not a result.
 * - The final text comes from the LAST assistant message in the cached
 *   agent_end.messages; a text-less last assistant message fails closed and
 *   never falls back to an earlier assistant message.
 * - session:history is read only when agent_settled arrives without any cached
 *   non-retry agent_end.messages. It is a best-effort fallback because the host
 *   returns the oldest N messages (default 50, max 200), not the newest N.
 * - On timeout the role session is aborted and the result fails closed.
 * - A `session_busy` from session:send is caught, the session aborted, and a
 *   clear `{ok:false,error}` returned instead of an unhandled throw.
 */
export async function runRoleTurn({ bus, sessionId, sessionRef, text, system, timeoutMs = DEFAULT_ROLE_TIMEOUT_MS }) {
  const target = {
    ...(sessionId ? { sessionId } : {}),
    ...(sessionRef && typeof sessionRef === 'object' ? { sessionRef } : {}),
  };
  const sessionPath = sessionRef?.sessionPath ?? null;

  // 1. Subscribe to the run's event types (scoped) BEFORE send.
  let unsub = null;
  let settledResolve = () => {};
  const settled = new Promise((resolve) => { settledResolve = resolve; });
  let runMessages = null; // messages from the latest non-retry agent_end of this run
  let runAborted = false;
  let finished = false;

  const cleanup = () => {
    if (!unsub) return;
    const fn = unsub;
    unsub = null;
    try { fn(); } catch { /* best-effort */ }
  };

  if (typeof bus?.subscribe !== 'function') {
    return {
      ok: false,
      error: 'role run not started: bus.subscribe is unavailable, so agent_end/agent_settled completion cannot be observed',
      text: null,
    };
  }
  try {
    const filter = sessionPath
      ? { sessionPath, types: [...RUN_EVENT_TYPES] }
      : { types: [...RUN_EVENT_TYPES] };
    unsub = bus.subscribe((event, scopedSessionPath) => {
      if (finished || !event) return;
      // The EventBus already scopes delivery; re-check so a bus that ignores
      // the filter still cannot wake this turn from another session.
      if (sessionPath && scopedSessionPath !== sessionPath) return;
      if (event.type === 'agent_end') {
        if (event.willRetry === true) {
          // Pi will retry / continue this run; nothing cached so far is final.
          runMessages = null;
          return;
        }
        runMessages = Array.isArray(event.messages) ? [...event.messages] : [];
        return;
      }
      if (event.type === 'agent_settled') {
        runAborted = event.aborted === true;
        finished = true;
        cleanup();
        settledResolve();
      }
    }, filter);
  } catch (error) {
    cleanup();
    return {
      ok: false,
      error: `role run not started: could not subscribe to agent_end/agent_settled: ${error?.message ?? String(error)}`,
      text: null,
    };
  }

  // 2. Send (fire-and-forget). Catch session_busy explicitly.
  try {
    await bus.request('session:send', {
      ...target,
      text,
      ...(system !== undefined ? { context: { system: Array.isArray(system) ? system : [system] } } : {}),
    });
  } catch (error) {
    const msg = String(error?.message ?? '');
    cleanup();
    if (msg.includes('session_busy')) {
      try { await bus.request('session:abort', target); } catch { /* best-effort */ }
      return { ok: false, error: 'role session is busy (session_busy); aborted and failed closed', text: null };
    }
    return { ok: false, error: `session:send failed: ${msg}`, text: null };
  }

  // 3. Wait for the run's terminal agent_settled (or timeout).
  let timedOut = false;
  if (!finished) {
    let timer = null;
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => { timedOut = true; resolve(); }, timeoutMs);
      if (timer.unref) timer.unref();
    });
    await Promise.race([settled, timeoutPromise]);
    if (timer) clearTimeout(timer);
  }
  cleanup();

  if (timedOut) {
    try { await bus.request('session:abort', target); } catch { /* best-effort */ }
    const detail = runMessages !== null
      ? 'agent_end was received but no agent_settled followed (Pi 0.80.3 has no agent_settled; that runtime is not supported)'
      : 'no agent_settled was received';
    return {
      ok: false,
      error: `role turn timed out after ${timeoutMs}ms: ${detail}; role session aborted and failed closed`,
      text: null,
    };
  }

  // 4. The run settled. An aborted run is never a successful delivery.
  if (runAborted) {
    return { ok: false, error: 'role run settled with aborted=true (agent_settled); failed closed', text: null };
  }

  // 5. Normal path: final text from the last assistant message of this run's
  //    cached agent_end.messages. Never read history and never return an
  //    earlier assistant message when that last message has no text.
  if (runMessages !== null) {
    const info = lastAssistantMessageInfo(runMessages);
    if (!info.found) {
      return {
        ok: false,
        error: 'role run settled (agent_settled) but its final agent_end.messages contained no assistant message; no final assistant text',
        text: null,
      };
    }
    if (info.text.trim() === '') {
      return {
        ok: false,
        error: 'role run settled (agent_settled) but the last assistant message in agent_end.messages has no final assistant text (earlier assistant messages are never returned)',
        text: null,
      };
    }
    return { ok: true, text: info.text };
  }

  // 6. Fallback: agent_settled arrived without any non-retry agent_end messages.
  //    Best-effort only: the host returns the OLDEST N visible messages.
  let hist;
  try {
    hist = await bus.request('session:history', { ...target, limit: HISTORY_FALLBACK_LIMIT });
  } catch (error) {
    return {
      ok: false,
      error: `role run settled (agent_settled) without captured agent_end messages; session:history fallback failed: ${error?.message ?? String(error)}`,
      text: null,
    };
  }
  const info = lastAssistantMessageInfo(hist?.messages ?? []);
  if (!info.found) {
    return {
      ok: false,
      error: 'role run settled (agent_settled) without captured agent_end messages; session:history fallback returned no assistant message; no final assistant text',
      text: null,
    };
  }
  if (info.text.trim() === '') {
    return {
      ok: false,
      error: 'role run settled (agent_settled) without captured agent_end messages; the last assistant message in session:history has no final assistant text (history is oldest-first and capped; earlier assistant messages are never returned)',
      text: null,
    };
  }
  return { ok: true, text: info.text };
}
