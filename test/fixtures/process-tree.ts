import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { acceptControl } from '../../src/daemon/control.js';
import { endpointFor, Lifecycle, publishDiscovery, runtimeDirectory } from '../../src/daemon/lifecycle.js';
import { listenExclusive } from '../../src/platform/windows.js';
import { WindowsJobs } from '../../src/platform/windows-job.js';

const [role, runtime] = process.argv.slice(2);
const filename = fileURLToPath(import.meta.url);
const hold = () => setInterval(() => {}, 1_000);

if (role === 'grandchild') {
  hold();
} else if (role === 'worker') {
  const grandchild = spawn(process.execPath, [filename, 'grandchild', runtime], { stdio: 'ignore', windowsHide: true });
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
  hold();
} else if (role === 'daemon') {
  const directory = runtimeDirectory(runtime);
  const endpoint = endpointFor(directory);
  const jobs = new WindowsJobs();
  const lifecycle = new Lifecycle(30_000);
  const discovery = publishDiscovery(directory, endpoint);
  const listener = listenExclusive(endpoint, (connection) => {
    acceptControl(connection, discovery, lifecycle, {
      classify(pid) {
        const classification = jobs.classify(pid);
        if (classification === 'nested') console.log(JSON.stringify({ kernelGuard: true }));
        return classification;
      },
    });
  }, (error) => { throw error; });
  if (!listener) throw new Error('Test pipe unexpectedly busy');
  const worker = jobs.spawn(process.execPath, [filename, 'worker', directory]);
  worker.stdout.pipe(process.stdout, { end: false });
}
