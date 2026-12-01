import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { connectMode1, type ControlClient } from '../daemon/control.js';
import { harnesses, isCaller, type Caller } from '../adapters/registry.js';
import { errorResult, HubError } from '../daemon/errors.js';
import { runtimeDirectory } from '../daemon/lifecycle.js';
import { tools } from './tools.js';

const { values } = parseArgs({
  options: {
    caller: { type: 'string' },
    runtime: { type: 'string' },
    'caller-native-id': { type: 'string' },
  },
});
function hostCaller(caller: string | undefined): Caller {
  if (!isCaller(caller)) {
    const callers = process.platform === 'linux' ? [...harnesses, 'claude'] : harnesses;
    throw new Error(`Use --caller with one of ${callers.join(', ')}`);
  }
  return caller;
}

const nested = process.env.MHH_WORKER === '1';
const directory = nested ? undefined : runtimeDirectory(values.runtime);
const owner = nested ? undefined : { caller: hostCaller(values.caller), nativeId: values['caller-native-id'], shimId: randomUUID() };
const connect = () => connectMode1(directory!, owner!);
let control: ControlClient | 'nested' = nested ? 'nested' : await connect();
let connecting: Promise<typeof control> | undefined;
let closed = false;

async function currentControl(): Promise<typeof control> {
  if (control === 'nested' || control.active) return control;
  connecting ??= connect().then((peer) => {
    if (closed && peer !== 'nested') peer.close();
    control = peer;
    return peer;
  }).finally(() => {
    connecting = undefined;
  });
  return connecting;
}

async function forward(method: string, args: unknown): Promise<unknown> {
  let peer: typeof control;
  try {
    peer = await currentControl();
  } catch {
    return errorResult(new HubError('WORKER_LOST', 'Control channel is unavailable', 'Retry after the Hub Daemon is ready', true));
  }
  if (peer === 'nested') {
    return errorResult(new HubError('POLICY_UNENFORCEABLE', 'Nested worker', 'Use the native subagent'));
  }
  try {
    return await peer.call(method, args);
  } catch {
    if (method === 'hub_list_harnesses' || method === 'hub_list_sessions' || method === 'hub_wait') {
      return errorResult(new HubError('WORKER_LOST', 'Control channel disconnected', 'Call again to reconnect', true));
    }
    return errorResult(new HubError('OUTCOME_UNKNOWN', 'Control channel disconnected before the result arrived', 'Inspect native history or the task snapshot before retrying'));
  }
}

const server = new Server({ name: 'MultiHarnessHub', version: '0.1.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: control === 'nested' ? [] : tools }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const result = await forward(params.name, params.arguments);
  return { content: [{ type: 'text', text: JSON.stringify(result) }] };
});
server.onclose = () => {
  closed = true;
  if (control !== 'nested') control.close();
};
await server.connect(new StdioServerTransport());
