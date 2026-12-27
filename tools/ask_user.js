import { randomUUID } from 'node:crypto';

import { recordUserDecision } from '../lib/team-memory.js';
import {
  asRecord, optionalString, requiredString, readStateOrThrow, saveState, jsonResult,
} from '../lib/tool-helpers.js';

export const name = 'ask_user';
export const description = 'Two-stage human-in-the-loop ASK node for true ambiguity or a user-owned decision. Hana has no plugin-side userQuestions API, so this persists a pending question (stage 1) and the orchestrating Agent asks the user in normal conversation; stage 2 records the answer and clears it. The gate refuses handoff while a question is pending.';
export const parameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    question: { type: 'string', description: 'The question to ask the user.' },
    header: { type: 'string', description: 'Optional short header.' },
    options: { type: 'array', items: { type: 'string' }, description: 'Optional 2-6 option labels.' },
    question_id: { type: 'string', description: 'The pending question id (from a previous awaiting_user result).' },
    answer: { type: 'string', description: 'The user\'s answer. When supplied, records and clears the pending question.' },
  },
  required: ['question'],
};

export async function execute(input, toolCtx) {
  const raw = asRecord(input, 'team-workflow_ask_user');
  const state = await readStateOrThrow(toolCtx);
  const answer = optionalString(raw, 'answer', 'team-workflow_ask_user');

  if (answer !== undefined && answer !== '') {
    const pending = state.pendingQuestion;
    if (!pending) throw new Error('team-workflow_ask_user: no pending question to answer.');
    const questionId = optionalString(raw, 'question_id', 'team-workflow_ask_user');
    if (questionId !== undefined && questionId !== pending.questionId) {
      throw new Error(`team-workflow_ask_user: question_id mismatch (expected ${pending.questionId}).`);
    }
    const at = new Date().toISOString();
    recordUserDecision(state.workspace, {
      workflowId: state.workflowId,
      kind: 'ask',
      question: pending.question,
      answer,
      at,
    });
    const next = { ...state, pendingQuestion: undefined, updatedAt: at };
    await saveState(next);
    return jsonResult({ ok: true, question: pending.question, answer, decisionRecorded: true, trigger: 'user_decision' });
  }

  const question = requiredString(raw, 'question', 'team-workflow_ask_user');
  const header = optionalString(raw, 'header', 'team-workflow_ask_user');
  let options;
  if (raw.options !== undefined) {
    if (!Array.isArray(raw.options) || raw.options.length < 2 || raw.options.length > 6
      || raw.options.some((o) => typeof o !== 'string' || o.trim() === '')) {
      throw new Error('team-workflow_ask_user: options must contain 2-6 non-empty strings when supplied.');
    }
    options = raw.options.map((o) => o.trim());
  }
  const questionId = `q-${randomUUID()}`;
  const now = new Date().toISOString();
  const next = {
    ...state,
    pendingQuestion: { questionId, question, header: header ?? null, options: options ?? null, createdAt: now },
    updatedAt: now,
  };
  await saveState(next);
  return jsonResult({
    ok: true,
    awaiting_user: true,
    questionId,
    question,
    ...(header === undefined ? {} : { header }),
    ...(options === undefined ? {} : { options }),
    nextStep: 'Ask the user in normal conversation, then call team-workflow_ask_user with question_id + answer. Handoff is blocked until the question is answered.',
  });
}
