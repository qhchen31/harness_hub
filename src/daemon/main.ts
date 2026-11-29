import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { CodexAdapter } from '../adapters/codex.js';
import type { NativeSession } from '../adapters/harness-adapter.js';
import type { NativePipeConnection } from '../platform/windows.js';
import { listenExclusive, restrictRuntimeDirectory } from '../platform/windows.js';
import { WindowsJobs } from '../platform/windows-job.js';
import { acceptControl, type Owner } from './control.js';
import { endpointFor, Lifecycle, publishDiscovery, runtimeDirectory, type Discovery } from './lifecycle.js';

const { values } = parseArgs({ options: { runtime: { type: 'string' } } });
const directory = runtimeDirectory(values.runtime);
restrictRuntimeDirectory(directory);
const endpoint = endpointFor(directory);
const configFile = path.join(directory, 'config.json');
const config = existsSync(configFile)
  ? JSON.parse(readFileSync(configFile, 'utf8')) as { idle_timeout_ms?: number; allowed_roots?: string[] }
  : {};
const idleMs = Math.max(250, config.idle_timeout_ms ?? 30_000);
const lifecycle = new Lifecycle(idleMs);
const jobs = new WindowsJobs();
const codex = new CodexAdapter(jobs);
const sessions = new Map<string, { session: NativeSession; owner: Owner }>();
let discovery: Discovery | undefined;
let closing = false;
let activeCalls = 0;

function failure(code: string, message: string, next_action: string) {
  return { error: { code, message, retryable: false, next_action } };
}

async function call(owner: Owner, method: string, raw: unknown): Promise<unknown> {
  const params = (raw ?? {}) as Record<string, unknown>;
  activeCalls++;
  try {
    if (method === 'hub_list_harnesses') {
      const result = await codex.discover(params.include_models_for === 'codex');
      return { harnesses: [{ harness: 'codex', ...result }] };
    }
    if (method === 'hub_open_session') {
      if (params.harness !== 'codex' || (params.permission && params.permission !== 'read-only')) {
        return failure('POLICY_UNENFORCEABLE', 'Expected read-only Codex', 'Open a read-only Codex session');
      }
      if (owner.caller === 'codex') return failure('USE_NATIVE_SUBAGENT', 'Same-harness session', 'Use the native subagent');
      const input = params.working_dir;
      if (typeof input !== 'string' || !/^[a-z]:[\\/]/i.test(input)) {
        return failure('POLICY_UNENFORCEABLE', 'Expected a local absolute working directory', 'Select an allowed working directory');
      }
      const cwd = realpathSync.native(path.win32.resolve(input));
      const roots = (config.allowed_roots ?? []).map((root) => realpathSync.native(root));
      const allowed = roots.some((root) => {
        const relative = path.win32.relative(root.toLowerCase(), cwd.toLowerCase());
        return relative !== '..' && !relative.startsWith(`..${path.win32.sep}`) && !path.win32.isAbsolute(relative);
      });
      if (!allowed) return failure('POLICY_UNENFORCEABLE', 'Working directory is outside allowed_roots', 'Select an allowed working directory');
      const session = await codex.open({
        cwd, model: typeof params.model === 'string' ? params.model : undefined, permission: 'read-only',
      });
      const id = randomUUID();
      sessions.set(id, { session, owner });
      return { hub_session_id: id, native_session_id: session.nativeId, capabilities: codex.capabilities, model: session.model };
    }
    if (method === 'hub_send' && Array.isArray(params.session_ids)
      && params.session_ids.length === 1 && typeof params.prompt === 'string') {
      const item = sessions.get(params.session_ids[0]);
      if (!item || item.owner !== owner) return failure('SESSION_BUSY', 'Session is unavailable', 'Open a session from this shim');
      const text = await codex.startTurn(item.session, params.prompt);
      return { status: 'completed', text };
    }
    return failure('POLICY_UNENFORCEABLE', 'Unsupported slice request', 'Use the published tool inputs');
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Request failed';
    return failure('WORKER_LOST', message, 'Check the local Codex runtime before retrying');
  } finally {
    activeCalls--;
  }
}

const listener = listenExclusive(endpoint, (stream) => {
  if (!discovery) {
    stream.destroy();
    return;
  }
  acceptControl(stream, discovery, lifecycle, {
    classify: (pid) => jobs.classify(pid),
    call,
    disconnect(owner) {
      for (const [id, item] of sessions) if (item.owner === owner) sessions.delete(id);
    },
  });
}, (error) => {
  console.error(error.message);
  shutdown(1);
});

function shutdown(exitCode: number): void {
  if (closing) return;
  closing = true;
  lifecycle.state = 'DRAINING';
  clearInterval(tick);
  void Promise.allSettled([jobs.stopAll(), delay(200)]).then(([stop]) => {
    listener?.close();
    process.exitCode = stop.status === 'fulfilled' ? exitCode : 1;
  });
}

const tick = listener ? setInterval(() => {
  if (lifecycle.tick(activeCalls > 0, (stream) => (stream as NativePipeConnection).destroy())) shutdown(0);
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
