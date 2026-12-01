import type { Readable, Writable, Duplex } from 'node:stream';

export type Peer = Duplex & { readonly clientPid: number };
export type PeerKind = 'host' | 'nested' | 'denied';
export type Listener = { close(): void };

export interface ProcessOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
}

export interface WorkerProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly exited: boolean;
  readonly stopping: boolean;
  stop(): Promise<void>;
}

export interface WorkerSupervisor {
  classify(pid: number): PeerKind;
  spawn(executable: string, args: string[], options?: ProcessOptions): WorkerProcess;
  stopAll(): Promise<void>;
}

interface Platform {
  endpointFor(directory: string): string;
  restrictRuntimeDirectory(directory: string): void;
  spawnDetached(script: string, args: string[], directory: string): Promise<void>;
  listenExclusive(endpoint: string, accept: (peer: Peer) => void, fail: (error: Error) => void):
    Listener | undefined | Promise<Listener | undefined>;
  createSupervisor(): WorkerSupervisor;
}

async function loadPlatform(): Promise<Platform> {
  if (process.platform === 'linux') return (await import('./linux.js')).linux;
  if (process.platform === 'win32') {
    const { currentUserSid, restrictRuntimeDirectory, listenExclusive, spawnDetached } = await import('./windows.js');
    const { WindowsJobs } = await import('./windows-job.js');
    const { createHash } = await import('node:crypto');
    return {
      endpointFor(directory) {
        const hash = createHash('sha256').update(directory.toLowerCase()).digest('hex').slice(0, 24);
        return `\\\\.\\pipe\\mhh-${currentUserSid()}-${hash}`;
      },
      restrictRuntimeDirectory,
      listenExclusive,
      spawnDetached,
      createSupervisor: () => new WindowsJobs(),
    };
  }
  throw new Error(`HarnessHub supports Linux and Windows. Detected ${process.platform}.`);
}

export const platform = await loadPlatform();
