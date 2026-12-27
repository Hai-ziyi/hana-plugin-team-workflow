import { normalizeGuardianReview, recordGuardianReview, summarizeWorkflow } from '../lib/workflow-core.js';
import { approvalStateFor, asRecord, readStateOrThrow, saveState, jsonResult } from '../lib/tool-helpers.js';

export const name = 'record_review';
export const description = 'Fallback for recording Guardian\'s structured verdict manually. Use only when team-workflow_status.lastError says the automatic verdict capture failed; normally the handoff tool records it automatically. Accepts { verdict, issues, summary } and advances/returns the gate with the same round limit.';
export const parameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    verdict: { type: 'string', enum: ['pass', 'fail'] },
    summary: { type: 'string' },
    issues: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          section: { type: 'string' },
          severity: { type: 'string', enum: ['blocker', 'major', 'minor'] },
          comment: { type: 'string' },
        },
        required: ['section', 'severity', 'comment'],
      },
    },
  },
  required: ['verdict', 'summary'],
};

export async function execute(input, toolCtx) {
  const raw = asRecord(input, 'team-workflow_record_review');
  const state = await readStateOrThrow(toolCtx);
  const review = normalizeGuardianReview({
    verdict: raw.verdict,
    summary: raw.summary,
    issues: raw.issues ?? [],
  });
  const next = recordGuardianReview(state, review, new Date().toISOString());
  await saveState(next);
  return jsonResult({ recorded: 'manual_fallback', ...summarizeWorkflow(next), ...approvalStateFor(next.workspace, next.mainSessionId) });
}
