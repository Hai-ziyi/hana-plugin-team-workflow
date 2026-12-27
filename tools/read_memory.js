import { readTeamMemory } from '../lib/team-memory.js';
import { asRecord, optionalString, resolveWorkspace, jsonResult } from '../lib/tool-helpers.js';

export const name = 'read_memory';
export const description = 'Read project team memory: layer project (background/stack/structure/decisions), consensus (review/implementation/release/token-location norms), workflow (latest workflow snapshot), or all. Optional query filters entries by text/tags.';
export const parameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    layer: { type: 'string', enum: ['project', 'consensus', 'workflow', 'all'] },
    query: { type: 'string' },
  },
};

export async function execute(input, toolCtx) {
  const raw = asRecord(input, 'team-workflow_read_memory');
  const layer = raw.layer === undefined ? 'all' : raw.layer;
  if (layer !== 'project' && layer !== 'consensus' && layer !== 'workflow' && layer !== 'all') {
    throw new Error('team-workflow_read_memory: layer must be project, consensus, workflow or all.');
  }
  const query = optionalString(raw, 'query', 'team-workflow_read_memory');
  const workspace = await resolveWorkspace(toolCtx);
  return jsonResult(readTeamMemory(workspace, layer, query));
}
