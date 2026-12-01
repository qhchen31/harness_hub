import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { acceptControl, requestWebToken } from '../../src/daemon/control.js';
import { endpointFor, Lifecycle, publishDiscovery, runtimeDirectory } from '../../src/daemon/lifecycle.js';
import { platform, type WorkerProcess } from '../../src/platform/index.js';

const [role, runtime] = process.argv.slice(2);
const filename = fileURLToPath(import.meta.url);
const hold = () => setInterval(() => {}, 1_000);

if (role === 'grandchild' || role === 'independent') {
  if (role === 'independent') console.log(JSON.stringify({ independent: process.pid }));
  hold();
} else if (role === 'worker') {
  const grandchild = spawn(process.execPath, [filename, 'grandchild', runtime], {
    stdio: 'ignore', windowsHide: true, detached: process.platform === 'linux',
  });
  console.log(JSON.stringify({ parent: process.pid, grandchild: grandchild.pid }));
  const env = { ...process.env };
  delete env.MHH_WORKER;
  const shim = fileURLToPath(new URL('../../src/mcp-shim/main.js', import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [shim, '--caller', 'agy', '--runtime', runtime],
    stderr: 'inherit',
    env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
  });
  const client = new Client({ name: 'job-fixture', version: '0.1.0' });
  await client.connect(transport);
  const listed = await client.listTools();
  console.log(JSON.stringify({ tools: listed.tools }));
  await client.close();
  const denied = await requestWebToken(runtime).then(() => false, (error: Error) => /denied/i.test(error.message));
  console.log(JSON.stringify({ tokenDenied: denied }));
  hold();
} else if (role === 'daemon') {
  const directory = runtimeDirectory(runtime);
  const endpoint = endpointFor(directory);
  const jobs = platform.createSupervisor();
  const lifecycle = new Lifecycle(30_000);
  const send = (line: string) => {
    if (process.platform === 'linux') appendFileSync(path.join(directory, 'fixture.log'), line);
    else process.stdout.write(line);
  };
  let discovery: ReturnType<typeof publishDiscovery>;
  let worker: WorkerProcess;
  const listener = await platform.listenExclusive(endpoint, (connection) => {
    acceptControl(connection, discovery, lifecycle, {
      classify(pid) {
        const classification = jobs.classify(pid);
        if (classification === 'nested') send(`${JSON.stringify({ kernelGuard: true })}\n`);
        return classification;
      },
      issueWebToken: () => ({ token: 'fixture-token', url: 'http://127.0.0.1:1234', expires_at: '' }),
      async call(_owner, method) {
        if (method !== 'stop-fixture-worker') throw new Error('Unknown fixture method');
        await worker.stop();
        return 'stopped';
      },
    });
  }, (error) => { throw error; });
  if (!listener) throw new Error('Test pipe unexpectedly busy');
  worker = jobs.spawn(process.execPath, [filename, 'worker', directory]);
  worker.stdout.setEncoding('utf8').on('data', send);
  if (process.platform === 'linux') {
    const independent = jobs.spawn(process.execPath, [filename, 'independent', directory]);
    independent.stdout.setEncoding('utf8').on('data', send);
  }
  discovery = publishDiscovery(directory, endpoint);
}
