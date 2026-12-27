import { TeamWorkflowError, escalateWorkflow, summarizeWorkflow } from '../lib/workflow-core.js';
import { pendingApprovalActions, setApprovalOutcome } from '../lib/team-approval.js';
import { recordUserDecision } from '../lib/team-memory.js';
import {
  approvalStateFor, asRecord, optionalString, readStateOrThrow, saveState, jsonResult,
} from '../lib/tool-helpers.js';

export const name = 'request_approval';
export const description = 'HITL approval node for a blocked external-publish or dangerous command. Declares sessionPermission external_side_effect + auto:review, so Hana\'s own permission pipeline gates this call; when the handler runs it records a one-shot grant for the exact blocked command. Only decision="rejected" may be self-reported; approval is never self-declared.';
export const parameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    approval_id: { type: 'string', description: 'Pending approval id from team-workflow_status.pendingApprovals; omit for the first pending action.' },
    decision: { type: 'string', enum: ['rejected'], description: 'Optional explicit rejection. Approval is granted by Hana\'s pipeline, not by this parameter.' },
  },
};

export const sessionPermission = { kind: 'external_side_effect', auto: 'review' };

export async function execute(input, toolCtx) {
  const raw = asRecord(input, 'team-workflow_request_approval');
  const state = await readStateOrThrow(toolCtx);
  if (state.status !== 'active' && state.status !== 'completed') {
    throw new TeamWorkflowError(`Team workflow is ${state.status}; approval requests are closed.`, 'GATE_CLOSED');
  }
  const decision = optionalString(raw, 'decision', 'team-workflow_request_approval');
  if (decision !== undefined && decision !== 'rejected') {
    throw new TeamWorkflowError('team-workflow_request_approval: only decision="rejected" may be self-reported; approval is granted by Hana\'s permission pipeline.', 'SELF_APPROVAL_FORBIDDEN');
  }
  const requestedId = optionalString(raw, 'approval_id', 'team-workflow_request_approval');
  const pending = pendingApprovalActions(state.workspace, state.mainSessionId);
  const action = requestedId === undefined ? pending[0] : pending.find((a) => a.id === requestedId);
  if (action === undefined) {
    throw new TeamWorkflowError(
      requestedId === undefined
        ? 'team-workflow_request_approval: no pending approval exists for this Session.'
        : `team-workflow_request_approval: no pending approval with id ${requestedId}.`,
      'NO_PENDING_APPROVAL',
    );
  }

  const now = new Date().toISOString();

  if (decision === 'rejected') {
    setApprovalOutcome(state.workspace, action.id, 'rejected', now);
    recordUserDecision(state.workspace, {
      workflowId: state.workflowId,
      kind: 'approval',
      question: `批准 ${action.label}（${action.toolName}）：${action.command}`,
      answer: 'rejected',
      approved: false,
      at: now,
    });
    if (state.status === 'active') {
      const next = escalateWorkflow(state, 'approval_rejected', `用户拒绝对 ${action.label} 的批准请求（${action.id}）；原命令未执行，团队工作流已停止。`, now);
      await saveState(next);
      return jsonResult({ approvalId: action.id, outcome: 'rejected', approved: false, command: action.command, ...summarizeWorkflow(next), ...approvalStateFor(next.workspace, next.mainSessionId) });
    }
    const next = { ...state, lastError: `User rejected ${action.label} (${action.id}); the command did not execute and the workflow remains completed.`, updatedAt: now };
    await saveState(next);
    return jsonResult({ approvalId: action.id, outcome: 'rejected', approved: false, command: action.command, ...summarizeWorkflow(next), ...approvalStateFor(next.workspace, next.mainSessionId) });
  }

  // Handler reached → Hana's permission pipeline granted this external side effect.
  setApprovalOutcome(state.workspace, action.id, 'allowed-once', now);
  recordUserDecision(state.workspace, {
    workflowId: state.workflowId,
    kind: 'approval',
    question: `批准 ${action.label}（${action.toolName}）：${action.command}`,
    answer: 'allowed-once',
    approved: true,
    at: now,
  });
  const next = { ...state, lastError: null, updatedAt: now };
  await saveState(next);
  return jsonResult({
    approvalId: action.id,
    outcome: 'allowed-once',
    approved: true,
    command: action.command,
    ...summarizeWorkflow(next),
    ...approvalStateFor(next.workspace, next.mainSessionId),
    nextStep: state.status === 'completed'
      ? 'Workflow remains completed. Retry the approved exact command once; the one-shot grant is consumed by the matching extension gate.'
      : 'Call team-workflow_handoff again. The approved exact command is appended to the handoff prompt; the same role retries it once.',
  });
}
