import { randomUUID } from 'node:crypto';

import { CHANGE_TYPES, createWorkflowState, summarizeWorkflow } from '../lib/workflow-core.js';
import { bootstrapTeamMemory } from '../lib/team-memory.js';
import {
  asRecord, requiredString, optionalString, optionalBoolean,
  resolveWorkspace, sessionIdOf, sessionPathOf, saveState, jsonResult,
} from '../lib/tool-helpers.js';
import { registerMainSession } from '../lib/role-runner.js';

export const name = 'begin';
export const description = 'Start (or restart) a team-workflow gate for the current user task. Classifies a confirmed, local-only small bug as fast path (Coder only) and all new, uncertain or external-impact work as slow path (Architect → Guardian → Coder → Guardian → Ops). State is persisted under the workspace .hana/team-workflow directory.';
export const parameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    title: { type: 'string', description: 'Short task title.' },
    request: { type: 'string', description: 'The complete user request, verbatim if possible.' },
    change_type: { type: 'string', enum: [...CHANGE_TYPES], description: 'Classification chosen by the orchestrator. Use uncertain when evidence is not enough.' },
    confirmed_small_bug: { type: 'boolean', description: 'True only when the root cause is confirmed and the fix is a small local bug fix.' },
    local_only: { type: 'boolean', description: 'True only when the change has no external impact and needs no release/external action.' },
    background: { type: 'string', description: 'Relevant context or constraints the roles need. Handoff prompts reuse this text.' },
  },
  required: ['title', 'request', 'change_type'],
};

export async function execute(input, toolCtx) {
  const raw = asRecord(input, 'team-workflow_begin');
  const title = requiredString(raw, 'title', 'team-workflow_begin');
  const request = requiredString(raw, 'request', 'team-workflow_begin');
  const changeType = raw.change_type;
  if (typeof changeType !== 'string' || !CHANGE_TYPES.includes(changeType)) {
    throw new Error(`team-workflow_begin: change_type must be one of ${CHANGE_TYPES.join(', ')}.`);
  }
  const confirmedSmallBug = optionalBoolean(raw, 'confirmed_small_bug', 'team-workflow_begin') ?? false;
  const localOnly = optionalBoolean(raw, 'local_only', 'team-workflow_begin') ?? false;
  const background = optionalString(raw, 'background', 'team-workflow_begin');

  const workspace = await resolveWorkspace(toolCtx);
  const sessionId = sessionIdOf(toolCtx);
  if (!sessionId) throw new Error('team-workflow_begin requires an active session (sessionId).');

  const now = new Date().toISOString();
  const state = createWorkflowState({
    workflowId: `tw-${randomUUID()}`,
    mainSessionId: sessionId,
    workspace,
    title,
    request,
    ...(background === undefined ? {} : { background }),
    changeType,
    confirmedSmallBug,
    localOnly,
    now,
  });

  bootstrapTeamMemory(workspace, state, now);
  const mainPath = sessionPathOf(toolCtx);
  if (mainPath) registerMainSession(workspace, { sessionPath: mainPath, mainSessionId: sessionId });
  const stateFile = await saveState(state);

  return jsonResult({
    ok: true,
    workflowId: state.workflowId,
    mode: state.mode,
    status: state.status,
    phase: state.phase,
    round: state.round,
    roundLimit: state.maxRoundsPerPhase,
    nextRole: state.nextRole,
    decision: state.triage.reason,
    stateFile,
    nextStep: `Call team-workflow_handoff (nextRole=${state.nextRole}) to delegate the first role turn.`,
  });
}
