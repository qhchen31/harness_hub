import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { harnesses } from '../adapters/registry.js';

const string = { type: 'string', minLength: 1 };
const boolean = { type: 'boolean' };
const harness = { type: 'string', enum: [...harnesses] };
const permission = { type: 'string', enum: ['read-only', 'manual-approval', 'allow-all'] };
const identifiers = { type: 'array', items: string, minItems: 1, maxItems: 64, uniqueItems: true };
const timeout_sec = { type: 'integer', minimum: 0, maximum: 300 };
const max_chars = { type: 'integer', minimum: 0, maximum: 500_000 };

export const tools: Tool[] = [
  {
    name: 'hub_list_harnesses',
    description: 'List harness capabilities and optionally discover models for one harness.',
    inputSchema: {
      type: 'object', properties: { include_models_for: harness }, additionalProperties: false,
    },
  },
  {
    name: 'hub_list_sessions',
    description: 'Discover native history for a harness.',
    inputSchema: {
      type: 'object', required: ['harness'], additionalProperties: false,
      properties: { harness, working_dir: string, limit: { type: 'integer', minimum: 0, maximum: 100 } },
    },
  },
  {
    name: 'hub_open_session',
    description: 'Create or resume a native session with sticky settings.',
    inputSchema: {
      type: 'object', required: ['harness', 'working_dir'], additionalProperties: false,
      properties: {
        harness, working_dir: string, session_id: string, alias: string, model: string, effort: string,
        permission, allow_same_harness_new: boolean, force_resume: boolean, request_id: string,
      },
    },
  },
  {
    name: 'hub_send',
    description: 'Send a prompt to one or more sessions. Pending approvals return snapshots immediately.',
    inputSchema: {
      type: 'object', required: ['session_ids', 'prompt'], additionalProperties: false,
      properties: {
        session_ids: identifiers, prompt: string, mode: { type: 'string', enum: ['sync', 'async'] },
        timeout_sec, max_chars, request_id: string,
      },
    },
  },
  {
    name: 'hub_wait',
    description: 'Wait for all tasks, or return current snapshots immediately for a pending approval.',
    inputSchema: {
      type: 'object', required: ['task_ids'], additionalProperties: false,
      properties: { task_ids: identifiers, timeout_sec, max_chars },
    },
  },
  {
    name: 'hub_policy_and_approve',
    description: 'Set a sticky policy or resolve one pending approval.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['set_policy', 'approve'] },
        session_id: string, permission, model: string, approval_id: string,
        decision: { type: 'string', enum: ['allow_once', 'allow_session', 'deny'] },
      },
      oneOf: [
        {
          properties: { action: { const: 'approve' } },
          required: ['action', 'approval_id', 'decision'],
          not: { anyOf: [{ required: ['session_id'] }, { required: ['permission'] }, { required: ['model'] }] },
        },
        {
          properties: { action: { const: 'set_policy' } },
          required: ['action', 'session_id'],
          anyOf: [{ required: ['permission'] }, { required: ['model'] }],
          not: { anyOf: [{ required: ['approval_id'] }, { required: ['decision'] }] },
        },
      ],
    },
  },
  {
    name: 'hub_control',
    description: 'Cancel a task or release a native session.',
    inputSchema: {
      type: 'object', required: ['target_id', 'action'], additionalProperties: false,
      properties: { target_id: string, action: { type: 'string', enum: ['cancel', 'close'] } },
    },
  },
];
