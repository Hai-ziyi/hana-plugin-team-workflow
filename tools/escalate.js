import { escalateWorkflow, summarizeWorkflow } from '../lib/workflow-core.js';
import {
  approvalStateFor, asRecord, requiredString, resolveWorkspace, sessionIdOf,
  readStateOrThrow, saveState, jsonResult,
} from '../lib/tool-helpers.js';

export const name = 'escalate';
export const description = 'Stop an active team workflow and record an escalation that must be reported to the user (for example Coder cannot fix the problem or a human decision is required). After escalation the gate rejects further handoffs.';
export const parameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    reason: { type: 'string', enum: ['cannot_fix', 'needs_user', 'other'] },
    message: { type: 'string', description: 'What is blocked, what was attempted, and what the user must decide.' },
  },
  required: ['reason', 'message'],
};

const ESCALATION_REASONS = ['cannot_fix', 'needs_user', 'other'];

export async function execute(input, toolCtx) {
  const raw = asRecord(input, 'team-workflow_escalate');
  const reason = raw.reason;
  if (typeof reason !== 'string' || !ESCALATION_REASONS.includes(reason)) {
    throw new Error(`team-workflow_escalate: reason must be one of ${ESCALATION_REASONS.join(', ')}.`);
  }
  const message = requiredString(raw, 'message', 'team-workflow_escalate');
  const state = await readStateOrThrow(toolCtx);
  const next = escalateWorkflow(state, reason, message, new Date().toISOString());
  await saveState(next);
  const approvals = approvalStateFor(next.workspace, next.mainSessionId);
  return jsonResult({ ok: true, ...summarizeWorkflow(next), ...approvals });
}
