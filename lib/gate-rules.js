/**
 * Lexical gate rules: dangerous / external-publish shell word tables, protected
 * VCS actions, and per-role tool boundaries. Pure functions — no I/O.
 */

/**
 * Actual Hana shell tool names. `exec_command` takes `cmd`; `write_stdin` writes
 * `chars` into the terminal stdin. `bash` / `powershell` / `terminal` are legacy
 * DSH reference names kept only for compatibility (some hosts may still expose
 * them); the gate classifies them identically.
 */
export const SHELL_TOOL_NAMES = ['exec_command', 'write_stdin'];
export const SHELL_TOOL_ALIASES = ['bash', 'powershell', 'terminal'];
export const SHELL_TOOL_SET = new Set([...SHELL_TOOL_NAMES, ...SHELL_TOOL_ALIASES]);

/** Delegation / orchestrator / leaf-forbidden tool names (exact). */
export const LEAF_DENY_TOOLS = new Set([
  'agent', 'subagent', 'workflow',
  'computer', 'computer_use', 'browser',
  'channel', 'dm', 'notify',
  'automation', 'cron', 'update_settings', 'install_skill',
]);

/** File-tool actions that are read-only for the Guardian read-only boundary. */
const FILE_READ_ACTIONS = new Set(['read', 'stat', 'list', 'search', 'grep', 'glob', 'ls']);
/** File-tool actions that mutate the workspace. */
const FILE_WRITE_ACTIONS = new Set([
  'copy', 'extract', 'write', 'edit', 'apply_patch', 'create', 'delete', 'remove',
  'rename', 'move', 'trash', 'mkdir', 'touch', 'replace', 'append', 'chmod', 'chown',
]);

const EXTERNAL_PUBLISH_RULES = [
  { pattern: /\bgit(?:\.exe)?\b(?:\s+(?:-C\s+\S+|-c\s+\S+|--git-dir=\S+|--work-tree=\S+|--no-pager))*\s+push\b/i, label: 'git push' },
  { pattern: /\bgit\b(?:\s+\S+)*\s+send-email\b/i, label: 'git send-email' },
  { pattern: /\bgh\s+release\s+(?:create|upload|delete)\b/i, label: 'GitHub release' },
  { pattern: /\bgh\s+pr\s+merge\b/i, label: 'GitHub PR merge' },
  { pattern: /\b(?:npm|pnpm|yarn|bun)\b[^\r\n;|&]*\bpublish\b/i, label: 'package publish' },
  { pattern: /\b(?:docker|podman)\s+push\b/i, label: 'container push' },
  { pattern: /\b(?:twine\s+upload|cargo\s+publish|dotnet\s+nuget\s+push|mvn\s+deploy|gradle\s+publish)\b/i, label: 'package publish' },
  { pattern: /\b(?:vercel|netlify|firebase|wrangler|fly|serverless|sam)\b[^\r\n;|&]*\b(?:deploy|publish)\b/i, label: 'deployment' },
  { pattern: /\b(?:terraform|tofu)\s+(?:apply|destroy)\b/i, label: 'infrastructure apply/destroy' },
  { pattern: /\bkubectl\s+(?:apply|create|delete|patch|replace|rollout)\b/i, label: 'Kubernetes mutation' },
  { pattern: /\bhelm\s+(?:install|upgrade)\b/i, label: 'Helm deployment' },
  { pattern: /\b(?:aws\s+cloudformation\s+(?:deploy|delete-stack)|aws\s+s3\s+(?:cp|sync|rm)|gcloud\s+(?:deploy|app\s+deploy|run\s+deploy))\b/i, label: 'cloud mutation' },
  { pattern: /\b(?:scp|sftp)\b/i, label: 'remote upload' },
  { pattern: /\brsync\b[^\r\n;|&]*\s+\S+@\S*:/i, label: 'remote rsync upload' },
  { pattern: /\bssh(?:\.exe)?\s+\S+/i, label: 'remote SSH command' },
  { pattern: /\bcurl\b[^\r\n;|&]*(?:\s-(?:X|d|F|T)\s*(?:POST|PUT|PATCH|DELETE)|--data|--upload-file)/i, label: 'HTTP mutation' },
  { pattern: /\b(?:Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b[^\r\n;|&]*(?:-Method\s+(?:Post|Put|Patch|Delete)|-InFile)\b/i, label: 'HTTP mutation' },
];

const DANGEROUS_RULES = [
  { pattern: /\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*|--recursive)\b/i, label: 'recursive delete' },
  { pattern: /\bRemove-Item\b[^\r\n;]*(?:-Recurse|-r)\b/i, label: 'PowerShell recursive delete' },
  { pattern: /\b(?:rd|rmdir)\b[^\r\n;]*\/s\b/i, label: 'Windows recursive delete' },
  { pattern: /\bdel\b[^\r\n;]*\/s\b/i, label: 'Windows recursive delete' },
  { pattern: /\bgit\b(?:\s+(?:-C\s+\S+|-c\s+\S+|--no-pager))*\s+reset\s+--hard\b/i, label: 'git reset --hard' },
  { pattern: /\bgit\b(?:\s+(?:-C\s+\S+|-c\s+\S+|--no-pager))*\s+clean\s+-[a-zA-Z]*f/i, label: 'git clean --force' },
  { pattern: /\bgit\b[^\r\n;|&]*\b(?:checkout\s+--\s|restore\s+(?:--worktree|\.)|branch\s+-D)\b/i, label: 'discarding git changes' },
  { pattern: /\b(?:shutdown|Restart-Computer|Stop-Computer|Format-Volume|Clear-Disk|Initialize-Disk|diskpart|mkfs(?:\.\w+)?)\b/i, label: 'system/disk destructive command' },
  { pattern: /\bdd\s+if=/i, label: 'raw disk write' },
  { pattern: /\b(?:Drop\s+(?:Table|Database)|Truncate\s+Table|Delete\s+From\b)/i, label: 'destructive SQL' },
  { pattern: /\b(?:Invoke-Expression|iex)\b/i, label: 'dynamic code execution' },
  { pattern: /\bchmod\s+-R\s+777\b/i, label: 'world-writable recursive permissions' },
];

function normalizeCommand(command) {
  return String(command ?? '').replace(/\r\n/g, '\n').trim().replace(/[ \t]+/g, ' ');
}

/** Conservative lexical classifier for external-publish / dangerous shell commands. */
export function classifyShellCommand(toolName, command) {
  if (!SHELL_TOOL_SET.has(toolName)) return undefined;
  const normalized = normalizeCommand(command);
  if (normalized === '') return undefined;
  for (const rule of EXTERNAL_PUBLISH_RULES) {
    if (rule.pattern.test(normalized)) return { action: 'external-publish', label: `${rule.label}（对外发布）` };
  }
  for (const rule of DANGEROUS_RULES) {
    if (rule.pattern.test(normalized)) return { action: 'dangerous-operation', label: `${rule.label}（危险操作）` };
  }
  return undefined;
}

/** Local VCS actions that AGENTS.md allows only after final Guardian pass. */
export function classifyProtectedVcsAction(toolName, command) {
  if (!SHELL_TOOL_SET.has(toolName)) return undefined;
  const match = new RegExp(
    String.raw`\bgit(?:\.exe)?\b(?:\s+(?:-C\s+\S+|-c\s+\S+|--git-dir=\S+|--work-tree=\S+|--no-pager))*\s+(commit|tag)\b`,
    'i',
  ).exec(normalizeCommand(command));
  if (match === null) return undefined;
  return match[1].toLowerCase() === 'commit' ? 'commit' : 'tag';
}

const ROLE_BOUNDARIES = {
  architect: { denyShell: true },
  guardian: { denyShell: true, denyWrites: true },
  coder: { denyDelegate: true },
  ops: { denyDelegate: true },
};

function isFileTool(name) {
  return name === 'file' || name === 'fs' || name === 'file_tool' || name === 'file_io';
}

/**
 * Guardian read-only: judge the Hana `file` tool by its `input.action`, not just
 * its name. Unknown actions fail closed (treated as a write).
 */
function isWriteTool(name, input) {
  if (isFileTool(name)) {
    const action = input?.action ?? input?.operation ?? null;
    if (typeof action === 'string' && FILE_READ_ACTIONS.has(action)) return false;
    if (typeof action === 'string' && FILE_WRITE_ACTIONS.has(action)) return true;
    return true; // no/unknown action → fail closed
  }
  return /(write|edit|apply_patch|create|delete|remove|mv|move|copy|rm|mkdir|touch|replace|rename|trash|extract|append)/i.test(name)
    && !/read|list|search|grep|glob|stat|ls/i.test(name);
}

function isLeafDeniedTool(name) {
  if (LEAF_DENY_TOOLS.has(name)) return true;
  return name.startsWith('team-workflow_') || name.startsWith('team_');
}

/**
 * Per-role tool boundaries. guardian is read-only (no shell, no writes);
 * architect must not shell out; coder/ops must not delegate, run background
 * automation, or call the orchestrator workflow tools.
 */
export function roleToolBoundaryViolation(role, toolName, input) {
  if (!role || role === 'orchestrator') return null;
  const boundary = ROLE_BOUNDARIES[role];
  if (!boundary) return null;
  const name = String(toolName ?? '');
  if (boundary.denyShell && SHELL_TOOL_SET.has(name)) {
    return `${role} 角色禁止执行 shell 工具 ${name}。`;
  }
  if (boundary.denyWrites && isWriteTool(name, input)) {
    return `Guardian 是只读角色，禁止写工具 ${name}。`;
  }
  if (boundary.denyDelegate && isLeafDeniedTool(name)) {
    return `${role} 角色禁止调用委派/编排工具 ${name}。`;
  }
  return null;
}

/**
 * Pure decision for the `tool_call` extension gate.
 *
 * The final Guardian pass discipline only applies when a workflow state is
 * known; with no state the gate passes these through (the caller already only
 * invokes this for owned sessions). Role boundaries and the hitl lexical gate
 * are state-independent.
 *
 * @returns {{ block: boolean, reason?: string, classification?: object }}
 */
export function decideToolGate({ state, role, toolName, command, hitl, toolInput }) {
  const name = String(toolName ?? '');

  // Role boundaries are state-independent (they come from the role index).
  const boundary = roleToolBoundaryViolation(role, name, toolInput);
  if (boundary) return { block: true, reason: boundary };

  // No workflow state → the final-pass and approval gates cannot be evaluated;
  // pass everything through (the extension already skips non-owned sessions).
  if (state == null) return { block: false };

  const isShell = SHELL_TOOL_SET.has(name);
  if (!isShell) return { block: false };

  const cmd = command === undefined ? '' : String(command ?? '');
  const protectedVcs = classifyProtectedVcsAction(name, cmd);
  const classification = classifyShellCommand(name, cmd);

  if (protectedVcs !== undefined && !hasFinalPass(state)) {
    return {
      block: true,
      reason: `TEAM_WORKFLOW_PASS_REQUIRED: 项目规则要求未通过 Guardian 终审 pass 不得 ${protectedVcs}；命令未执行。`,
    };
  }
  if (classification !== undefined && classification.action === 'external-publish' && !hasFinalPass(state)) {
    return {
      block: true,
      reason: `TEAM_WORKFLOW_PASS_REQUIRED: 未通过 Guardian 终审 pass 不得${classification.label}；命令未执行。`,
    };
  }

  if (classification === undefined) return { block: false };

  // The approval layer only hard-blocks when hitl === 'on'. 'off' skips it and
  // 'auto' delegates to Hana's own permission pipeline.
  if (hitl !== 'on') return { block: false };

  return {
    block: true,
    reason: `TEAM_HITL_APPROVAL_REQUIRED: ${classification.label} 被团队工作流硬 gate 拦截，尚未执行。`,
    classification,
  };
}

function hasFinalPass(state) {
  return state?.lastReview?.verdict === 'pass' && state?.lastReview?.phase === 'implementation';
}
