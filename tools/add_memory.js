import { CONSENSUS_CATEGORIES, addTeamMemory } from '../lib/team-memory.js';
import { asRecord, requiredString, resolveWorkspace, jsonResult } from '../lib/tool-helpers.js';

export const name = 'add_memory';
export const description = 'Add or deduplicate one project-memory or team-consensus entry. Use for durable project facts/conventions; automatic triggers already record plan pass, final review pass, user decisions and release completion. Never pass token values: for category "tokens" record only where a credential is referenced (env var name, credential reference).';
export const parameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    layer: { type: 'string', enum: ['project', 'consensus'] },
    text: { type: 'string' },
    category: { type: 'string', enum: [...CONSENSUS_CATEGORIES] },
    tags: { type: 'array', items: { type: 'string' } },
  },
  required: ['layer', 'text'],
};

export async function execute(input, toolCtx) {
  const raw = asRecord(input, 'team-workflow_add_memory');
  const layer = raw.layer;
  if (layer !== 'project' && layer !== 'consensus') {
    throw new Error('team-workflow_add_memory: layer must be project or consensus.');
  }
  const text = requiredString(raw, 'text', 'team-workflow_add_memory');
  let category;
  if (layer === 'consensus') {
    const candidate = raw.category === undefined ? 'general' : raw.category;
    if (typeof candidate !== 'string' || !CONSENSUS_CATEGORIES.includes(candidate)) {
      throw new Error(`team-workflow_add_memory: category must be one of ${CONSENSUS_CATEGORIES.join(', ')}.`);
    }
    category = candidate;
  }
  if (raw.tags !== undefined && (!Array.isArray(raw.tags) || raw.tags.some((tag) => typeof tag !== 'string'))) {
    throw new Error('team-workflow_add_memory: tags must be an array of strings.');
  }
  const workspace = await resolveWorkspace(toolCtx);
  const result = addTeamMemory(workspace, layer, {
    text,
    ...(category === undefined ? {} : { category }),
    ...(raw.tags === undefined ? {} : { tags: raw.tags }),
    source: 'tool:team-workflow_add_memory',
  });
  return jsonResult({
    ok: true,
    layer,
    deduped: result.deduped,
    pruned: result.pruned,
    entry: result.entry,
    memoryFile: result.path,
  });
}
