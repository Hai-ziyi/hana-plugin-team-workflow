/**
 * Durable store for team-workflow gate state, role index and history.
 *
 * Files live at `.hana/team-workflow/` under the workspace root. This is
 * deliberately raw fs (a documented deviation from ResourceIO — see README):
 * the state must be shared across sessions, visible in the repository, and
 * updated atomically under a cross-process file lock, which ResourceIO's async,
 * lock-free API cannot express.
 */

import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { isWorkflowState } from './workflow-core.js';

export const TEAM_WORKFLOW_DIRNAME = '.hana';
export const TEAM_WORKFLOW_SUBDIR = 'team-workflow';
export const ROLE_INDEX_FILENAME = 'roles.json';

const sleeper = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(sleeper, 0, 0, ms);
}

/**
 * Small synchronous cross-process file lock. `.lock` is created atomically with
 * O_EXCL; waiters poll with Atomics.wait; a lock older than `staleMs` is
 * reclaimed so a crashed writer cannot block the workspace forever.
 */
export function withFileLockSync(targetPath, fn, options = {}) {
  const lockPath = `${targetPath}.lock`;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const staleMs = options.staleMs ?? 30_000;
  const retryMs = options.retryMs ?? 15;
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let fd;
  for (;;) {
    try {
      fd = openSync(lockPath, 'wx');
      try { writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`); } catch { /* diagnostic only */ }
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const stat = statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          unlinkSync(lockPath);
          continue;
        }
      } catch (statError) {
        if (statError.code === 'ENOENT') continue;
        throw statError;
      }
      if (Date.now() >= deadline) throw new Error(`team workflow: timed out waiting for file lock ${lockPath}`);
      sleepSync(retryMs);
    }
  }
  try {
    return fn();
  } finally {
    try { if (fd !== undefined) closeSync(fd); } catch { /* best-effort */ }
    try { unlinkSync(lockPath); } catch { /* stale reclaimer may have removed it */ }
  }
}

/** Directory holding team-workflow metadata for a workspace. */
export function teamWorkflowDir(workspace) {
  return join(workspace, TEAM_WORKFLOW_DIRNAME, TEAM_WORKFLOW_SUBDIR);
}

function safeFileName(sessionId) {
  const safe = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_');
  if (safe === '') throw new Error('team-workflow: session id cannot be mapped to a state file');
  return `${safe}.json`;
}

/** Absolute state path for one orchestrating session in one workspace. */
export function workflowStatePath(workspace, mainSessionId) {
  return join(teamWorkflowDir(workspace), safeFileName(mainSessionId));
}

/** Read the state file if present. A corrupt or foreign-version file fails loudly. */
export function loadWorkflowState(workspace, mainSessionId) {
  const path = workflowStatePath(workspace, mainSessionId);
  if (!existsSync(path)) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`team-workflow: cannot parse gate state at ${path}: ${error.message}`);
  }
  if (!isWorkflowState(parsed)) {
    throw new Error(`team-workflow: gate state at ${path} is not a version 1 workflow state`);
  }
  return parsed;
}

/** List every active workflow state file in a workspace. */
export function listWorkflowStates(workspace) {
  const dir = teamWorkflowDir(workspace);
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    if (name === ROLE_INDEX_FILENAME || name === 'memory.json' || name === 'approvals.json') continue;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      if (isWorkflowState(parsed)) out.push(parsed);
    } catch { /* skip unreadable/unrelated json */ }
  }
  return out;
}

/** Persist atomically through a sibling temporary file and rename. */
export function saveWorkflowState(state) {
  const dir = teamWorkflowDir(state.workspace);
  mkdirSync(dir, { recursive: true });
  const path = workflowStatePath(state.workspace, state.mainSessionId);
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(temp, path);
  return path;
}

const emptyRoleIndex = () => ({ main: {}, roles: {} });

/** Read the session-path → role index (sync; used by extensions and role-runner). */
export function readRoleIndex(workspace) {
  const path = join(teamWorkflowDir(workspace), ROLE_INDEX_FILENAME);
  if (!existsSync(path)) return emptyRoleIndex();
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof parsed === 'object' && parsed !== null && typeof parsed.main === 'object' && typeof parsed.roles === 'object') {
      return parsed;
    }
    return emptyRoleIndex();
  } catch {
    return emptyRoleIndex();
  }
}

/** Atomically write the session-path → role index. */
export function writeRoleIndex(workspace, index) {
  const dir = teamWorkflowDir(workspace);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, ROLE_INDEX_FILENAME);
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(index, null, 2)}\n`, 'utf8');
  renameSync(temp, path);
  return path;
}

/**
 * Append an immutable history record with O_EXCL (`wx`), never overwriting an
 * existing file. Returns true when the file was created, false when it already
 * existed (idempotent per round).
 */
export function appendHistoryFile(workspace, workflowId, relativePath, content) {
  const historyDir = join(teamWorkflowDir(workspace), 'history', workflowId);
  mkdirSync(historyDir, { recursive: true });
  const path = join(historyDir, relativePath);
  try {
    writeFileSync(path, content, { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
}

/** A generic helper for atomic JSON writes inside `.hana/team-workflow/`. */
export function atomicWriteJson(workspace, filename, value) {
  const dir = teamWorkflowDir(workspace);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, filename);
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(temp, path);
  return path;
}

export function readJsonOr(workspace, filename, fallback) {
  const path = join(teamWorkflowDir(workspace), filename);
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

const HITL_FILENAME = 'hitl.json';

/** Persisted effective hitl mode, shared between tools and the extension gate. */
export function writeHitl(workspace, mode) {
  return atomicWriteJson(workspace, HITL_FILENAME, { mode });
}

/** Read the effective hitl mode; defaults to 'on' (fail-closed). */
export function readHitl(workspace) {
  const value = readJsonOr(workspace, HITL_FILENAME, null);
  const mode = value?.mode;
  return mode === 'off' || mode === 'auto' ? mode : 'on';
}
