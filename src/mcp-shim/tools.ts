import type { Tool } from '@modelcontextprotocol/sdk/types.js';

export const tools: Tool[] = [
  {
    name: 'hub_list_harnesses',
    description: 'List harness capabilities and optionally discover models.',
    inputSchema: { type: 'object', properties: { include_models_for: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'hub_open_session',
    description: 'Open a read-only Codex session.',
    inputSchema: {
      type: 'object',
      properties: {
        harness: { type: 'string', enum: ['codex'] },
        working_dir: { type: 'string' },
        model: { type: 'string' },
        permission: { type: 'string', enum: ['read-only'] },
      },
      required: ['harness', 'working_dir'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_send',
    description: 'Send a prompt to one read-only session.',
    inputSchema: {
      type: 'object',
      properties: {
        session_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 1 },
        prompt: { type: 'string' },
      },
      required: ['session_ids', 'prompt'],
      additionalProperties: false,
    },
  },
];
