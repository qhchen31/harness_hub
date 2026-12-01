import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { CodexAdapter } from '../adapters/codex.js';
import { AgyAcpAdapter } from '../adapters/agy.js';
import type { ApprovalDecision, Permission } from '../adapters/harness-adapter.js';
import { isHarness, type Harness } from '../adapters/registry.js';
import { platform, type Peer } from '../platform/index.js';
import { acceptControl, type Owner } from './control.js';
import { errorResult, HubError, invalid } from './errors.js';
import { endpointFor, Lifecycle, publishDiscovery, runtimeDirectory, type Discovery } from './lifecycle.js';
import { Sessions, type Adapters } from './sessions.js';
import { HubStore } from './store.js';
import { Tasks } from './tasks.js';
import { removeExpiredExports, retentionMs, startWeb, type WebDisplay } from '../web/server.js';

const { values } = parseArgs({ options: { runtime: { type: 'string' } } });
const directory = runtimeDirectory(values.runtime);
platform.restrictRuntimeDirectory(directory);
const endpoint = endpointFor(directory);
const configFile = path.join(directory, 'config.json');
const config = existsSync(configFile)
  ? JSON.parse(readFileSync(configFile, 'utf8')) as {
    idle_timeout_ms?: number; allowed_roots?: string[]; max_permission?: string; web_port?: number; codex_exe?: string; agy_exe?: string;
  }
  : {};
const idleMs = Math.max(250, config.idle_timeout_ms ?? 30_000);
const lifecycle = new Lifecycle(idleMs);
const jobs = platform.createSupervisor();
const adapters: Adapters = {
  codex: new CodexAdapter(jobs, config.codex_exe), agy: new AgyAcpAdapter(jobs, directory, config.agy_exe),
};
if (process.platform === 'win32') {
  const { DshAcpAdapter } = await import('../adapters/dsh.js');
  adapters.dsh = new DshAcpAdapter(jobs, directory);
}
let database: HubStore;
let sessions: Sessions;
let tasks: Tasks;
let web: WebDisplay | undefined;
let retentionTimer: NodeJS.Timeout | undefined;
let discovery: Discovery | undefined;
let closing = false;
let activeCalls = 0;
const levels: Permission[] = ['read-only', 'manual-approval', 'allow-all'];

function text(value: unknown, key: string): string {
  if (typeof value !== 'string' || !value.trim()) return invalid('Expected nonempty ' + key);
  return value;
}

function optionalText(value: unknown, key: string): string | undefined {
  return value === undefined ? undefined : text(value, key);
}

function quantity(value: unknown, fallback: number, key: string, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) return invalid('Invalid ' + key);
  return value;
}

function ids(value: unknown, key: string): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 64) return invalid('Expected a nonempty array of ' + key);
  const result = value.map((id) => text(id, key));
  if (new Set(result).size !== result.length) return invalid('Duplicate ' + key);
  return result;
}

function permission(value: unknown): Permission {
  if (!levels.includes(value as Permission)) return invalid('Invalid permission');
  return value as Permission;
}

function harness(value: unknown): Harness {
  if (!isHarness(value)) return invalid('Unknown harness on this platform');
  return value;
}

function readStatus() {
  const active = [...sessions.active.values()];
  return {
    harnesses: Object.entries(adapters).map(([name, adapter]) => ({
      harness: name,
      availability: !adapter.online ? 'offline'
        : active.some((session) => session.harness === name && tasks.busy(session.hubId)) ? 'busy' : 'idle',
    })),
    sessions: active.map((session) => ({
      hub_session_id: session.hubId, harness: session.harness,
      permission: session.native.permission, model: session.native.model,
    })),
  };
}

function enabled(value: unknown, key: string): boolean {
  if (value !== undefined && typeof value !== 'boolean') return invalid('Invalid ' + key);
  return value === true;
}

async function route(owner: Owner, method: string, p: Record<string, unknown>): Promise<unknown> {
  switch (method) {
    case 'hub_list_harnesses': {
      const modelsFor = p.include_models_for === undefined ? undefined : harness(p.include_models_for);
      const result = await Promise.all(Object.entries(adapters).map(async ([name, adapter]) => {
        try {
          return { harness: name, ...await adapter.discover(modelsFor === name) };
        } catch {
          return { harness: name, online: false, capabilities: adapter.capabilities };
        }
      }));
      return { harnesses: result };
    }
    case 'hub_list_sessions':
      return { sessions: await sessions.list(harness(p.harness), quantity(p.limit, 25, 'limit', 100), optionalText(p.working_dir, 'working_dir')) };
    case 'hub_open_session':
      return sessions.open(owner, harness(p.harness), {
        cwd: text(p.working_dir, 'working_dir'), nativeId: optionalText(p.session_id, 'session_id'),
        alias: optionalText(p.alias, 'alias'), model: optionalText(p.model, 'model'), effort: optionalText(p.effort, 'effort'),
        permission: p.permission === undefined ? 'read-only' : permission(p.permission),
        force: enabled(p.force_resume, 'force_resume'), allowSameNew: enabled(p.allow_same_harness_new, 'allow_same_harness_new'),
      });
    case 'hub_send': {
      if (p.mode !== undefined && p.mode !== 'sync' && p.mode !== 'async') return invalid('Invalid mode');
      const budget = quantity(p.timeout_sec, 30, 'timeout_sec', 300) * 1000;
      const chars = quantity(p.max_chars, 8000, 'max_chars', 500_000);
      const targets = ids(p.session_ids, 'session_ids').map((id) => sessions.get(id, owner));
      const taskIds = tasks.start(targets, text(p.prompt, 'prompt'));
      const output = await tasks.wait(owner, taskIds, p.mode === 'async' ? 0 : budget, chars);
      return output.length === 1 ? output[0] : { tasks: output };
    }
    case 'hub_wait':
      return { tasks: await tasks.wait(owner, ids(p.task_ids, 'task_ids'), quantity(p.timeout_sec, 30, 'timeout_sec', 300) * 1000, quantity(p.max_chars, 8000, 'max_chars', 500_000)) };
    case 'hub_policy_and_approve':
      if (p.action === 'approve') {
        if (p.session_id !== undefined || p.permission !== undefined || p.model !== undefined) return invalid('Approval fields and policy fields are mutually exclusive');
        const decision = p.decision as ApprovalDecision;
        if (!['allow_once', 'allow_session', 'deny'].includes(decision)) return invalid('Invalid decision');
        tasks.approve(owner, text(p.approval_id, 'approval_id'), decision);
        return { accepted: true };
      }
      if (p.action === 'set_policy') {
        if (p.approval_id !== undefined || p.decision !== undefined || (p.permission === undefined && p.model === undefined)) return invalid('Expected policy fields only');
        const id = text(p.session_id, 'session_id');
        const session = sessions.get(id, owner);
        if (tasks.busy(id)) throw new HubError('SESSION_BUSY', 'An active turn is using this policy', 'Wait or cancel the active turn');
        return sessions.policy(session, p.permission === undefined ? session.native.permission : permission(p.permission), optionalText(p.model, 'model'));
      }
      return invalid('Invalid policy action');
    case 'hub_control': {
      const id = text(p.target_id, 'target_id');
      if (p.action === 'cancel') await tasks.cancel(owner, id);
      else if (p.action === 'close') await tasks.endSession(sessions.get(id, owner));
      else return invalid('Invalid control action');
      return { accepted: true };
    }
    default:
      return invalid('Unknown tool');
  }
}

async function call(owner: Owner, method: string, raw: unknown): Promise<unknown> {
  activeCalls++;
  try {
    if (raw !== undefined && (!raw || typeof raw !== 'object' || Array.isArray(raw))) return invalid('Expected named tool arguments');
    const argumentsObject = (raw ?? {}) as Record<string, unknown>;
    if (method === 'hub_send' || method === 'hub_open_session') {
      const { request_id, ...payload } = argumentsObject;
      return await database.once(method, optionalText(request_id, 'request_id'), { owner: owner.id, nativeId: owner.nativeId, payload }, () => route(owner, method, payload));
    }
    return await route(owner, method, argumentsObject);
  } catch (error) {
    return errorResult(error);
  } finally {
    activeCalls--;
  }
}

const listener = await platform.listenExclusive(endpoint, (stream) => {
  if (!discovery) {
    stream.destroy();
    return;
  }
  acceptControl(stream, discovery, lifecycle, {
    classify: (pid) => jobs.classify(pid),
    call,
    issueWebToken: web ? () => web!.issue() : undefined,
    disconnect(owner) {
      for (const item of sessions.active.values()) {
        if (item.owner !== owner) continue;
        activeCalls++;
        void tasks.endSession(item).catch(() => {}).finally(() => activeCalls--);
      }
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
  clearInterval(retentionTimer);
  web?.close();
  const drain = async () => {
    if (sessions) {
      await Promise.race([
        Promise.allSettled([...sessions.active.values()].map((session) => tasks.endSession(session))),
        delay(2_000, undefined, { ref: false }),
      ]);
    }
    await jobs.stopAll();
  };
  void Promise.allSettled([drain(), delay(200)]).then(([stop]) => {
    listener?.close();
    process.exitCode = stop.status === 'fulfilled' ? exitCode : 1;
  });
}

const tick = listener ? setInterval(() => {
  if (lifecycle.tick(activeCalls > 0 || Boolean(tasks?.active), (stream) => (stream as Peer).destroy())) shutdown(0);
}, 250) : undefined;

if (listener) {
  try {
    if (process.platform === 'win32') {
      const { removeOrphanedDshPatches } = await import('../adapters/dsh-patch.js');
      removeOrphanedDshPatches(directory);
    }
    const maximum = config.max_permission === 'manual-approval' ? 'manual-approval' : 'allow-all';
    if (config.max_permission !== undefined && config.max_permission !== maximum) throw new Error('Invalid max_permission');
    database = new HubStore(path.join(directory, 'hub.db'));
    sessions = new Sessions(adapters, database, config.allowed_roots ?? [], maximum);
    tasks = new Tasks(database, (session) => sessions.close(session), (worker) => sessions.forgetWorker(worker));
    const exportDirectory = path.join(directory, 'exports');
    try {
      const port = config.web_port ?? 0;
      if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('Invalid web port');
      web = await startWeb({
        port, exportDirectory, status: readStatus,
        conversations: (limit, hubId) => database.conversations(limit, hubId),
        recovery: (entry) => {
          const adapter = isHarness(entry.harness) ? adapters[entry.harness] : undefined;
          const command = adapter?.recoveryCommand?.(entry.native_id, entry.cwd);
          if (command) return { native_id: entry.native_id, cwd: entry.cwd, command };
        },
      });
      const prune = () => {
        const cutoff = Date.now() - retentionMs;
        try {
          database.pruneConversations(cutoff);
          removeExpiredExports(exportDirectory, cutoff);
        } catch {
          console.error('Log retention cleanup was incomplete');
        }
      };
      prune();
      retentionTimer = setInterval(prune, 3_600_000);
      retentionTimer.unref();
    } catch {
      console.error('Read-only Web listener could not start');
    }
    discovery = publishDiscovery(directory, endpoint);
    process.once('SIGINT', () => shutdown(0));
    process.once('SIGTERM', () => shutdown(0));
  } catch (error) {
    shutdown(1);
    throw error;
  }
}
