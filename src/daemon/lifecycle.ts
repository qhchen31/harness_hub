import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { currentUserSid } from '../platform/windows.js';

export interface Discovery {
  instance_id: string;
  generation: string;
  endpoint: string;
  pid: number;
}

export function runtimeDirectory(directory = path.join(homedir(), '.multi-harness-hub')): string {
  mkdirSync(directory, { recursive: true });
  return realpathSync.native(directory);
}

export function endpointFor(directory: string): string {
  const sid = currentUserSid();
  const hash = createHash('sha256').update(directory.toLowerCase()).digest('hex').slice(0, 24);
  return `\\\\.\\pipe\\mhh-${sid}-${hash}`;
}

export function publishDiscovery(directory: string, endpoint: string): Discovery {
  const file = path.join(directory, 'daemon.json');
  const temporary = `${file}.${randomUUID()}.tmp`;
  const discovery = {
    instance_id: randomUUID(), generation: randomUUID(), endpoint, pid: process.pid,
  };
  try {
    writeFileSync(temporary, JSON.stringify(discovery), { flag: 'wx' });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
  return discovery;
}

export function readDiscovery(directory: string, endpoint: string): Discovery | undefined {
  try {
    const info = JSON.parse(readFileSync(path.join(directory, 'daemon.json'), 'utf8')) as Discovery;
    if (info.endpoint === endpoint && typeof info.generation === 'string') return info;
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return undefined;
}

export class Lifecycle {
  readonly leases = new Map<object, number>();
  state: 'RUNNING' | 'DRAINING' = 'RUNNING';
  private idleSince?: number;

  constructor(
    private readonly idleMs: number,
    private readonly now = Date.now,
    private readonly heartbeatMs = 10_000,
  ) {}

  attach(connection: object): boolean {
    if (this.state === 'DRAINING') return false;
    this.leases.set(connection, this.now() + this.heartbeatMs);
    this.idleSince = undefined;
    return true;
  }

  heartbeat(connection: object): boolean {
    if (!this.leases.has(connection) || this.state === 'DRAINING') return false;
    if (this.leases.get(connection)! <= this.now()) {
      this.leases.delete(connection);
      return false;
    }
    this.leases.set(connection, this.now() + this.heartbeatMs);
    return true;
  }

  tick(hasTasks: boolean, expire: (connection: object) => void): boolean {
    if (this.state === 'DRAINING') return false;
    const now = this.now();
    for (const [connection, expiresAt] of this.leases) {
      if (expiresAt > now) continue;
      this.leases.delete(connection);
      expire(connection);
    }
    if (this.leases.size || hasTasks) {
      this.idleSince = undefined;
      return false;
    }
    this.idleSince ??= now;
    if (now - this.idleSince < this.idleMs) return false;
    this.state = 'DRAINING';
    return true;
  }
}
