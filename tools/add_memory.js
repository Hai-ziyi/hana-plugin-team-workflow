import {
  CONSENSUS_CATEGORIES, MEMORY_IMPORTANCE, MEMORY_KINDS, addTeamMemory,
} from '../lib/team-memory.js';
import { asRecord, requiredString, resolveWorkspace, jsonResult } from '../lib/tool-helpers.js';

export const name = 'add_memory';
export const description = 'Add or deduplicate one project-memory or team-consensus entry. Project entries accept optional kind (fact|decision|event), importance (pinned|high|normal|low) and key (stable slot; a key hit updates that entry in place and keeps its id). Consensus entries are kind=fact and reject kind/importance/key; default consensus seeds are pinned, while user-added consensus entries default to normal and are evictable under the layer limits. Use for durable project facts/conventions; automatic triggers already record plan/final review passes, user decisions and release completion as typed entries. Never pass token values: for category "tokens" record only where a credential is referenced (env var name, credential reference).';
export const parameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    layer: { type: 'string', enum: ['project', 'consensus'] },
    text: { type: 'string' },
    category: { type: 'string', enum: [...CONSENSUS_CATEGORIES] },
    tags: { type: 'array', items: { type: 'string' } },
    kind: { type: 'string', enum: [...MEMORY_KINDS], description: 'Project memory kind (fact/decision/event). Rejected for layer=consensus.' },
    importance: { type: 'string', enum: [...MEMORY_IMPORTANCE], description: 'Project memory importance (pinned/high/normal/low). Rejected for layer=consensus.' },
    key: { type: 'string', description: 'Project memory stable slot key; a matching key is updated in place with a stable id. Rejected for layer=consensus.' },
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
  const projectOnlyFields = ['kind', 'importance', 'key'].filter((field) => raw[field] !== undefined);
  if (layer === 'consensus' && projectOnlyFields.length > 0) {
    throw new Error(`team-workflow_add_memory: ${projectOnlyFields.join(', ')} only allowed when layer=project; consensus entries are kind=fact (default seeds pinned, other entries normal).`);
  }
  let kind;
  if (raw.kind !== undefined) {
    if (typeof raw.kind !== 'string' || !MEMORY_KINDS.includes(raw.kind)) {
      throw new Error(`team-workflow_add_memory: kind must be one of ${MEMORY_KINDS.join(', ')}.`);
    }
    kind = raw.kind;
  }
  let importance;
  if (raw.importance !== undefined) {
    if (typeof raw.importance !== 'string' || !MEMORY_IMPORTANCE.includes(raw.importance)) {
      throw new Error(`team-workflow_add_memory: importance must be one of ${MEMORY_IMPORTANCE.join(', ')}.`);
    }
    importance = raw.importance;
  }
  let key;
  if (raw.key !== undefined) {
    if (typeof raw.key !== 'string' || raw.key.trim() === '') {
      throw new Error('team-workflow_add_memory: key must be a non-empty string when supplied.');
    }
    key = raw.key.trim();
  }
  const workspace = await resolveWorkspace(toolCtx);
  const result = addTeamMemory(workspace, layer, {
    text,
    ...(category === undefined ? {} : { category }),
    ...(raw.tags === undefined ? {} : { tags: raw.tags }),
    ...(kind === undefined ? {} : { kind }),
    ...(importance === undefined ? {} : { importance }),
    ...(key === undefined ? {} : { key }),
    source: 'tool:team-workflow_add_memory',
  });
  return jsonResult({
    ok: true,
    layer,
    deduped: result.deduped,
    pruned: result.pruned,
    archived: result.archived ?? 0,
    entry: result.entry,
    memoryFile: result.path,
  });
}
