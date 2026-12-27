import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  TEAM_ROLE_SET, TeamWorkflowError, assertHandoffAllowed, buildFastTaskBrief,
  composeHandoffPromptDetailed, estimateTokens, extractGuardianReview, handoffContextHashes,
  recordGuardianReview, recordRoleCompletion, summarizeWorkflow,
} from '../lib/workflow-core.js';
import { buildMemorySliceText } from '../lib/team-memory.js';
import { pendingApprovalActions, openApprovalGrants } from '../lib/team-approval.js';
import {
  approvalStateFor, asRecord, handoffPromptWarnCharsOf, hitlOf, memorySliceTokensOf, optionalString,
  readStateOrThrow, roleSessionMaxTurnsOf, saveState, jsonResult, roleTimeoutOf,
} from '../lib/tool-helpers.js';
import { ensureRoleAgent, createRoleSession, registerRoleSession, runRoleTurn } from '../lib/role-runner.js';
import { ROLE_DEFS } from '../lib/roles.js';
import { writeHitl } from '../lib/store.js';

export const name = 'handoff';
export const description = 'Gate-checked handoff: runs the next role turn by driving a plugin_private role session through the public session bus, waits for its final text, then advances or returns the gate automatically (including Guardian verdict parsing). Reuses the same role session across rounds (roleSessionMaxTurns can rotate it; delta then promotes to full). The prompt deduplicates request/background already present in TASK.md, omits unchanged context only for reused-session delta handoffs, and compacts the Guardian review. The injected role system slice contains only static norms; dynamic state travels in the handoff prompt. Returns prompt/token/slice metrics plus roleSessionReset and omittedSections.';
export const parameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    role: { type: 'string', enum: ['architect', 'guardian', 'coder', 'ops'], description: 'Optional explicit role. It must equal the gate nextRole or the call is rejected.' },
    task_mode: { type: 'string', enum: ['full', 'delta'], description: 'full embeds the current TASK.md (default); delta embeds task_delta and omits unchanged request/background/review when the same role session is reused.' },
    task_delta: { type: 'string', description: 'The TASK.md increment/change summary for a delta handoff (or an extra note in full mode).' },
    background: { type: 'string', description: 'Additional background for this round.' },
  },
};

function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function approvedPromptContext(workspace, mainSessionId, role) {
  // Only this role's own one-shot grants are shown; unrelated roles must not
  // see (or be prompted to retry) another role's approved command.
  const grants = openApprovalGrants(workspace, mainSessionId, role);
  if (grants.length === 0) return '';
  return [
    '以下精确命令已由主 Agent 获得 allowed-once 授权；请按你的角色职责原样重试该命令一次，不得修改命令或扩大范围。授权用后即消费。',
    ...grants.map((g) => `- ${g.label}；工具 ${g.toolName}；命令：\n${g.command}`),
  ].join('\n');
}

export async function execute(input, toolCtx) {
  const raw = asRecord(input, 'team-workflow_handoff');
  let state = await readStateOrThrow(toolCtx);
  const workspace = state.workspace;

  // Gate check against the currently allowed role.
  if (state.status !== 'active') {
    assertHandoffAllowed(state, state.nextRole ?? 'architect');
  }
  const rawRole = raw.role;
  if (rawRole !== undefined && rawRole !== null && (typeof rawRole !== 'string' || !TEAM_ROLE_SET.has(rawRole))) {
    throw new TeamWorkflowError('team-workflow_handoff: role must be one of architect, guardian, coder, ops.', 'ROLE_NOT_ALLOWED');
  }
  const role = (rawRole ?? state.nextRole) ?? null;
  if (role === null) throw new TeamWorkflowError('team-workflow_handoff: the gate has no nextRole.', 'ROLE_NOT_ALLOWED');
  assertHandoffAllowed(state, role);

  if (state.pendingQuestion) {
    throw new TeamWorkflowError(
      `HITL_ASK_REQUIRED: a pending user question (${state.pendingQuestion.questionId}) must be answered before handoff. Ask the user, then call team-workflow_ask_user with question_id + answer.`,
      'HITL_ASK_REQUIRED',
    );
  }

  const hitl = await hitlOf(toolCtx);
  writeHitl(workspace, hitl);
  const pendingBefore = hitl === 'on' ? pendingApprovalActions(workspace, state.mainSessionId) : [];
  if (pendingBefore.length > 0) {
    throw new TeamWorkflowError(
      `HITL_APPROVAL_REQUIRED: pending approval ${pendingBefore[0].id} (${pendingBefore[0].label}). Call team-workflow_request_approval first; the blocked command has not executed.`,
      'HITL_APPROVAL_REQUIRED',
    );
  }

  const taskMode = raw.task_mode === undefined || raw.task_mode === null ? 'full' : raw.task_mode;
  if (taskMode !== 'full' && taskMode !== 'delta') {
    throw new TeamWorkflowError('team-workflow_handoff: task_mode must be full or delta.', 'INVALID_HANDOFF');
  }
  const taskDelta = optionalString(raw, 'task_delta', 'team-workflow_handoff');
  const extraBackground = optionalString(raw, 'background', 'team-workflow_handoff');
  const existingRoleSession = state.roleSessions?.[role] ?? null;
  const hasExistingRoleSession = existingRoleSession !== null
    && typeof existingRoleSession.sessionId === 'string' && existingRoleSession.sessionId !== '';
  if (taskMode === 'delta' && !hasExistingRoleSession) {
    throw new TeamWorkflowError('team-workflow_handoff: task_mode=delta is only allowed when reusing an existing role session. Use task_mode=full for the first handoff.', 'INVALID_HANDOFF');
  }

  const [memorySliceBudget, promptWarnChars, maxRoleSessionTurns] = await Promise.all([
    memorySliceTokensOf(toolCtx),
    handoffPromptWarnCharsOf(toolCtx),
    roleSessionMaxTurnsOf(toolCtx),
  ]);
  const priorTurns = hasExistingRoleSession && Number.isInteger(existingRoleSession.turns) && existingRoleSession.turns >= 0
    ? existingRoleSession.turns
    : 0;
  const roleSessionReset = hasExistingRoleSession && maxRoleSessionTurns > 0 && priorTurns >= maxRoleSessionTurns;
  const reuseSession = hasExistingRoleSession && !roleSessionReset;
  // A fresh session has no old TASK.md history, so a requested delta is
  // promoted to full; task_delta is still passed as this round's note.
  const effectiveTaskMode = taskMode === 'delta' && !reuseSession ? 'full' : taskMode;

  // Resolve TASK.md (or fast brief).
  const taskFile = join(workspace, 'TASK.md');
  let taskMd = null;
  if (state.mode === 'fast') {
    taskMd = buildFastTaskBrief(state);
  } else if (existsSync(taskFile)) {
    const content = readFileSync(taskFile, 'utf8');
    taskMd = content.trim() === '' ? null : content;
  }
  if (role !== 'architect' && taskMd === null) {
    throw new TeamWorkflowError(`team-workflow_handoff: TASK.md is missing or empty at ${taskFile}; the Architect must create it first.`, 'MISSING_TASK_MD');
  }

  const previousContext = reuseSession
    ? ([...state.handoffs].reverse().find((record) => record.role === role
      && record.contextHashes !== null && typeof record.contextHashes === 'object')?.contextHashes ?? null)
    : null;
  const approvedContext = approvedPromptContext(workspace, state.mainSessionId, role);
  const composed = composeHandoffPromptDetailed(state, role, {
    taskMd,
    taskMode: effectiveTaskMode,
    ...(taskDelta === undefined ? {} : { taskDelta }),
    ...(extraBackground === undefined || extraBackground.trim() === '' ? {} : { extraBackground }),
    ...(approvedContext === '' ? {} : { approvedContext }),
    ...(previousContext === null ? {} : { previousContext }),
    reusedSession: reuseSession,
  });
  const prompt = composed.text;
  const omittedSections = composed.omittedSections;
  const contextHashes = handoffContextHashes(state);

  // Ensure role agent + role session (reuse across rounds unless max turns reached).
  let roleSession = roleSessionReset ? null : existingRoleSession;
  if (!roleSession || !roleSession.sessionId) {
    const bus = toolCtx.bus;
    if (typeof bus?.request !== 'function') {
      throw new TeamWorkflowError('team-workflow_handoff: plugin bus unavailable; role execution cannot proceed.', 'BUS_UNAVAILABLE');
    }
    const { agentId } = await ensureRoleAgent(bus, toolCtx.pluginId, role);
    const permissionMode = role === 'guardian' ? 'read_only' : 'operate';
    const created = await createRoleSession(bus, toolCtx.pluginId, { agentId, cwd: workspace, permissionMode });
    registerRoleSession(workspace, { role, sessionId: created.sessionId, sessionPath: created.sessionPath, agentId, mainSessionId: state.mainSessionId });
    roleSession = { agentId, sessionId: created.sessionId, sessionPath: created.sessionPath, sessionRef: created.sessionRef, turns: 1 };
  } else {
    roleSession = { ...roleSession, turns: priorTurns + 1 };
  }
  state = { ...state, roleSessions: { ...(state.roleSessions || {}), [role]: roleSession } };

  // Static role norms only; dynamic workflow state/review/TASK.md travel in the prompt.
  const memorySliceText = buildMemorySliceText(workspace, role, { tokenBudget: memorySliceBudget });
  const systemSlice = [
    ROLE_DEFS[role]?.systemPrompt ?? '',
    memorySliceText,
  ].filter((s) => s && s !== '');
  const systemSliceChars = memorySliceText.length;
  const estimatedSystemTokens = estimateTokens(systemSlice.join('\n'));
  const estimatedSystemSliceTokens = estimateTokens(memorySliceText);
  const promptChars = prompt.length;
  const estimatedPromptTokens = estimateTokens(prompt);
  const promptWarn = promptChars > promptWarnChars
    ? `handoff prompt 为 ${promptChars} 字符，超过告警阈值 ${promptWarnChars}（约 ${estimatedPromptTokens} tokens 估算）；请检查 TASK.md 体积、角色记忆切片预算，或改用 task_mode=delta。`
    : undefined;
  const metrics = {
    promptChars,
    estimatedPromptTokens,
    systemSliceChars,
    estimatedSystemTokens,
    estimatedSystemSliceTokens,
    omittedSections,
    memorySliceTokens: memorySliceBudget,
    ...(promptWarn === undefined ? {} : { promptWarn }),
  };

  const handoffRecord = {
    role,
    phase: state.phase,
    round: state.round,
    taskMode: effectiveTaskMode,
    promptHash: sha256Text(prompt).slice(0, 32),
    createdAt: new Date().toISOString(),
    contextHashes,
    omittedSections,
    promptChars,
    estimatedPromptTokens,
    roleSessionReset,
    sessionId: roleSession.sessionId,
  };
  state = { ...state, handoffs: [...state.handoffs, handoffRecord], updatedAt: handoffRecord.createdAt };

  // Blocking role turn.
  const bus = toolCtx.bus;
  const timeoutMs = await roleTimeoutOf(toolCtx);
  const turn = await runRoleTurn({
    bus,
    sessionId: roleSession.sessionId,
    sessionRef: roleSession.sessionRef ?? { sessionId: roleSession.sessionId, sessionPath: roleSession.sessionPath },
    text: prompt,
    system: systemSlice,
    timeoutMs,
  });

  const at = new Date().toISOString();
  let next;

  if (!turn.ok) {
    next = { ...state, lastError: `Role ${role} turn failed: ${turn.error ?? 'unknown error'}`, updatedAt: at };
    await saveState(next);
    return jsonResult({
      ok: false,
      error: turn.error ?? 'role turn failed',
      role,
      nextRole: next.nextRole,
      phase: next.phase,
      round: next.round,
      lastError: next.lastError,
      roleSessionReused: reuseSession,
      roleSessionReset,
      ...metrics,
    });
  }

  if (role === 'guardian') {
    try {
      const review = extractGuardianReview(turn.text);
      next = recordGuardianReview(state, review, at);
    } catch (error) {
      next = { ...state, lastError: `Guardian verdict capture failed: ${error.message}. Check Guardian's original answer and use team-workflow_record_review only if you can verify its structured verdict.`, updatedAt: at };
    }
  } else {
    next = recordRoleCompletion(state, role, 'completed', turn.text, at);
  }

  // If a blocked command left a pending approval, do not advance the gate.
  const pendingAfter = hitl === 'on' ? pendingApprovalActions(workspace, state.mainSessionId) : [];
  if (pendingAfter.length > 0) {
    next = { ...state, lastError: `HITL approval required (${pendingAfter[0].id}): ${pendingAfter[0].label}. The blocked command has not executed; call team-workflow_request_approval before continuing.`, updatedAt: at };
    await saveState(next);
    return jsonResult({
      ok: false,
      HITL_APPROVAL_REQUIRED: true,
      approvalId: pendingAfter[0].id,
      nextRole: next.nextRole,
      phase: next.phase,
      round: next.round,
      lastError: next.lastError,
      roleSessionReused: reuseSession,
      roleSessionReset,
      ...metrics,
    });
  }

  await saveState(next);
  return jsonResult({
    ok: true,
    workflowId: state.workflowId,
    role,
    mode: state.mode,
    phase: next.phase,
    round: next.round,
    roundLimit: next.maxRoundsPerPhase,
    nextRole: next.nextRole,
    roleSessionReused: reuseSession,
    roleSessionReset,
    ...metrics,
    ...summarizeWorkflow(next),
    ...approvalStateFor(workspace, state.mainSessionId),
    nextStep: next.status === 'active' && next.nextRole !== null
      ? `Call team-workflow_handoff again (nextRole=${next.nextRole}).`
      : 'Workflow advanced; inspect team-workflow_status.',
  });
}
