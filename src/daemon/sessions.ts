import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HarnessAdapter, NativeSession, OpenSession, Permission } from '../adapters/harness-adapter.js';
import type { Harness } from '../adapters/registry.js';
import type { Owner } from './control.js';
import { HubError, invalid } from './errors.js';
import type { HubStore } from './store.js';

export function resolveWorkingDir(input: string, allowedRoots: string[]): string {
  if (!path.isAbsolute(input) || (process.platform === 'win32' && /^(?:[\\/]{2}[?.][\\/]|[\\/](?![\\/]))/.test(input))) {
    return invalid('Expected an absolute working directory');
  }
  const resolved = path.resolve(input);
  if (process.platform === 'win32' && resolved.startsWith('\\\\')
    && !allowedRoots.some((root) => root.startsWith('\\\\') && contains(path.resolve(root), resolved))) {
    throw new HubError('POLICY_UNENFORCEABLE', 'UNC path is outside explicitly configured roots', 'Select an allowed directory');
  }
  const cwd = realpathSync.native(resolved);
  if (!allowedRoots.some((root) => {
    if (process.platform === 'linux' && !path.isAbsolute(root)) return false;
    try {
      return contains(realpathSync.native(root), cwd);
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'ENODEV'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
      throw error;
    }
  })) {
    throw new HubError('POLICY_UNENFORCEABLE', 'Working directory is outside allowed_roots', 'Select an allowed directory');
  }
  if (!statSync(cwd).isDirectory()) return invalid('working_dir must be a directory');
  return cwd;
}

export function historyCwd(harness: Harness, raw: string): string {
  if (process.platform === 'linux') return harness === 'agy' && raw.startsWith('file://') ? fileURLToPath(raw) : raw;
  if (harness !== 'agy' || !/^\/[a-z]%3a(?:\/|$)/i.test(raw)) return raw;
  return decodeURIComponent(raw.slice(1)).replaceAll('/', '\\');
}

function contains(root: string, pathName: string): boolean {
  const relative = path.relative(pathIdentity(root), pathIdentity(pathName));
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function pathIdentity(directory: string): string {
  return process.platform === 'win32' ? directory.toLowerCase() : directory;
}

function nativeKey(id: string): string {
  return /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id) ? id.toLowerCase() : id;
}

export type Adapters = Partial<Record<Harness, HarnessAdapter>>;
export interface HubSession {
  hubId: string;
  harness: Harness;
  owner: Owner;
  adapter: HarnessAdapter;
  native: NativeSession;
  key: string;
  closing?: Promise<void>;
  reconfiguring?: Promise<void>;
}

const levels: Permission[] = ['read-only', 'manual-approval', 'allow-all'];

export class Sessions {
  readonly active = new Map<string, HubSession>();
  private readonly leases = new Set<string>();
  private readonly creatingAliases = new Set<string>();

  constructor(
    private readonly adapters: Adapters,
    private readonly store: HubStore,
    private readonly roots: string[],
    private readonly maximum: Permission,
  ) {}

  adapter(harness: Harness): HarnessAdapter {
    const instance = this.adapters[harness];
    if (!instance) throw new HubError('WORKER_LOST', 'Harness is unavailable', 'Check the installed Adapter');
    return instance;
  }

  directory(input: string): string {
    return resolveWorkingDir(input, this.roots);
  }

  get(hubId: string, owner: Owner): HubSession {
    const session = this.active.get(hubId);
    if (!session || session.owner !== owner || session.closing || session.reconfiguring || session.native.worker?.stopping) {
      throw new HubError('SESSION_BUSY', 'Session is unavailable to this shim', 'Open or resume the native session');
    }
    return session;
  }

  async open(owner: Owner, harness: Harness, options: OpenSession & {
    alias?: string; force: boolean; allowSameNew: boolean;
  }): Promise<object> {
    const cwd = this.directory(options.cwd);
    this.checkPermission(options.permission);
    if (harness === owner.caller && !options.nativeId && !options.allowSameNew) {
      throw new HubError('USE_NATIVE_SUBAGENT', 'Same-harness new session', 'Use the native subagent or explicitly allow a new session');
    }
    const adapter = this.adapter(harness);
    const store = adapter.storeIdentity;
    const target = options.nativeId && (this.store.getAlias(harness, store, options.nativeId) ?? options.nativeId);
    if (target && harness === owner.caller && (!owner.nativeId || nativeKey(owner.nativeId) === nativeKey(target))) {
      throw new HubError('SESSION_BUSY', 'Cannot rule out self-delegation', 'Select a different idle native session and identify the caller');
    }
    const aliasKey = options.alias && JSON.stringify([harness, store, options.alias]);
    if (aliasKey && (this.creatingAliases.has(aliasKey) || this.store.getAlias(harness, store, options.alias!))) {
      throw new HubError('SESSION_BUSY', 'Alias already in use', 'Choose a unique alias');
    }
    const preleased = target && this.key(harness, store, target);
    if (preleased && this.leases.has(preleased)) throw new HubError('SESSION_BUSY', 'Native session already leased', 'Close its Hub session first');
    if (aliasKey) this.creatingAliases.add(aliasKey);
    if (preleased) this.leases.add(preleased);
    let adopted = false;
    let acquired = preleased;
    let native: NativeSession | undefined;
    try {
      let rawCwd: string | undefined;
      if (target) {
        const match = (await adapter.listSessions({ nativeId: target, limit: 1 }))
          .find((item) => nativeKey(item.nativeId) === nativeKey(target));
        if (!match) return invalid('Native session could not be found');
        const historical = this.directory(historyCwd(harness, match.cwd));
        if (pathIdentity(historical) !== pathIdentity(cwd)) return invalid('working_dir differs from the native session');
        if (match.occupancyUnknown && !options.force) {
          throw new HubError('SESSION_BUSY', 'Native GUI occupancy is unknown', 'Confirm the native session is idle, then use force_resume explicitly');
        }
        if (match.active && !options.force) throw new HubError('SESSION_BUSY', 'Native GUI session appears active', 'Close it or use force_resume explicitly');
        rawCwd = match.cwd;
      }
      native = await adapter.open({ ...options, cwd, rawCwd, nativeId: target });
      const key = this.key(harness, store, native.nativeId);
      if ((target && key !== preleased) || (!target && this.leases.has(key))) {
        throw new HubError('SESSION_BUSY', 'Adapter returned an unexpected native identity', 'Inspect native occupancy');
      }
      acquired = key;
      this.leases.add(key);
      if (native.worker?.stopping) {
        await native.worker.stop();
        throw new HubError('WORKER_LOST', 'Session worker exited while opening the session', 'Open the session again');
      }
      if (owner.disconnected) throw new HubError('SESSION_BUSY', 'The initiating shim disconnected', 'Reconnect and resume the session');
      const hubId = randomUUID();
      this.store.saveSession({ hubId, harness, store, nativeId: native.nativeId, alias: options.alias });
      this.active.set(hubId, { hubId, harness, owner, adapter, native, key });
      adopted = true;
      return {
        hub_session_id: hubId, native_session_id: native.nativeId, model: native.model, permission: native.permission,
        capabilities: adapter.capabilities, warnings: this.writeWarnings(this.active.get(hubId)!),
      };
    } finally {
      try {
        if (!adopted) {
          if (native && acquired === this.key(harness, store, native.nativeId)) {
            if (!native.worker?.stopping) await adapter.close(native).catch(() => {});
            if (native.worker?.stopping) await native.worker.stop();
          }
          if (acquired) this.leases.delete(acquired);
        }
      } finally {
        if (aliasKey) this.creatingAliases.delete(aliasKey);
      }
    }
  }

  async list(harness: Harness, limit: number, cwd?: string): Promise<object[]> {
    const adapter = this.adapter(harness);
    const sessions = await adapter.listSessions({ limit, cwd: cwd ? this.directory(cwd) : undefined });
    return sessions.map((item) => {
      const key = this.key(harness, adapter.storeIdentity, item.nativeId);
      const live = [...this.active.values()].find((session) => session.key === key);
      return {
        hub_session_id: live?.hubId ?? null, native_session_id: item.nativeId,
        working_dir: historyCwd(harness, item.cwd), title: item.title, model: live?.native.model ?? item.model,
        permission: live?.native.permission ?? null, occupied: item.active || this.leases.has(key),
        occupancy_unknown: item.occupancyUnknown && !this.leases.has(key) ? true : undefined,
      };
    });
  }

  async policy(session: HubSession, permission: Permission, model?: string): Promise<object> {
    this.checkPermission(permission);
    const update = session.adapter.applyConfig(session.native, { permission, model });
    session.reconfiguring = update;
    try {
      await update;
    } catch (error) {
      const worker = session.native.worker;
      if (worker?.stopping) {
        await worker.stop();
        this.forgetWorker(worker);
      }
      throw error;
    } finally {
      session.reconfiguring = undefined;
    }
    return { permission: session.native.permission, model: session.native.model, warnings: this.writeWarnings(session) };
  }

  close(session: HubSession): Promise<void> {
    if (this.active.get(session.hubId) !== session) return Promise.resolve();
    session.closing ??= (async () => {
      if (session.reconfiguring) await session.reconfiguring.catch(() => {});
      if (this.active.get(session.hubId) !== session) return;
      const worker = session.native.worker;
      if (!worker?.stopping) {
        try {
          await session.adapter.close(session.native);
        } catch (error) {
          if (!worker?.stopping) throw error;
        }
      }
      if (worker?.stopping) await worker.stop();
      this.forget(session);
    })().catch((error: unknown) => {
      session.closing = undefined;
      throw error;
    });
    return session.closing;
  }

  forgetWorker(worker: NonNullable<NativeSession['worker']>): void {
    for (const session of this.active.values()) {
      if (session.native.worker === worker) this.forget(session);
    }
  }

  private forget(session: HubSession): void {
    if (this.active.get(session.hubId) !== session) return;
    this.active.delete(session.hubId);
    this.leases.delete(session.key);
  }

  private checkPermission(permission: Permission): void {
    if (levels.indexOf(permission) > levels.indexOf(this.maximum)) {
      throw new HubError('POLICY_UNENFORCEABLE', 'Requested permission exceeds max_permission', 'Use a lower permission');
    }
  }

  private writeWarnings(session: HubSession): string[] {
    if (session.native.permission === 'read-only') return [];
    const overlaps = [...this.active.values()].some((other) => other !== session && other.native.permission !== 'read-only'
      && (contains(other.native.cwd, session.native.cwd) || contains(session.native.cwd, other.native.cwd)));
    return overlaps ? ['OVERLAPPING_WRITABLE_DIRECTORIES'] : [];
  }

  private key(harness: Harness, store: string, nativeId: string): string {
    return JSON.stringify([harness, store, nativeKey(nativeId)]);
  }
}
