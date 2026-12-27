/**
 * Pure team-workflow state machine (Hanan port of dsh-plugin-team-workflow).
 *
 * This module is deliberately deterministic and side-effect free: triage
 * decides the route, Guardian verdicts advance or return the loop, every phase
 * is capped at three rounds, and no function advances after completion or
 * escalation. I/O lives in tools/*.js and lib/store.js.
 */

import { createHash } from 'node:crypto';

export const TEAM_ROLE_IDS = ['architect', 'guardian', 'coder', 'ops'];
export const TEAM_ROLE_SET = new Set(TEAM_ROLE_IDS);

/** Tool names visible only to the orchestrating Agent, never to a team role. */
export const TEAM_TOOL_NAMES = [
  'team-workflow_begin',
  'team-workflow_status',
  'team-workflow_handoff',
  'team-workflow_record_review',
  'team-workflow_escalate',
  'team-workflow_read_memory',
  'team-workflow_add_memory',
  'team-workflow_ask_user',
  'team-workflow_request_approval',
];

export const MAX_ROUNDS_PER_PHASE = 3;

export const CHANGE_TYPES = ['small-bug', 'new-feature', 'uncertain', 'external-impact'];
export const CHANGE_TYPE_SET = new Set(CHANGE_TYPES);

export const REVIEW_VERDICTS = ['pass', 'fail'];
export const ISSUE_SEVERITIES = ['blocker', 'major', 'minor'];

export class TeamWorkflowError extends Error {
  constructor(message, code = 'TEAM_WORKFLOW_ERROR') {
    super(message);
    this.name = 'TeamWorkflowError';
    this.code = code;
  }
}

/**
 * Deterministic fast/slow triage. Only a confirmed, local, small bug is fast.
 */
export function decideTriage(input) {
  const changeType = input.changeType;
  if (!CHANGE_TYPE_SET.has(changeType)) {
    throw new TeamWorkflowError(`Unknown changeType "${String(changeType)}". Use one of: ${CHANGE_TYPES.join(', ')}.`, 'INVALID_CHANGE_TYPE');
  }
  const fast = changeType === 'small-bug' && input.confirmedSmallBug === true && input.localOnly === true;
  let reason;
  if (fast) {
    reason = '已确认的本地小 bug：走快路径，直接委派 Coder 修复；不启动 Architect/Guardian 完整流程。';
  } else if (changeType === 'small-bug') {
    reason = input.confirmedSmallBug
      ? '小 bug 但 localOnly 未确认为 true：可能影响外部，走慢路径。'
      : '小 bug 尚未确认是确定的问题：先走慢路径调查，不冒险走快路径。';
  } else if (changeType === 'new-feature') {
    reason = '新需求：走慢路径，需要 Architect 方案和 Guardian 两段审查。';
  } else if (changeType === 'external-impact') {
    reason = '影响外部或需要对外发布：走慢路径，保留完整审查和确认纪律。';
  } else {
    reason = '问题不确定：走慢路径先调研和出方案，不直接改代码。';
  }
  return {
    mode: fast ? 'fast' : 'slow',
    reason,
    changeType,
    confirmedSmallBug: !!input.confirmedSmallBug,
    localOnly: !!input.localOnly,
  };
}

/** Create a fresh, active workflow; triage alone chooses its first role. */
export function createWorkflowState(input) {
  const title = String(input.title ?? '').trim();
  const request = String(input.request ?? '').trim();
  const background = String(input.background ?? '').trim();
  if (title === '') throw new TeamWorkflowError('team-workflow_begin requires a non-empty title.', 'INVALID_TITLE');
  if (request === '') throw new TeamWorkflowError('team-workflow_begin requires a non-empty request.', 'INVALID_REQUEST');
  if (title.length > 300) throw new TeamWorkflowError('title must be at most 300 characters.', 'INVALID_TITLE');
  if (request.length > 40_000) throw new TeamWorkflowError('request must be at most 40,000 characters.', 'INVALID_REQUEST');
  if (background.length > 40_000) throw new TeamWorkflowError('background must be at most 40,000 characters.', 'INVALID_BACKGROUND');
  const workflowId = String(input.workflowId ?? '').trim();
  if (workflowId === '') throw new TeamWorkflowError('workflowId must be non-empty.', 'INVALID_WORKFLOW_ID');
  const triage = decideTriage(input);
  const slow = triage.mode === 'slow';
  return {
    version: 1,
    workflowId,
    mainSessionId: input.mainSessionId,
    workspace: input.workspace,
    title,
    request,
    background,
    mode: triage.mode,
    status: 'active',
    phase: slow ? 'plan' : 'fast-fix',
    round: 1,
    maxRoundsPerPhase: MAX_ROUNDS_PER_PHASE,
    nextRole: slow ? 'architect' : 'coder',
    triage,
    children: [],
    roleSessions: {},
    reviews: [],
    lastReview: null,
    handoffs: [],
    lastCompletion: null,
    lastError: null,
    escalation: null,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

/** Fast path has no Architect-created TASK.md; this brief is its explicit spec. */
export function buildFastTaskBrief(state) {
  return [
    '# TASK.md — 快路径任务简报',
    '',
    '## 1. 需求概述',
    `${state.title}：${state.request}`,
    '',
    '## 4. 任务拆分',
    '- P0 按已确认的本地根因做最小修复，并运行相关回归测试。',
    '',
    '## 5. 验收标准',
    '1. 完成用户请求中描述的本地小修复。',
    '2. 不扩大改动范围；不做 commit、tag、push 或对外发布。',
  ].join('\n');
}

/** Validate and normalize the exact structured shape Guardian is asked to return. */
export function normalizeGuardianReview(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TeamWorkflowError('Guardian review must be a JSON object.', 'INVALID_REVIEW');
  }
  const raw = value;
  const verdict = typeof raw.verdict === 'string' ? raw.verdict.trim().toLowerCase() : '';
  if (verdict !== 'pass' && verdict !== 'fail') {
    throw new TeamWorkflowError('Guardian review verdict must be "pass" or "fail".', 'INVALID_REVIEW');
  }
  if (typeof raw.summary !== 'string' || raw.summary.trim() === '') {
    throw new TeamWorkflowError('Guardian review must contain a non-empty summary.', 'INVALID_REVIEW');
  }
  const inputIssues = raw.issues === undefined ? [] : raw.issues;
  if (!Array.isArray(inputIssues)) throw new TeamWorkflowError('Guardian review issues must be an array.', 'INVALID_REVIEW');
  const issues = inputIssues.map((item, index) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new TeamWorkflowError(`Guardian review issue #${index + 1} must be an object.`, 'INVALID_REVIEW');
    }
    const severity = typeof item.severity === 'string' ? item.severity.trim().toLowerCase() : '';
    if (!ISSUE_SEVERITIES.includes(severity)) {
      throw new TeamWorkflowError(`Guardian review issue #${index + 1} severity must be blocker, major or minor.`, 'INVALID_REVIEW');
    }
    if (typeof item.section !== 'string' || item.section.trim() === '') {
      throw new TeamWorkflowError(`Guardian review issue #${index + 1} needs a non-empty section.`, 'INVALID_REVIEW');
    }
    if (typeof item.comment !== 'string' || item.comment.trim() === '') {
      throw new TeamWorkflowError(`Guardian review issue #${index + 1} needs a non-empty comment.`, 'INVALID_REVIEW');
    }
    return { section: item.section.trim(), severity, comment: item.comment.trim() };
  });
  if (verdict === 'fail' && issues.length === 0) {
    throw new TeamWorkflowError('Guardian verdict "fail" must include at least one issue.', 'INVALID_REVIEW');
  }
  return { verdict, issues, summary: raw.summary.trim() };
}

/** All brace-balanced JSON object slices of a text, in source order. */
function balancedJsonObjects(text) {
  const found = [];
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; continue; }
    if (char === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (char === '}' && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) {
        found.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return found;
}

/**
 * Extract Guardian's structured verdict even when the model wrapped it in a
 * Markdown fence or added a short preface. The latest well-formed object wins.
 */
export function extractGuardianReview(text) {
  const trimmed = String(text ?? '').trim();
  if (trimmed === '') throw new TeamWorkflowError('Guardian returned no text; no structured verdict is available.', 'UNPARSEABLE_REVIEW');
  const candidates = [];
  try { candidates.push(JSON.stringify(JSON.parse(trimmed))); } catch { /* prose or fenced */ }
  const fenced = [];
  for (const match of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    if (typeof match[1] === 'string') fenced.push(match[1].trim());
  }
  candidates.push(...fenced.reverse(), ...balancedJsonObjects(trimmed).reverse());
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        && 'verdict' in parsed && 'summary' in parsed) {
        return normalizeGuardianReview(parsed);
      }
    } catch { /* try next slice */ }
  }
  throw new TeamWorkflowError('Guardian final message did not contain a valid structured verdict object ({ verdict, issues, summary }).', 'UNPARSEABLE_REVIEW');
}

/** A team role finished a normal turn. Only the currently allowed role can advance the gate. */
export function recordRoleCompletion(state, role, stopReason, summary, at) {
  if (state.status !== 'active' || state.nextRole !== role) return cloneState(state);
  if (role === 'guardian') return cloneState(state);
  const next = cloneState(state);
  const completion = { role, stopReason, summary: String(summary ?? '').slice(0, 4_000), at };
  if (stopReason !== 'completed') {
    next.lastCompletion = completion;
    next.lastError = `${role} ended with stopReason=${stopReason}; the gate stays at ${role}.`;
    next.updatedAt = at;
    return next;
  }
  next.lastCompletion = completion;
  next.lastError = null;
  if (role === 'architect' && state.mode === 'slow' && state.phase === 'plan') {
    next.nextRole = 'guardian';
  } else if (role === 'coder') {
    if (state.mode === 'fast' && state.phase === 'fast-fix') {
      next.status = 'completed';
      next.phase = 'done';
      next.nextRole = null;
    } else if (state.mode === 'slow' && state.phase === 'implementation') {
      next.nextRole = 'guardian';
    }
  } else if (role === 'ops' && state.phase === 'release') {
    next.status = 'completed';
    next.phase = 'done';
    next.nextRole = null;
  }
  next.updatedAt = at;
  return next;
}

/**
 * Apply a Guardian verdict to the current review phase. A fail returns to the
 * upstream role and increments the round; at round 3 it escalates and closes
 * the gate instead of allowing a fourth review.
 */
export function recordGuardianReview(state, inputReview, at) {
  if (state.status !== 'active') {
    throw new TeamWorkflowError(`Team workflow is ${state.status}; no Guardian review is accepted.`, 'GATE_CLOSED');
  }
  if (state.nextRole !== 'guardian') {
    throw new TeamWorkflowError(`Gate expects ${state.nextRole ?? 'no role'}, not guardian.`, 'ROLE_NOT_ALLOWED');
  }
  if (state.phase !== 'plan' && state.phase !== 'implementation') {
    throw new TeamWorkflowError(`Guardian cannot review in phase ${state.phase}.`, 'GATE_CLOSED');
  }
  const review = normalizeGuardianReview(inputReview);
  const reviewPhase = state.phase;
  const reviewRound = state.round;
  const next = cloneState(state);
  const stored = { ...review, phase: reviewPhase, round: reviewRound, receivedAt: at };
  next.reviews = [...next.reviews, stored];
  next.lastReview = stored;
  next.lastError = null;
  next.lastCompletion = { role: 'guardian', stopReason: 'completed', summary: review.summary.slice(0, 4_000), at };

  if (review.verdict === 'pass') {
    if (reviewPhase === 'plan') {
      next.phase = 'implementation';
      next.round = 1;
      next.nextRole = 'coder';
    } else {
      next.phase = 'release';
      next.round = 1;
      next.nextRole = 'ops';
    }
  } else if (reviewRound >= next.maxRoundsPerPhase) {
    next.status = 'escalated';
    next.phase = 'escalated';
    next.nextRole = null;
    next.escalation = {
      reason: 'max_rounds',
      message: `Guardian 在 ${reviewPhase} 阶段第 ${reviewRound} 轮仍判 fail；已达到每阶段最多 ${next.maxRoundsPerPhase} 轮的上限，停止回环并上报用户。`,
      phase: reviewPhase,
      round: reviewRound,
      at,
    };
  } else {
    next.round = reviewRound + 1;
    next.nextRole = reviewPhase === 'plan' ? 'architect' : 'coder';
  }
  next.updatedAt = at;
  return next;
}

/** Close an active workflow with a human-readable escalation. */
export function escalateWorkflow(state, reason, message, at) {
  if (state.status !== 'active') {
    throw new TeamWorkflowError(`Team workflow is already ${state.status}; it cannot be escalated again.`, 'GATE_CLOSED');
  }
  const text = String(message ?? '').trim();
  if (text === '') throw new TeamWorkflowError('team-workflow_escalate requires a non-empty message.', 'INVALID_ESCALATION');
  const next = cloneState(state);
  next.escalation = { reason, message: text, phase: state.phase, round: state.round, at };
  next.status = 'escalated';
  next.phase = 'escalated';
  next.nextRole = null;
  next.lastError = text;
  next.updatedAt = at;
  return next;
}

/** Fail loudly if an attempted handoff is not the role the gate currently allows. */
export function assertHandoffAllowed(state, role) {
  if (state.status !== 'active') {
    throw new TeamWorkflowError(
      `Team workflow is ${state.status}; the gate is closed. ${state.escalation === null ? 'Report the completed result.' : `Report escalation (${state.escalation.reason}): ${state.escalation.message}`}`,
      'GATE_CLOSED',
    );
  }
  if (!TEAM_ROLE_SET.has(role)) throw new TeamWorkflowError(`Unknown team role "${String(role)}".`, 'ROLE_NOT_ALLOWED');
  if (state.nextRole === null || state.nextRole !== role) {
    throw new TeamWorkflowError(`Gate blocked ${role}: nextRole is ${state.nextRole ?? 'none'}. Use team-workflow_handoff without role to follow the gate.`, 'ROLE_NOT_ALLOWED');
  }
}

const ROLE_GUIDANCE = {
  architect: '产出或修订 TASK.md（根目录），必须包含五段：需求概述、技术选型、模块设计、任务拆分、验收标准。收到 fail 时只按 issues 修订并给出本轮修订摘要；不要改业务代码。',
  guardian: '只读审查当前 TASK.md 与工作区证据（可用 git_diff 看未提交改动）。最终回复只输出一个 JSON 对象：{"verdict":"pass"|"fail","issues":[{"section":"...","severity":"blocker|major|minor","comment":"..."}],"summary":"..."}。fail 至少列一条 issue；不要修改文件。',
  coder: '严格按已通过的 TASK.md 做最小完整改动，并运行相关测试。完成后列出变更文件、测试结果和剩余风险；不要 commit、tag 或 push，不要代替 Guardian 宣布通过。',
  ops: '生成可审计的发布清单；只执行任务已授权的本地可逆命令（构建、测试、打包、git tag、签名）。对外发布（git push、Release、上传、部署、npm publish）必须列出精确命令并等待用户确认，未确认前不得执行；不要输出令牌值。',
};

/**
 * Cheap CJK-aware token estimate (heuristic, not a tokenizer): CJK/full-width
 * characters count as about one token each and other (mostly ASCII) characters
 * as about four per token. Used for prompt/slice budgeting, never billing.
 */
export function estimateTokens(text) {
  let cjk = 0;
  let ascii = 0;
  for (const char of String(text ?? '')) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x2e80) cjk++;
    else ascii++;
  }
  return Math.ceil(cjk + ascii / 4);
}

/**
 * Content-only hashes for the handoff context that survives across rounds.
 * A role-session reuse can omit unchanged request/background/review text.
 */
export function handoffContextHashes(state) {
  const hash = (text) => createHash('sha256').update(String(text), 'utf8').digest('hex');
  return {
    request: hash(state.request ?? ''),
    background: hash(state.background ?? ''),
    review: hash(JSON.stringify(state.lastReview ?? null)),
  };
}

const HANDOFF_SAME_AS_PREVIOUS = '（与上一轮相同，见本会话历史）';
const REVIEW_SUMMARY_MAX_CHARS = 500;
const REVIEW_COMMENT_MAX_CHARS = 300;
const REVIEW_PROMPT_BUDGET_CHARS = 1800;
const REVIEW_SEVERITY_RANK = { blocker: 0, major: 1, minor: 2 };

function singleLine(text, maxChars = Number.POSITIVE_INFINITY) {
  const collapsed = String(text ?? '').replace(/\s+/g, ' ').trim();
  return collapsed.length <= maxChars ? collapsed : `${collapsed.slice(0, maxChars)}…`;
}

/**
 * Compact review for the handoff prompt. The full structured review stays in
 * memory.json / history; the prompt only keeps verdict, truncated summary and
 * priority-ordered issues within a char budget.
 */
function compactReviewLines(review, workflowId) {
  const lines = [
    `verdict: ${review.verdict}；阶段：${review.phase} 第 ${review.round} 轮`,
    `摘要：${singleLine(review.summary, REVIEW_SUMMARY_MAX_CHARS)}`,
  ];
  const issues = Array.isArray(review.issues) ? review.issues : [];
  if (issues.length === 0) {
    lines.push('问题：（无）');
    return lines;
  }
  const sorted = issues
    .map((issue, index) => ({ issue, index }))
    .sort((a, b) => (REVIEW_SEVERITY_RANK[a.issue.severity] ?? 9) - (REVIEW_SEVERITY_RANK[b.issue.severity] ?? 9) || a.index - b.index)
    .map(({ issue }) => issue);
  const issueLine = (issue) => `- [${issue.severity}] ${singleLine(issue.section)}：${singleLine(issue.comment, REVIEW_COMMENT_MAX_CHARS)}`;
  const remainingLine = (count) => `- …其余 ${count} 条见历史审查文件（.hana/team-workflow/history/${workflowId}/）`;
  let used = lines.reduce((sum, line) => sum + line.length + 1, 0);
  lines.push('问题：');
  used += '问题：'.length + 1;
  let included = 0;
  for (const issue of sorted) {
    const line = issueLine(issue);
    const remainingAfter = sorted.length - included - 1;
    const reserve = remainingAfter > 0 ? remainingLine(remainingAfter).length + 1 : 0;
    if (included > 0 && used + line.length + 1 + reserve > REVIEW_PROMPT_BUDGET_CHARS) break;
    lines.push(line);
    used += line.length + 1;
    included++;
  }
  if (included < sorted.length) lines.push(remainingLine(sorted.length - included));
  return lines;
}

/**
 * Build the explicit handoff text plus the list of omitted context sections.
 * Deduplication keeps the prompt from repeating the same request/background
 * three times; delta omission only applies when the same role session is
 * actually reused. Every field the isolated child needs is inline.
 */
export function composeHandoffPromptDetailed(state, role, options = {}) {
  assertHandoffAllowed(state, role);
  const taskMode = options.taskMode ?? 'full';
  if (taskMode === 'delta') {
    if (options.taskDelta === undefined || String(options.taskDelta).trim() === '') {
      throw new TeamWorkflowError('Delta handoff requires a non-empty task_delta.', 'INVALID_HANDOFF');
    }
    if (options.taskMd === null && role !== 'architect') {
      throw new TeamWorkflowError('Delta handoff cannot replace a missing TASK.md for this role; use full task mode.', 'INVALID_HANDOFF');
    }
  }
  if (taskMode === 'full' && options.taskMd === null && role !== 'architect') {
    throw new TeamWorkflowError('TASK.md is required for this role; the upstream Architect must create it first.', 'MISSING_TASK_MD');
  }
  const taskMdText = options.taskMd === undefined || options.taskMd === null ? null : String(options.taskMd);
  const requestText = String(state.request ?? '').trim();
  const backgroundText = String(state.background ?? '').trim();
  const extraText = options.extraBackground === undefined || options.extraBackground === null
    ? ''
    : String(options.extraBackground).trim();
  const approvedText = options.approvedContext === undefined || options.approvedContext === null
    ? ''
    : String(options.approvedContext).trim();
  const previousContext = options.previousContext !== null && typeof options.previousContext === 'object'
    ? options.previousContext
    : null;
  const deltaOmission = taskMode === 'delta' && options.reusedSession === true && previousContext !== null;
  const currentHashes = deltaOmission ? handoffContextHashes(state) : null;
  const normalize = (text) => text.replace(/\s+/g, ' ').trim();
  const backgroundNorm = normalize(backgroundText);
  const extraNorm = normalize(extraText);

  const omitRequestDelta = deltaOmission && previousContext.request === currentHashes.request;
  const omitBackgroundDelta = deltaOmission && previousContext.background === currentHashes.background;
  const omitReviewDelta = deltaOmission && previousContext.review === currentHashes.review;

  // Exact trimmed-substring checks only make sense when the full TASK.md is
  // actually in the prompt. Delta prompts carry only the increment.
  const fullTaskText = taskMode === 'full' && taskMdText !== null ? taskMdText : null;
  const omitRequestByTask = !omitRequestDelta && fullTaskText !== null
    && requestText !== '' && fullTaskText.includes(requestText);
  const taskContainsBackground = fullTaskText !== null && backgroundText !== '' && fullTaskText.includes(backgroundText);
  const omitBackgroundByTask = !omitBackgroundDelta && taskContainsBackground;

  const extraEqualsBackground = extraNorm !== '' && backgroundNorm !== '' && extraNorm === backgroundNorm;
  const extraContainsBackground = extraNorm !== '' && backgroundNorm !== ''
    && extraNorm.length > backgroundNorm.length && extraNorm.includes(backgroundNorm);
  const backgroundContainsExtra = extraNorm !== '' && backgroundNorm !== ''
    && backgroundNorm.length > extraNorm.length && backgroundNorm.includes(extraNorm);
  const omitExtra = extraEqualsBackground || backgroundContainsExtra;
  const omitBackgroundByExtra = extraContainsBackground && !omitBackgroundDelta && !omitBackgroundByTask;
  const omitBackground = omitBackgroundDelta || omitBackgroundByTask || omitBackgroundByExtra;

  const omitted = new Set();
  if (omitRequestDelta || omitRequestByTask) omitted.add('request');
  if (omitBackground) omitted.add('background');
  if (omitExtra) omitted.add('extraBackground');
  if (omitReviewDelta) omitted.add('review');

  const lines = [];
  lines.push('[TEAM WORKFLOW HANDOFF]');
  lines.push(`workflow_id: ${state.workflowId}`);
  lines.push(`role: ${role}`);
  lines.push(`mode: ${state.mode}`);
  lines.push(`phase: ${state.phase}`);
  lines.push(`round: ${state.round}/${state.maxRoundsPerPhase}`);
  lines.push(`task_mode: ${taskMode}`);
  lines.push('');
  lines.push('## 背景与原始任务');
  lines.push(`标题：${state.title}`);
  if (omitRequestDelta) lines.push(`用户原始请求：${HANDOFF_SAME_AS_PREVIOUS}`);
  else if (omitRequestByTask) lines.push('用户原始请求：（已包含在下方 TASK.md 中）');
  else lines.push(`用户原始请求：\n${state.request}`);
  if (backgroundText !== '') {
    if (omitBackgroundDelta) lines.push(`编排背景：${HANDOFF_SAME_AS_PREVIOUS}`);
    else if (omitBackgroundByTask) lines.push('编排背景：（已包含在下方 TASK.md 中）');
    else if (omitBackgroundByExtra) lines.push('编排背景：（内容已包含在本轮补充背景中）');
    else lines.push(`编排背景：\n${state.background}`);
  }
  if (extraText !== '') {
    if (omitExtra) lines.push('本轮补充背景：（与编排背景重复，已省略）');
    else lines.push(`本轮补充背景：\n${extraText}`);
  }
  lines.push('');
  if (taskMode === 'full') {
    lines.push('## TASK.md 全文');
    lines.push('--- BEGIN TASK.md ---');
    lines.push(taskMdText ?? '（TASK.md 尚不存在。本轮由 Architect 创建；写出后必须能在工作区根目录读取。）');
    lines.push('--- END TASK.md ---');
    if (options.taskDelta !== undefined && String(options.taskDelta).trim() !== '') {
      lines.push('');
      lines.push('## 本次补充的 TASK.md 增量/修订说明');
      lines.push(String(options.taskDelta).trim());
    }
  } else {
    lines.push('## TASK.md 本轮增量（续接复用：上一版全文已在本会话历史中）');
    lines.push('--- BEGIN TASK.md DELTA ---');
    lines.push(String(options.taskDelta).trim());
    lines.push('--- END TASK.md DELTA ---');
  }
  lines.push('');
  lines.push('## 上一步 Guardian 的结构化结论');
  if (state.lastReview === null) {
    lines.push('（尚无 Guardian 结论）');
  } else if (omitReviewDelta) {
    lines.push(HANDOFF_SAME_AS_PREVIOUS);
  } else {
    lines.push(...compactReviewLines(state.lastReview, state.workflowId));
  }
  if (approvedText !== '') {
    const approvedBody = approvedText.replace(/^##\s+已获用户一次性批准的动作\s*(?:\r?\n|$)/, '');
    lines.push('');
    lines.push('## 已获用户一次性批准的动作');
    lines.push(approvedBody);
  }
  lines.push('');
  lines.push('## 本轮职责');
  lines.push(ROLE_GUIDANCE[role]);
  if (state.mode === 'fast') {
    lines.push('本工作流是已确认的本地小 bug 快路径：只执行 Coder 修复，不要自行启动 Architect/Guardian。');
  } else if (role === 'guardian') {
    lines.push(`这是 ${state.phase} 阶段第 ${state.round}/${state.maxRoundsPerPhase} 轮审查；verdict=fail 会回到上游。第 ${state.maxRoundsPerPhase} 轮仍 fail 时 gate 将自动停止并上报用户。`);
  }
  lines.push('');
  lines.push('这是独立的子代理上下文；以上内容就是本轮全部交接依据，不要把未提供的背景当作已知。');
  return { text: lines.join('\n'), omittedSections: [...omitted] };
}

/** Backwards-compatible wrapper returning only the prompt text. */
export function composeHandoffPrompt(state, role, options = {}) {
  return composeHandoffPromptDetailed(state, role, options).text;
}

/** Short status object shared by gate tools and verification. */
export function summarizeWorkflow(state) {
  return {
    workflowId: state.workflowId,
    title: state.title,
    mode: state.mode,
    status: state.status,
    phase: state.phase,
    round: state.round,
    roundLimit: state.maxRoundsPerPhase,
    nextRole: state.nextRole,
    triage: state.triage,
    children: state.children.map((child) => ({ role: child.role, name: child.name, sessionId: child.sessionId })),
    roleSessions: Object.fromEntries(Object.entries(state.roleSessions).map(([role, s]) => [role, { agentId: s.agentId, sessionId: s.sessionId }])),
    lastReview: state.lastReview === null ? null : {
      verdict: state.lastReview.verdict,
      issues: state.lastReview.issues,
      summary: state.lastReview.summary,
      phase: state.lastReview.phase,
      round: state.lastReview.round,
    },
    escalation: state.escalation,
    lastError: state.lastError,
    reviewCount: state.reviews.length,
    handoffCount: state.handoffs.length,
    lastCompletion: state.lastCompletion,
    workspace: state.workspace,
  };
}

/** True once the implementation-phase Guardian has passed. */
export function hasFinalGuardianPass(state) {
  return state?.lastReview?.verdict === 'pass' && state?.lastReview?.phase === 'implementation';
}

function cloneState(state) {
  return {
    ...state,
    triage: { ...state.triage },
    children: state.children.map((c) => ({ ...c })),
    roleSessions: Object.fromEntries(Object.entries(state.roleSessions).map(([k, v]) => [k, { ...v }])),
    reviews: state.reviews.map((r) => ({ ...r, issues: (r.issues || []).map((i) => ({ ...i })) })),
    lastReview: state.lastReview === null ? null : { ...state.lastReview, issues: (state.lastReview.issues || []).map((i) => ({ ...i })) },
    handoffs: state.handoffs.map((h) => ({ ...h })),
    lastCompletion: state.lastCompletion === null ? null : { ...state.lastCompletion },
    escalation: state.escalation === null ? null : { ...state.escalation },
  };
}

export function isWorkflowState(value) {
  return typeof value === 'object' && value !== null
    && value.version === 1
    && typeof value.workflowId === 'string'
    && typeof value.mainSessionId === 'string'
    && Array.isArray(value.reviews)
    && Array.isArray(value.children);
}
