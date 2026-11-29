import { createHash, randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import type { Duplex } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { spawnDetached, type NativePipeConnection } from '../platform/windows.js';
import { endpointFor, readDiscovery, type Discovery, type Lifecycle } from './lifecycle.js';

export type Caller = 'agy' | 'dsh' | 'codex';
type CallerIdentity = { caller: Caller; nativeId?: string; shimId?: string };
export type Owner = { caller: Caller; nativeId?: string; id: string; disconnected?: boolean };
type Frame = Record<string, unknown>;
type Greeting = 'welcome' | 'nested' | 'draining' | 'stale' | 'denied';

export function streamFrames(stream: Duplex, onFrame: (frame: Frame) => void): void {
  let unread = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    unread += chunk;
    while (true) {
      const newline = unread.indexOf('\n');
      if (newline === -1) break;
      if (newline > 1_048_576) {
        stream.destroy();
        return;
      }
      try {
        const frame: unknown = JSON.parse(unread.slice(0, newline));
        if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw new Error('Invalid frame');
        unread = unread.slice(newline + 1);
        onFrame(frame as Frame);
      } catch {
        stream.destroy();
        return;
      }
    }
    if (unread.length > 1_048_576) stream.destroy();
  });
}

export function sendFrame(stream: Duplex, frame: Frame, written?: () => void): void {
  if (!stream.destroyed) stream.write(`${JSON.stringify(frame)}\n`, written);
}

export interface ControlHandlers {
  classify(pid: number): 'host' | 'nested' | 'denied';
  call?(owner: Owner, method: string, params: unknown): unknown;
  disconnect?(owner: Owner): void;
  issueWebToken?(): { token: string; url: string; expires_at: string };
}

export function acceptControl(
  stream: NativePipeConnection,
  discovery: Discovery,
  lifecycle: Lifecycle,
  handlers: ControlHandlers,
): void {
  const peer = handlers.classify(stream.clientPid);
  let owner: Owner | undefined;
  const timer = setTimeout(() => stream.destroy(), 2_000);
  const refuse = (type: Greeting) => sendFrame(stream, { type }, () => stream.destroy());
  stream.once('close', () => {
    clearTimeout(timer);
    lifecycle.leases.delete(stream);
    if (owner) {
      owner.disconnected = true;
      handlers.disconnect?.(owner);
    }
  });
  streamFrames(stream, (frame) => {
    if (peer !== 'host') {
      refuse(peer);
      return;
    }
    if (!owner) {
      if (frame.generation !== discovery.generation) {
        refuse('stale');
        return;
      }
      if (frame.type === 'web-token') {
        if (lifecycle.state === 'DRAINING') return refuse('draining');
        if (!handlers.issueWebToken) return refuse('denied');
        sendFrame(stream, { type: 'web-token-issued', ...handlers.issueWebToken() }, () => stream.destroy());
        return;
      }
      if (frame.type !== 'hello') return refuse('denied');
      const caller = frame.caller;
      if (caller !== 'agy' && caller !== 'dsh' && caller !== 'codex') {
        refuse('denied');
        return;
      }
      if (!lifecycle.attach(stream)) {
        refuse('draining');
        return;
      }
      const shimId = typeof frame.shimId === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(frame.shimId)
        ? frame.shimId : randomUUID();
      const id = createHash('sha256').update(JSON.stringify([stream.clientPid, shimId, caller])).digest('hex');
      owner = { caller, id, nativeId: typeof frame.nativeId === 'string' ? frame.nativeId : undefined };
      clearTimeout(timer);
      sendFrame(stream, { type: 'welcome', generation: discovery.generation });
      return;
    }
    if (frame.type === 'heartbeat') {
      if (!lifecycle.heartbeat(stream)) stream.destroy();
      return;
    }
    if (frame.type !== 'call' || typeof frame.method !== 'string' || typeof frame.id !== 'number') {
      stream.destroy();
      return;
    }
    if ((lifecycle.leases.get(stream) ?? 0) <= Date.now()) {
      stream.destroy();
      return;
    }
    const id = frame.id;
    const requester = owner;
    const method = frame.method;
    void Promise.resolve().then(() => handlers.call?.(requester, method, frame.params))
      .then((result) => sendFrame(stream, { type: 'result', id, result: result ?? null }))
      .catch(() => sendFrame(stream, {
        type: 'result', id, result: { error: { code: 'WORKER_LOST', message: 'Request failed', retryable: false, next_action: 'Read task state before retrying' } },
      }));
  });
}

export async function requestWebToken(directory: string): Promise<{ url: string; token: string; expires_at: string }> {
  const endpoint = endpointFor(directory);
  const discovery = readDiscovery(directory, endpoint);
  if (!discovery) throw new Error('No running Daemon. Connect a harness first.');
  const stream = createConnection(endpoint);
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => stream.destroy(), 1_500);
      stream.on('error', () => stream.destroy());
      stream.once('close', () => {
        clearTimeout(timer);
        reject(new Error('No available running Daemon. Connect a harness first.'));
      });
      streamFrames(stream, (frame) => {
        if (frame.type !== 'web-token-issued' || typeof frame.url !== 'string'
          || typeof frame.token !== 'string' || typeof frame.expires_at !== 'string') {
          const reason = frame.type === 'draining' ? 'Daemon is draining' : 'Web token request was denied';
          reject(new Error(reason));
          return;
        }
        resolve({ url: frame.url, token: frame.token, expires_at: frame.expires_at });
      });
      stream.once('connect', () => sendFrame(stream, { type: 'web-token', generation: discovery.generation }));
    });
  } finally {
    stream.destroy();
  }
}

export class ControlClient {
  private sequence = 0;
  private readonly pending = new Map<number, { resolve: (result: unknown) => void; reject: (error: Error) => void }>();
  private heartbeat?: NodeJS.Timeout;

  private constructor(private readonly stream: Duplex) {
    stream.on('error', () => {});
    stream.once('close', () => {
      clearInterval(this.heartbeat);
      for (const { reject } of this.pending.values()) reject(new Error('Control channel closed'));
      this.pending.clear();
    });
  }

  static async connect(info: Discovery, owner: CallerIdentity): Promise<ControlClient | Exclude<Greeting, 'welcome'>> {
    const stream = createConnection(info.endpoint);
    const client = new ControlClient(stream);
    const greeting = await new Promise<Greeting | undefined>((resolve) => {
      const timeout = setTimeout(() => stream.destroy(), 1_500);
      let greeted = false;
      stream.once('close', () => {
        clearTimeout(timeout);
        resolve(undefined);
      });
      streamFrames(stream, (frame) => {
        if (!greeted) {
          greeted = true;
          clearTimeout(timeout);
          if (frame.type === 'welcome' && frame.generation === info.generation) resolve('welcome');
          else if (frame.type === 'nested' || frame.type === 'draining' || frame.type === 'denied') resolve(frame.type);
          else resolve('stale');
          return;
        }
        if (frame.type !== 'result' || typeof frame.id !== 'number') return;
        client.pending.get(frame.id)?.resolve(frame.result);
        client.pending.delete(frame.id);
      });
      stream.once('connect', () => sendFrame(stream, { type: 'hello', generation: info.generation, ...owner }));
    });
    if (greeting !== 'welcome') {
      stream.destroy();
      return greeting ?? 'stale';
    }
    client.heartbeat = setInterval(() => sendFrame(stream, { type: 'heartbeat' }), 3_000);
    client.heartbeat.unref();
    return client;
  }

  call(method: string, params: unknown): Promise<unknown> {
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      if (this.stream.destroyed) {
        reject(new Error('Control channel closed'));
        return;
      }
      this.pending.set(id, { resolve, reject });
      sendFrame(this.stream, { type: 'call', id, method, params });
    });
  }

  get active(): boolean {
    return !this.stream.destroyed;
  }

  close(): void {
    this.stream.destroy();
  }
}

export async function connectMode1(directory: string, owner: CallerIdentity): Promise<ControlClient | 'nested'> {
  const endpoint = endpointFor(directory);
  const daemon = fileURLToPath(new URL('./main.js', import.meta.url));
  let nextSpawn = 0;
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const discovery = readDiscovery(directory, endpoint);
    if (discovery) {
      const connection = await ControlClient.connect(discovery, owner);
      if (connection instanceof ControlClient || connection === 'nested') return connection;
      if (connection === 'denied') throw new Error('Control pipe denied caller');
      if (connection === 'draining') {
        await delay(100);
        continue;
      }
    }
    if (Date.now() >= nextSpawn) {
      await spawnDetached(daemon, ['--runtime', directory]);
      nextSpawn = Date.now() + 1_000;
    }
    await delay(80);
  }
  throw new Error('Mode 1 Daemon did not become ready');
}
