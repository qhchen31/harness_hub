import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import koffi from 'koffi';
import type { Listener, Peer, PeerKind, ProcessOptions, WorkerProcess, WorkerSupervisor } from './index.js';

const libc = koffi.load('libc.so.6');
const flock = libc.func('int flock(int fd, int operation)');
const getsockopt = libc.func('int getsockopt(int fd, int level, int option, void *value, _Inout_ uint32_t *length)');
const uid = process.getuid!();
const defaultSessionRuntime = `/run/user/${uid}`;
const run = promisify(execFile);
const cgroupMount = '/sys/fs/cgroup';
const workerBootstrap = fileURLToPath(new URL('./linux-worker.js', import.meta.url));
const unitPrefix = 'multi-harness-hub-';

function runtimeHash(directory: string): string {
  return createHash('sha256').update(directory).digest('hex').slice(0, 24);
}

function linuxUnit(directory: string): string {
  return `${unitPrefix}${runtimeHash(directory)}.service`;
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function isPrivateDirectory(directory: string): boolean {
  try {
    const info = lstatSync(directory);
    return info.isDirectory() && info.uid === uid && (info.mode & 0o077) === 0;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

function endpointFor(directory: string): string {
  const sessionRuntime = process.env.XDG_RUNTIME_DIR || defaultSessionRuntime;
  const name = `mhh-${runtimeHash(directory)}.sock`;
  const standard = path.join(sessionRuntime, 'multi-harness-hub', name);
  if (path.isAbsolute(sessionRuntime) && Buffer.byteLength(standard) < 108 && isPrivateDirectory(sessionRuntime)) return standard;
  return path.join(`/tmp/multi-harness-hub-${uid}`, name);
}

function restrictRuntimeDirectory(directory: string): void {
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== uid) throw new Error('Hub runtime must be a directory owned by the current user');
  chmodSync(directory, 0o700);
}

async function spawnDetached(script: string, args: string[], directory: string): Promise<void> {
  const sessionRuntime = process.env.XDG_RUNTIME_DIR || defaultSessionRuntime;
  const environment = ['MHH_AGY_EXE', 'MHH_CODEX_EXE', 'PATH', 'CODEX_HOME', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']
    .flatMap((name) => process.env[name] ? [`--setenv=${name}=${process.env[name]}`] : []);
  try {
    await run('systemd-run', [
      '--user', '--quiet', '--collect', '--service-type=exec', `--unit=${linuxUnit(directory)}`,
      '--property=Delegate=yes', '--property=KillMode=control-group', '--property=TimeoutStopSec=2s',
      '--property=UMask=0077', ...environment, '--', process.execPath, script, ...args,
    ], {
      env: {
        ...process.env,
        XDG_RUNTIME_DIR: sessionRuntime,
        DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${path.join(sessionRuntime, 'bus')}`,
        LC_ALL: 'C',
      },
      timeout: 5_000,
    });
  } catch (error) {
    const detail = (error as { stderr?: string }).stderr?.trim();
    if (detail && /already exists|already loaded/.test(detail)) return;
    throw new Error(`Could not start the delegated HarnessHub user service. ${detail || 'Check systemd-run and the user bus.'}`);
  }
}

function localPeer(socket: Socket): Peer | undefined {
  // Node exposes the accepted Unix socket's libuv descriptor through its handle.
  const fd = (socket as Socket & { _handle?: { fd: number } })._handle?.fd;
  if (fd === undefined || fd < 0) return;
  const credentials = new Int32Array(3);
  const bytes = [credentials.byteLength];
  // Linux SOL_SOCKET and SO_PEERCRED on the supported x64/arm64 ABIs.
  if (getsockopt(fd, 1, 17, credentials, bytes) !== 0 || bytes[0] !== credentials.byteLength) return;
  if (credentials[0] <= 0 || credentials[1] !== uid) return;
  return Object.assign(socket, { clientPid: credentials[0] });
}

async function listenExclusive(endpoint: string, accept: (peer: Peer) => void, fail: (error: Error) => void): Promise<Listener | undefined> {
  const directory = path.dirname(endpoint);
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  if (!isPrivateDirectory(directory)) throw new Error('Hub socket directory must be private and owned by the current user');
  const lock = openSync(`${endpoint}.lock`, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  const peers = new Set<Socket>();
  const server = createServer((socket) => {
    socket.on('error', () => socket.destroy());
    const peer = localPeer(socket);
    if (!peer) {
      socket.destroy();
      return;
    }
    peers.add(socket);
    socket.once('close', () => peers.delete(socket));
    accept(peer);
  });
  try {
    const info = fstatSync(lock);
    if (!info.isFile() || info.uid !== uid || (info.mode & 0o077) !== 0) throw new Error('Unsafe Hub socket lock file');
    if (flock(lock, 2 | 4) !== 0) {
      if (koffi.errno() !== 11) throw new Error('Could not lock the Hub socket');
      closeSync(lock);
      return undefined;
    }
    try {
      const previous = lstatSync(endpoint);
      if (!previous.isSocket() || previous.uid !== uid) throw new Error('Unsafe stale Hub socket');
      unlinkSync(endpoint);
    } catch (error) {
      if (!missing(error)) throw error;
    }
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(endpoint, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    chmodSync(endpoint, 0o600);
  } catch (error) {
    if (server.listening) server.close(() => closeSync(lock));
    else closeSync(lock);
    throw error;
  }
  server.on('error', fail);
  server.once('close', () => closeSync(lock));
  return {
    close() {
      server.close();
      for (const socket of peers) socket.destroy();
    },
  };
}

function cgroupOf(pid: number | 'self'): string | undefined {
  const contents = readFileSync(`/proc/${pid}/cgroup`, 'utf8');
  return contents.split('\n').find((line) => line.startsWith('0::/'))?.slice(3);
}

class LinuxWorker implements WorkerProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  private exitedFlag = false;
  private readonly ended: Promise<void>;
  private stopped?: Promise<void>;

  constructor(private readonly child: ChildProcessByStdio<Writable, Readable, null>, private readonly group: string, private readonly onStop: () => void) {
    this.stdin = child.stdin;
    this.stdout = child.stdout;
    this.stdin.on('error', () => this.stdin.destroy());
    this.stdout.on('error', () => this.stdout.destroy());
    this.ended = new Promise((resolve) => {
      const exit = () => {
        this.exitedFlag = true;
        resolve();
      };
      child.once('exit', exit);
      child.once('error', exit);
    });
  }

  get exited(): boolean { return this.exitedFlag; }
  get stopping(): boolean { return this.stopped !== undefined; }

  stop(): Promise<void> {
    return this.stopped ??= this.stopOnce();
  }

  private async stopOnce(): Promise<void> {
    // Prevent a bootstrap that has not joined the cgroup from starting after the kill.
    if (!this.exited) this.child.kill('SIGKILL');
    await this.ended;
    writeFileSync(path.join(this.group, 'cgroup.kill'), '1');
    const events = path.join(this.group, 'cgroup.events');
    for (let attempt = 0; attempt < 100; attempt++) {
      if (/^populated 0$/m.test(readFileSync(events, 'utf8'))) {
        rmdirSync(this.group);
        this.onStop();
        return;
      }
      await delay(25);
    }
    throw new Error('Hub worker cgroup did not empty');
  }
}

class LinuxJobs implements WorkerSupervisor {
  private readonly parent: string;
  private readonly workers = new Set<LinuxWorker>();

  constructor() {
    const group = cgroupOf('self');
    if (!group || !path.basename(group).startsWith(unitPrefix) || !group.endsWith('.service')) {
      throw new Error('Hub daemon requires a delegated HarnessHub systemd user service');
    }
    this.parent = path.join(cgroupMount, group);
    accessSync(path.join(this.parent, 'cgroup.kill'), constants.W_OK);
    accessSync(this.parent, constants.W_OK);
  }

  classify(pid: number): PeerKind {
    try {
      const membership = cgroupOf(pid);
      if (!membership) return 'denied';
      // Deny descendants of any Hub service, including workers of another runtime.
      return membership.split('/').some((part) => part.startsWith(unitPrefix) && part.endsWith('.service')) ? 'nested' : 'host';
    } catch {
      return 'denied';
    }
  }

  spawn(executable: string, args: string[], options: ProcessOptions = {}): WorkerProcess {
    const group = path.join(this.parent, `worker-${randomUUID()}`);
    mkdirSync(group);
    const env = Object.fromEntries(Object.entries({ ...process.env, ...options.env }).filter(([name]) => !name.startsWith('MHH_')));
    try {
      const child = spawn(process.execPath, [workerBootstrap, group, executable, ...args], {
        cwd: options.cwd, env: { ...env, MHH_WORKER: '1' }, stdio: ['pipe', 'pipe', 'ignore'],
      });
      const worker = new LinuxWorker(child, group, () => this.workers.delete(worker));
      this.workers.add(worker);
      return worker;
    } catch (error) {
      rmdirSync(group);
      throw error;
    }
  }

  async stopAll(): Promise<void> {
    const results = await Promise.allSettled([...this.workers].map((worker) => worker.stop()));
    const failures = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, 'Hub worker cleanup failed');
  }
}

export const linux = { endpointFor, restrictRuntimeDirectory, spawnDetached, listenExclusive, createSupervisor: () => new LinuxJobs() };
