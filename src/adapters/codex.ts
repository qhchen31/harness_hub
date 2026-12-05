import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { WorkerSupervisor, WorkerProcess } from '../platform/index.js';
import { isExecutable, pathExecutables } from '../platform/executables.js';
import type { InitializeParams } from './codex-protocol/InitializeParams.js';
import type { AgentMessageDeltaNotification } from './codex-protocol/v2/AgentMessageDeltaNotification.js';
import type { ThreadStartParams } from './codex-protocol/v2/ThreadStartParams.js';
import type { TurnStartParams } from './codex-protocol/v2/TurnStartParams.js';
import { shellLiteral, turnOutput, type Capabilities, type HarnessAdapter, type NativeHistory, type NativeSession, type OpenSession, type Permission, type TurnContext } from './harness-adapter.js';

type Rpc = { id?: number | string; result?: unknown; method?: string; params?: unknown; error?: { code?: number } };
type PendingRpc = { resolve(result: unknown): void; reject(error: Error): void };
type ActiveTurn = PendingRpc & { text: string; finalText?: string; turnId?: string; context: TurnContext };

const storePublisher = '2p2nqsd0c76g0';
const desktopExe = /[\\/]WindowsApps[\\/]OpenAI\.Codex_[^\\/]+__2p2nqsd0c76g0[\\/]app[\\/]resources[\\/]codex\.exe$/i;

function registeredCodex(): string[] {
  const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-AppxPackage -Name OpenAI.Codex -ErrorAction Stop | Where-Object PublisherId -eq '${storePublisher}' | Sort-Object Version -Descending | Select-Object -ExpandProperty InstallLocation`;
  try {
    const locations = execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], {
      encoding: 'utf8', windowsHide: true, timeout: 4_000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim().split(/\r?\n/).filter(Boolean);
    return locations.map((location) => path.join(location, 'app', 'resources', 'codex.exe'));
  } catch {
    return [];
  }
}

function scannedCodex(): string[] {
  const root = path.join(process.env.ProgramW6432 ?? process.env.ProgramFiles ?? 'C:\\Program Files', 'WindowsApps');
  try {
    const packages = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('OpenAI.Codex_')
        && entry.name.endsWith(`__${storePublisher}`));
    return packages.sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true }))
      .map((entry) => path.join(root, entry.name, 'app', 'resources', 'codex.exe'));
  } catch {
    return [];
  }
}

function isCodexExecutable(executable: string): boolean {
  if (!isExecutable(executable) || (process.platform === 'win32' && path.extname(executable).toLowerCase() !== '.exe')) {
    return false;
  }
  try {
    const version = execFileSync(executable, ['--version'], {
      encoding: 'utf8', windowsHide: true, timeout: 4_000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return /^codex-cli[ \t]+\S+$/.test(version);
  } catch {
    return false;
  }
}

export function locateCodex(configured?: string): string {
  const override = process.env.MHH_CODEX_EXE ?? configured;
  if (override !== undefined) {
    if (isCodexExecutable(override)) return override;
    throw new Error('Set MHH_CODEX_EXE or codex_exe to an absolute path to a runnable Codex executable');
  }
  if (process.platform === 'linux') {
    const discovered = [...pathExecutables('codex'), '/usr/lib/chatgpt/resources/codex'].find(isCodexExecutable);
    if (discovered) return discovered;
    throw new Error('No runnable Codex executable found on Linux; check PATH or set codex_exe');
  }
  const pathEntries = (process.env.Path ?? process.env.PATH ?? '').split(path.delimiter);
  const isDesktopCodex = (executable: string) => desktopExe.test(executable) && isCodexExecutable(executable);
  const discovered = registeredCodex().find(isDesktopCodex)
    ?? pathEntries.map((entry) => path.join(entry, 'codex.exe')).find(isDesktopCodex)
    ?? scannedCodex().find(isDesktopCodex);
  if (discovered) return discovered;
  throw new Error('No runnable OpenAI Codex executable found in WindowsApps; check the installation or set codex_exe');
}

export function mcpOverrides(): string[] {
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
  readonly storeIdentity = process.env.CODEX_HOME ?? path.join(homedir(), '.codex');
  readonly streamEvents = turnOutput;
  readonly capabilities: Capabilities = {
    readOnlyStrength: 'enforced', resumeMode: 'native', occupancyTrust: 'reported', cancelGuarantee: 'protocol',
  };
  private worker?: WorkerProcess;
  private ready = false;
  private resolvedExecutable?: string;
  private starting?: Promise<void>;
  private sequence = 0;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly turns = new Map<string, ActiveTurn>();

  constructor(private readonly jobs: WorkerSupervisor, private readonly executable?: string) {}

  get online(): boolean {
    return Boolean(this.ready && this.worker && !this.worker.stopping && !this.worker.exited);
  }

  recoveryCommand(nativeId: string, cwd: string): string {
    const executable = process.platform === 'linux' ? this.resolvedExecutable ?? process.env.MHH_CODEX_EXE ?? this.executable : undefined;
    return `${executable ? shellLiteral(executable) : 'codex'} resume --cd ${shellLiteral(cwd)} ${shellLiteral(nativeId)}`;
  }

  async discover(includeModels: boolean) {
    await this.ensureStarted();
    if (!includeModels) return { online: true, capabilities: this.capabilities };
    const { data } = await this.request<{ data: unknown[] }>('model/list', {});
    return { online: true, capabilities: this.capabilities, models: data };
  }

  async open(options: OpenSession): Promise<NativeSession> {
    await this.ensureStarted();
    const worker = this.worker!;
    const policy = options.permission === 'manual-approval' ? 'on-request' : 'never';
    const params: ThreadStartParams = {
      cwd: options.cwd, model: options.model ?? null,
      sandbox: options.permission === 'allow-all' ? 'workspace-write' : 'read-only', approvalPolicy: policy,
    };
    const response = await this.request<{ thread: { id: string }; model: string }>(options.nativeId ? 'thread/resume' : 'thread/start',
      options.nativeId ? { ...params, threadId: options.nativeId } : params);
    return { nativeId: response.thread.id, cwd: options.cwd, model: response.model, effort: options.effort, permission: options.permission, worker };
  }

  async listSessions({ nativeId, cwd, limit }: { nativeId?: string; cwd?: string; limit: number }): Promise<NativeHistory[]> {
    await this.ensureStarted();
    const { data } = await this.request<{
      data: { id: string; cwd: string; name?: string; preview?: string; model?: string; status?: { type: string } }[];
    }>('thread/list', { cwd, limit, includedThreadIds: nativeId ? [nativeId] : undefined });
    return data.map((item) => ({
      nativeId: item.id, cwd: item.cwd, title: item.name ?? item.preview, model: item.model,
      active: item.status?.type !== 'notLoaded',
    }));
  }

  async applyConfig(session: NativeSession, config: { permission: Permission; model?: string }): Promise<void> {
    session.permission = config.permission;
    if (config.model) session.model = config.model;
  }

  async close(session: NativeSession): Promise<void> {
    if (!this.worker || this.worker !== session.worker || this.worker.stopping) return;
    await this.request('thread/unsubscribe', { threadId: session.nativeId });
  }

  async cancel(session: NativeSession): Promise<void> {
    if (!this.worker || this.worker !== session.worker || this.worker.stopping) return;
    const id = session.nativeId;
    const turn = this.turns.get(id);
    if (!turn?.turnId) return;
    await this.request('turn/interrupt', { threadId: id, turnId: turn.turnId });
  }

  async startTurn(session: NativeSession, prompt: string, context: TurnContext): Promise<string> {
    context.signal.throwIfAborted();
    if (!this.worker || this.worker !== session.worker || this.worker.stopping) throw new Error('Codex session worker is unavailable');
    const id = session.nativeId;
    if (this.turns.has(id)) throw new Error('Codex thread is active');
    const effort = session.effort ?? 'low';
    if (!['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(effort)) throw new Error('Unknown Codex reasoning effort');
    const params: TurnStartParams = {
      threadId: id, cwd: session.cwd, model: session.model ?? null, effort: effort as TurnStartParams['effort'],
      input: [{ type: 'text', text: prompt, text_elements: [] }],
      approvalPolicy: session.permission === 'manual-approval' ? 'on-request' : 'never',
      sandboxPolicy: session.permission === 'allow-all' ? {
        type: 'workspaceWrite', writableRoots: [session.cwd], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true,
      } : { type: 'readOnly', networkAccess: false },
    };
    return new Promise<string>((resolve, reject) => {
      this.turns.set(id, { text: '', context, resolve: (result) => resolve(String(result)), reject });
      void this.request<{ turn: { id: string } }>('turn/start', params).then(({ turn }) => {
        const active = this.turns.get(id);
        if (active) {
          active.turnId = turn.id;
          if (context.signal.aborted) return this.cancel(session);
        }
      }).catch((error: Error) => this.finishTurn(id, error));
    });
  }

  private async ensureStarted(): Promise<void> {
    const worker = this.worker;
    if (worker?.stopping) {
      await worker.stop();
      this.workerLost(worker);
    }
    if (!this.starting) {
      const starting = this.initialize().catch((error) => {
        if (this.starting === starting) this.starting = undefined;
        throw error;
      });
      this.starting = starting;
    }
    return this.starting;
  }

  private async initialize(): Promise<void> {
    const executable = locateCodex(this.executable);
    this.resolvedExecutable = executable;
    const worker = this.jobs.spawn(executable, ['app-server', ...mcpOverrides()]);
    this.worker = worker;
    const input = createInterface({ input: worker.stdout, crlfDelay: Infinity });
    input.on('line', (line) => {
      if (this.worker !== worker || worker.stopping) return;
      try {
        this.receive(JSON.parse(line) as Rpc, worker);
      } catch {
        this.workerLost(worker);
      }
    });
    input.once('close', () => {
      if (this.worker !== worker) return;
      this.workerLost(worker);
    });
    const params: InitializeParams = {
      clientInfo: { name: 'multi-harness-hub', title: 'MultiHarnessHub', version: '0.1.0' },
      capabilities: null,
    };
    try {
      const result = await this.request('initialize', params);
      if (this.worker !== worker || !result || typeof result !== 'object' || Array.isArray(result)) {
        throw new Error('Codex app-server did not complete initialize');
      }
      this.output({ method: 'initialized' });
      this.ready = true;
    } catch (error) {
      await worker.stop();
      throw error;
    }
  }

  private workerLost(worker: WorkerProcess): void {
    if (this.worker !== worker) return;
    this.ready = false;
    this.worker = undefined;
    this.starting = undefined;
    const error = new Error('Codex app-server disconnected');
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    for (const id of this.turns.keys()) this.finishTurn(id, error);
    void worker.stop().catch(() => {});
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

  private receive(frame: Rpc, worker: WorkerProcess): void {
    if (frame.id !== undefined && frame.method) {
      void this.handleServerRequest(frame, worker).catch(() => this.workerLost(worker));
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
    this.turns.delete(id);
    if (error) turn.reject(error);
    else turn.resolve(turn.finalText ?? turn.text);
  }

  private async handleServerRequest(frame: Rpc, worker: WorkerProcess): Promise<void> {
    const params = frame.params as { threadId?: string; command?: string; reason?: string } | undefined;
    const turn = params?.threadId && this.turns.get(params.threadId);
    if (frame.method === 'item/commandExecution/requestApproval' || frame.method === 'item/fileChange/requestApproval') {
      const summary = params?.command ?? params?.reason ?? 'Write to the Codex workspace';
      const decision = turn ? await turn.context.requestApproval(summary.slice(0, 2_000)) : 'deny';
      if (this.worker !== worker || worker.stopping) return;
      this.output({ id: frame.id, result: { decision: decision === 'deny' ? 'decline' : 'accept' } });
      return;
    }
    if (frame.method === 'item/permissions/requestApproval') {
      this.output({ id: frame.id, result: { permissions: {}, scope: 'turn' } });
      return;
    }
    this.output({ id: frame.id, error: { code: -32601, message: 'Unsupported app-server request' } });
  }
}
