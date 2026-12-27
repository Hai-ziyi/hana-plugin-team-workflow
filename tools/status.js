import { summarizeWorkflow } from '../lib/workflow-core.js';
import {
  approvalStateFor, resolveWorkspace, sessionIdOf, jsonResult,
} from '../lib/tool-helpers.js';
import { loadWorkflowState, workflowStatePath } from '../lib/store.js';

export const name = 'status';
export const description = 'Read the current team-workflow gate state, last Guardian verdict, role sessions, round counters and escalation. Use before resuming or when unsure which role is allowed next.';
export const parameters = { type: 'object', properties: {}, additionalProperties: false };

function nextStepFor(state) {
  if (state.status === 'active' && state.nextRole !== null) {
    return `Call team-workflow_handoff (role may be omitted; gate nextRole=${state.nextRole}) to run the next role turn.`;
  }
  if (state.status === 'completed') return 'Workflow completed. Report the completed result to the user; do not delegate further.';
  if (state.status === 'escalated') return `Workflow escalated (${state.escalation?.reason ?? 'unknown'}). Stop and report it to the user; do not delegate further.`;
  return 'Inspect team-workflow_status.';
}

export async function execute(_input, toolCtx) {
  const workspace = await resolveWorkspace(toolCtx);
  const sessionId = sessionIdOf(toolCtx);
  if (!sessionId) throw new Error('team-workflow_status requires an active session (sessionId).');
  const state = loadWorkflowState(workspace, sessionId);
  if (state === undefined) {
    return jsonResult({
      ok: true,
      active: false,
      hint: 'No team workflow exists for this Session. Call team-workflow_begin when starting a design, code-change or release task.',
    });
  }
  const approvals = approvalStateFor(workspace, sessionId);
  return jsonResult({
    ok: true,
    active: state.status === 'active',
    stateFile: workflowStatePath(workspace, sessionId),
    ...summarizeWorkflow(state),
    ...approvals,
    nextStep: approvals.pendingApprovals.length > 0
      ? `Approval required before continuing. Call team-workflow_request_approval with approval_id="${approvals.pendingApprovals[0].id}". The blocked action has not executed.`
      : nextStepFor(state),
  });
}
