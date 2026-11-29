import { parseArgs } from 'node:util';
import type { NativePipeConnection } from '../platform/windows.js';
import { listenExclusive, restrictRuntimeDirectory } from '../platform/windows.js';
import { acceptControl } from './control.js';
import { endpointFor, Lifecycle, publishDiscovery, runtimeDirectory, type Discovery } from './lifecycle.js';

const { values } = parseArgs({ options: { runtime: { type: 'string' } } });
const directory = runtimeDirectory(values.runtime);
restrictRuntimeDirectory(directory);
const endpoint = endpointFor(directory);
const idleMs = 30_000;
const lifecycle = new Lifecycle(idleMs);
let discovery: Discovery | undefined;
let closing = false;

const listener = listenExclusive(endpoint, (stream) => {
  if (!discovery) {
    stream.destroy();
    return;
  }
  acceptControl(stream, discovery, lifecycle, { classify: () => 'host' });
}, (error) => {
  console.error(error.message);
  shutdown(1);
});

function shutdown(exitCode: number): void {
  if (closing) return;
  closing = true;
  lifecycle.state = 'DRAINING';
  clearInterval(tick);
  setTimeout(() => {
    listener?.close();
    process.exitCode = exitCode;
  }, 200);
}

const tick = listener ? setInterval(() => {
  if (lifecycle.tick(false, (stream) => (stream as NativePipeConnection).destroy())) shutdown(0);
}, 250) : undefined;

if (listener) {
  try {
    discovery = publishDiscovery(directory, endpoint);
    process.once('SIGINT', () => shutdown(0));
    process.once('SIGTERM', () => shutdown(0));
  } catch (error) {
    shutdown(1);
    throw error;
  }
}
