import { readTeamMemoryView } from '../lib/team-memory.js';
import {
  asRecord, optionalBoolean, optionalString, resolveWorkspace, jsonResult, memoryReadLimitOf,
} from '../lib/tool-helpers.js';

export const name = 'read_memory';
export const description = 'Read team memory in a compact, paged view. layer=project|consensus|workflow|all (default all). detail=summary (default; entry text over 240 chars is truncated with textTruncated/textChars) or full. limit defaults to config memoryReadLimit or 20 (1..100); offset defaults to 0; project/consensus paging reports total/returned/hasMore/nextOffset. query filters text/tags/category/kind/id. Workflow events (kind=event) are hidden by default; set includeEvents:true to include them. Role slices show long entries as {preview; full:<id>}: call read_memory with ids:[<id>] (or a single id) to get the complete entry. Internal fields (fingerprint/source/seenCount/...) and stats/path are only returned with detail=full.';
export const parameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    layer: { type: 'string', enum: ['project', 'consensus', 'workflow', 'all'] },
    query: { type: 'string' },
    limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Page size for project/consensus (default: config memoryReadLimit or 20).' },
    offset: { type: 'integer', minimum: 0, description: 'Page offset for project/consensus (default 0).' },
    detail: { type: 'string', enum: ['summary', 'full'], description: 'summary (default) trims entries and the workflow snapshot; full returns complete objects plus path/stats.' },
    includeEvents: { type: 'boolean', description: 'Include project workflow events (kind=event). Default false.' },
    ids: { type: 'array', items: { type: 'string' }, description: 'Exact entry ids; forces full entries (ignores summary truncation).' },
    id: { type: 'string', description: 'Single entry id; equivalent to ids:[id].' },
  },
};

function requireInteger(raw, field, min, max) {
  const value = raw[field];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    const range = max === Number.MAX_SAFE_INTEGER ? `>= ${min}` : `between ${min} and ${max}`;
    throw new Error(`team-workflow_read_memory: ${field} must be an integer ${range}.`);
  }
  return value;
}

export async function execute(input, toolCtx) {
  const raw = asRecord(input, 'team-workflow_read_memory');
  const layer = raw.layer === undefined ? 'all' : raw.layer;
  if (layer !== 'project' && layer !== 'consensus' && layer !== 'workflow' && layer !== 'all') {
    throw new Error('team-workflow_read_memory: layer must be project, consensus, workflow or all.');
  }
  const query = optionalString(raw, 'query', 'team-workflow_read_memory');
  const limit = raw.limit === undefined
    ? await memoryReadLimitOf(toolCtx)
    : requireInteger(raw, 'limit', 1, 100);
  const offset = raw.offset === undefined ? 0 : requireInteger(raw, 'offset', 0, Number.MAX_SAFE_INTEGER);
  const detail = raw.detail === undefined ? 'summary' : raw.detail;
  if (detail !== 'summary' && detail !== 'full') {
    throw new Error('team-workflow_read_memory: detail must be summary or full.');
  }
  const includeEvents = optionalBoolean(raw, 'includeEvents', 'team-workflow_read_memory') === true;
  let ids = [];
  if (raw.ids !== undefined) {
    if (!Array.isArray(raw.ids) || raw.ids.some((id) => typeof id !== 'string' || id.trim() === '')) {
      throw new Error('team-workflow_read_memory: ids must be an array of non-empty strings.');
    }
    ids = raw.ids.map((id) => id.trim());
  }
  if (raw.id !== undefined) {
    if (typeof raw.id !== 'string' || raw.id.trim() === '') {
      throw new Error('team-workflow_read_memory: id must be a non-empty string.');
    }
    ids.push(raw.id.trim());
  }
  ids = [...new Set(ids)];
  const workspace = await resolveWorkspace(toolCtx);
  return jsonResult(readTeamMemoryView(workspace, {
    layer,
    ...(query === undefined ? {} : { query }),
    limit,
    offset,
    detail,
    includeEvents,
    ids,
  }));
}
