import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { WindowsJobs, WindowsWorker } from '../platform/windows-job.js';
import type { InitializeParams } from './codex-protocol/InitializeParams.js';
import type { AgentMessageDeltaNotification } from './codex-protocol/v2/AgentMessageDeltaNotification.js';
import type { ThreadStartParams } from './codex-protocol/v2/ThreadStartParams.js';
import type { TurnStartParams } from './codex-protocol/v2/TurnStartParams.js';
import type { Capabilities, HarnessAdapter, NativeSession, OpenSession } from './harness-adapter.js';

type Rpc = { id?: number | string; result?: unknown; method?: string; params?: unknown; error?: { code?: number } };
type PendingRpc = { resolve(result: unknown): void; reject(error: Error): void };
type ActiveTurn = PendingRpc & { text: string; finalText?: string; turnId?: string; timer: NodeJS.Timeout };

export function locateCodex(): string {
  const pathEntries = (process.env.Path ?? process.env.PATH ?? '').split(path.delimiter);
  const executable = process.env.MHH_CODEX_EXE ?? pathEntries
    .filter((entry) => /[\\/]WindowsApps[\\/]OpenAI\.Codex_[^\\/]+[\\/]app[\\/]resources$/i.test(entry))
    .map((entry) => path.join(entry, 'codex.exe'))
    .find(existsSync);
  if (!executable || !/[\\/]WindowsApps[\\/]OpenAI\.Codex_[^\\/]+[\\/]app[\\/]resources[\\/]codex\.exe$/i.test(executable)) {
    throw new Error('WindowsApps Codex executable is unavailable');
  }
  const version = execFileSync(executable, ['--version'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  if (!/^codex-cli 0\.171\.0(?:[-+][\w.-]+)?$/.test(version)) throw new Error('Expected the Codex 0.171.0 protocol line');
  return executable;
}

function mcpOverrides(): string[] {
  const home = process.env.CODEX_HOME ?? path.join(homedir(), '.codex');
  const config = path.join(home, 'config.toml');
  if (!existsSync(config)) return [];
  const text = readFileSync(config, 'utf8');
  const names = new Set<string>();
  for (const entry of text.matchAll(/^\s*\[\s*mcp_servers\s*\.\s*("[^"]+"|'[^']+'|[\w-]+)\s*(?:\.|\])/gm)) {
    names.add(entry[1]);
  }
  return [...names].flatMap((name) => ['-c', `mcp_servers.${name}.enabled=false`]);
}

export class CodexAdapter implements HarnessAdapter {
  readonly capabilities: Capabilities = {
    readOnlyStrength: 'enforced', resumeMode: 'native', occupancyTrust: 'reported', cancelGuarantee: 'protocol',
  };
  private worker?: WindowsWorker;
  private starting?: Promise<void>;
  private sequence = 0;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly turns = new Map<string, ActiveTurn>();

  constructor(private readonly jobs: WindowsJobs) {}

  async discover(includeModels: boolean) {
    await this.ensureStarted();
    if (!includeModels) return { online: true, capabilities: this.capabilities };
    const { data } = await this.request<{ data: unknown[] }>('model/list', {});
    return { online: true, capabilities: this.capabilities, models: data };
  }

  async open(options: OpenSession): Promise<NativeSession> {
    if (options.permission !== 'read-only' || options.nativeId) throw new Error('Expected a fresh read-only Codex session');
    await this.ensureStarted();
    const params: ThreadStartParams = {
      cwd: options.cwd, model: options.model ?? null, sandbox: 'read-only', approvalPolicy: 'never',
    };
    const response = await this.request<{ thread: { id: string }; model: string }>('thread/start', params);
    return { nativeId: response.thread.id, cwd: options.cwd, model: response.model, permission: options.permission };
  }

  async startTurn(session: NativeSession, prompt: string): Promise<string> {
    await this.ensureStarted();
    const id = session.nativeId;
    if (this.turns.has(id)) throw new Error('Codex thread is active');
    const params: TurnStartParams = {
      threadId: id, cwd: session.cwd, model: session.model ?? null, effort: 'low',
      input: [{ type: 'text', text: prompt, text_elements: [] }],
      approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false },
    };
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        const turnId = this.turns.get(id)?.turnId;
        if (turnId) void this.request('turn/interrupt', { threadId: id, turnId }).catch(() => {});
        this.finishTurn(id, new Error('Codex turn timed out'));
      }, 90_000);
      this.turns.set(id, { text: '', timer, resolve: (result) => resolve(String(result)), reject });
      void this.request<{ turn: { id: string } }>('turn/start', params).then(({ turn }) => {
        const active = this.turns.get(id);
        if (active) active.turnId = turn.id;
      }).catch((error: Error) => this.finishTurn(id, error));
    });
  }

  private ensureStarted(): Promise<void> {
    this.starting ??= this.initialize().catch((error) => {
      this.starting = undefined;
      throw error;
    });
    return this.starting;
  }

  private async initialize(): Promise<void> {
    const executable = locateCodex();
    const worker = this.jobs.spawn(executable, ['app-server', ...mcpOverrides()]);
    this.worker = worker;
    const input = createInterface({ input: worker.stdout, crlfDelay: Infinity });
    input.on('line', (line) => {
      try {
        this.receive(JSON.parse(line) as Rpc);
      } catch {
        this.workerLost();
      }
    });
    input.once('close', () => {
      if (this.worker !== worker) return;
      this.workerLost();
    });
    const params: InitializeParams = {
      clientInfo: { name: 'multi-harness-hub', title: 'MultiHarnessHub', version: '0.1.0' },
      capabilities: null,
    };
    try {
      await this.request('initialize', params);
      this.output({ method: 'initialized' });
    } catch (error) {
      await worker.stop();
      throw error;
    }
  }

  private workerLost(): void {
    this.worker = undefined;
    this.starting = undefined;
    const error = new Error('Codex app-server disconnected');
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    for (const id of this.turns.keys()) this.finishTurn(id, error);
  }

  private output(frame: Record<string, unknown>): void {
    if (!this.worker || this.worker.stdin.destroyed) throw new Error('Codex worker is unavailable');
    this.worker.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  private request<T = unknown>(method: string, params: unknown): Promise<T> {
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex RPC timed out: ${method}`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value as T); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      try {
        this.output({ id, method, params });
      } catch (error) {
        this.pending.get(id)?.reject(error as Error);
        this.pending.delete(id);
      }
    });
  }

  private receive(frame: Rpc): void {
    if (frame.id !== undefined && frame.method) {
      this.output({ id: frame.id, error: { code: -32601, message: 'Server request unavailable in read-only slice' } });
      return;
    }
    if (typeof frame.id === 'number') {
      const pending = this.pending.get(frame.id);
      this.pending.delete(frame.id);
      if (frame.error) pending?.reject(new Error(`Codex RPC failed (${frame.error.code})`));
      else pending?.resolve(frame.result);
      return;
    }
    if (frame.method === 'item/agentMessage/delta') {
      const { threadId, delta } = frame.params as AgentMessageDeltaNotification;
      const turn = this.turns.get(threadId);
      if (turn) turn.text += delta;
    } else if (frame.method === 'item/completed') {
      const { threadId, item } = frame.params as { threadId: string; item: { type: string; text?: string } };
      const turn = this.turns.get(threadId);
      if (turn && item.type === 'agentMessage') turn.finalText = item.text;
    } else if (frame.method === 'turn/completed') {
      const { threadId, turn } = frame.params as { threadId: string; turn: { status: string } };
      this.finishTurn(threadId, turn.status === 'completed' ? undefined : new Error(`Codex turn ended: ${turn.status}`));
    }
  }

  private finishTurn(id: string, error?: Error): void {
    const turn = this.turns.get(id);
    if (!turn) return;
    clearTimeout(turn.timer);
    this.turns.delete(id);
    if (error) turn.reject(error);
    else turn.resolve(turn.finalText ?? turn.text);
  }
}
