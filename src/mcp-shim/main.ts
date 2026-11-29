import { parseArgs } from 'node:util';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { connectMode1, type ControlClient } from '../daemon/control.js';
import { runtimeDirectory } from '../daemon/lifecycle.js';
import { tools } from './tools.js';

const { values } = parseArgs({
  options: {
    caller: { type: 'string' },
    runtime: { type: 'string' },
    'caller-native-id': { type: 'string' },
  },
});
const caller = values.caller;
let control: ControlClient | 'nested' = 'nested';
if (process.env.MHH_WORKER !== '1') {
  if (caller !== 'agy' && caller !== 'dsh' && caller !== 'codex') throw new Error('Use --caller agy, dsh, or codex');
  control = await connectMode1(runtimeDirectory(values.runtime), { caller, nativeId: values['caller-native-id'] });
}

const server = new Server({ name: 'MultiHarnessHub', version: '0.1.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: control === 'nested' ? [] : tools }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const result = control === 'nested'
    ? { error: { code: 'POLICY_UNENFORCEABLE', message: 'Nested worker', retryable: false, next_action: 'Use the native subagent' } }
    : await control.call(params.name, params.arguments);
  return { content: [{ type: 'text', text: JSON.stringify(result) }] };
});
server.onclose = () => {
  if (control !== 'nested') control.close();
};
await server.connect(new StdioServerTransport());
