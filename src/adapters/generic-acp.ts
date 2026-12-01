import { Readable, Writable } from 'node:stream';
import { ClientApp, ndJsonStream, type ClientConnection } from '@agentclientprotocol/sdk/unstable';
import type { WorkerProcess } from '../platform/index.js';
import { turnOutput, type ApprovalDecision, type Capabilities, type HarnessAdapter, type NativeHistory, type NativeSession, type OpenSession, type Permission, type TurnContext } from './harness-adapter.js';

type ConfigOption = { id: string; category?: string; currentValue?: string; options?: unknown[] };
type AcpSession = { sessionId?: string; configOptions?: ConfigOption[] };
type History = { sessionId: string; cwd: string; title?: string; runState?: string; _meta?: Record<string, unknown> };
type ToolEntry = { title: string; input: unknown };
type ActiveTurn = { text: string; context: TurnContext; tools: Map<string, ToolEntry> };
type Slot = { connection: ClientConnection; worker: WorkerProcess };
type AcpSessionState = { slot: Slot; options: ConfigOption[]; native: NativeSession };

export abstract class GenericAcpAdapter implements HarnessAdapter {
  abstract readonly storeIdentity: string;
  abstract readonly capabilities: Capabilities;
  readonly streamEvents = turnOutput;
  private readonly slots = new Map<string, Promise<Slot>>();
  private readonly sessions = new Map<string, AcpSessionState>();
  private readonly turns = new Map<string, ActiveTurn>();
  private readonly ready = new Set<Slot>();

  constructor(private readonly discoveryDirectory: string) {}

  protected abstract launch(writable: boolean, cwd?: string): WorkerProcess;
  protected abstract writableSlot(permission: Permission): boolean;
  protected abstract occupied(item: History): boolean | 'unknown';
  protected abstract policy(slot: Slot, id: string, options: ConfigOption[], permission: Permission): Promise<void>;
  protected readonly resumeMethod: 'session/resume' | 'session/load' = 'session/resume';

  protected workerDirectory(_cwd: string): string | undefined { return undefined; }

  get online(): boolean {
    return this.ready.size > 0;
  }

  protected approvalSummary(id: string, tool?: ToolEntry): string | undefined {
    return tool?.title ? `${tool.title} (${id})` : `ACP tool ${id}`;
  }

  async discover(includeModels: boolean) {
    const slot = await this.getSlot(false);
    if (!includeModels) return { online: true, capabilities: this.capabilities };
    const session = await this.request<AcpSession>(slot, 'session/new', { cwd: this.discoveryDirectory, mcpServers: [] });
    if (!session.sessionId) throw new Error('ACP discovery did not return a session ID');
    try {
      const model = session.configOptions?.find((option) => option.id === 'model' || option.category === 'model');
      return { online: true, capabilities: this.capabilities, models: model?.options ?? [] };
    } finally {
      await this.request(slot, 'session/close', { sessionId: session.sessionId });
    }
  }

  async listSessions(filter: { cwd?: string; nativeId?: string; limit: number }): Promise<NativeHistory[]> {
    if (!filter.limit) return [];
    const slot = await this.getSlot(false);
    const matches: NativeHistory[] = [];
    let cursor: string | null | undefined;
    const visited = new Set<string>();
    do {
      const page = await this.request<{ sessions: History[]; nextCursor?: string | null }>(
        slot, 'session/list', { cwd: filter.cwd, cursor },
      );
      for (const item of page.sessions) {
        if (filter.nativeId && item.sessionId.toLowerCase() !== filter.nativeId.toLowerCase()) continue;
        const occupancy = this.sessions.has(item.sessionId) || this.occupied(item);
        matches.push({
          nativeId: item.sessionId, cwd: item.cwd, title: item.title,
          active: occupancy !== false,
          occupancyUnknown: occupancy === 'unknown' ? true : undefined,
        });
        if (matches.length === filter.limit) return matches;
      }
      cursor = page.nextCursor;
      if (cursor && visited.has(cursor)) break;
      if (cursor) visited.add(cursor);
    } while (cursor);
    return matches;
  }

  async open(options: OpenSession): Promise<NativeSession> {
    const slot = await this.getSlot(this.writableSlot(options.permission), options.cwd);
    const result = await this.request<AcpSession>(slot, options.nativeId ? this.resumeMethod : 'session/new', {
      sessionId: options.nativeId, cwd: options.rawCwd ?? options.cwd, mcpServers: [],
    });
    const id = result.sessionId ?? options.nativeId;
    if (!id) throw new Error('ACP session ID is missing');
    const entries = result.configOptions ?? [];
    try {
      await this.policy(slot, id, entries, options.permission);
      await this.select(slot, id, entries, ['model'], options.model);
      await this.select(slot, id, entries, ['thought_level', 'reasoning_effort'], options.effort);
      const native = {
        nativeId: id, cwd: options.cwd, model: options.model ?? entries.find((entry) => entry.id === 'model')?.currentValue,
        effort: options.effort, permission: options.permission, worker: slot.worker,
      };
      this.sessions.set(id, { slot, options: entries, native });
      return native;
    } catch (error) {
      await this.request(slot, 'session/close', { sessionId: id }).catch(() => {});
      throw error;
    }
  }

  async applyConfig(session: NativeSession, config: { permission: Permission; model?: string }): Promise<void> {
    const id = session.nativeId;
    const current = this.session(session);
    if (this.writableSlot(session.permission) !== this.writableSlot(config.permission)) {
      await this.close(session);
      try {
        const next = await this.open({ ...session, ...config, model: config.model ?? session.model });
        Object.assign(session, next);
      } catch (error) {
        await this.open(session).then((restored) => Object.assign(session, restored)).catch(() => {});
        throw error;
      }
      return;
    }
    const previousModel = session.model ?? current.options.find((option) => option.id === 'model')?.currentValue;
    await this.select(current.slot, id, current.options, ['model'], config.model);
    if (session.permission !== config.permission) {
      try {
        await this.policy(current.slot, id, current.options, config.permission);
      } catch (error) {
        try {
          await this.policy(current.slot, id, current.options, session.permission);
          if (config.model) {
            if (!previousModel) throw new Error('Previous ACP model is unknown');
            await this.select(current.slot, id, current.options, ['model'], previousModel);
          }
        } catch {
          await current.slot.worker.stop();
        }
        throw error;
      }
    }
    session.permission = config.permission;
    if (config.model) session.model = config.model;
  }

  async startTurn(session: NativeSession, prompt: string, context: TurnContext): Promise<string> {
    const { slot } = this.session(session);
    context.signal.throwIfAborted();
    const turn: ActiveTurn = { text: '', context, tools: new Map() };
    this.turns.set(session.nativeId, turn);
    try {
      const result = await slot.connection.agent.request('session/prompt', {
        sessionId: session.nativeId, prompt: [{ type: 'text', text: prompt }],
      }, { cancellationSignal: context.signal });
      if (result.stopReason === 'cancelled' && !context.signal.aborted) throw new Error('ACP turn was cancelled');
      return turn.text;
    } finally {
      this.turns.delete(session.nativeId);
    }
  }

  async cancel(session: NativeSession): Promise<void> {
    const state = this.sessions.get(session.nativeId);
    if (state && state.slot.worker === session.worker && !state.slot.worker.stopping && !state.slot.connection.signal.aborted) {
      await state.slot.connection.agent.notify('session/cancel', { sessionId: session.nativeId });
    }
  }

  async close(session: NativeSession): Promise<void> {
    const state = this.sessions.get(session.nativeId);
    if (!state || state.slot.worker !== session.worker) return;
    if (!state.slot.connection.signal.aborted) {
      await this.request(state.slot, 'session/close', { sessionId: session.nativeId });
    }
    if (this.sessions.get(session.nativeId) === state) this.sessions.delete(session.nativeId);
  }

  protected request<T = unknown>(slot: Slot, method: string, params: unknown): Promise<T> {
    return slot.connection.agent.request<T, unknown>(method, params, {
      cancellationSignal: AbortSignal.timeout(15_000), stopWaitingOnCancel: true,
    });
  }

  private async select(slot: Slot, id: string, options: ConfigOption[], choices: string[], value?: string): Promise<void> {
    if (!value) return;
    const option = options.find((entry) => choices.includes(entry.id));
    if (!option) throw new Error('Requested ACP configuration is unavailable');
    const updated = await this.request<AcpSession>(slot, 'session/set_config_option', { sessionId: id, configId: option.id, value });
    if (updated.configOptions) options.splice(0, options.length, ...updated.configOptions);
  }

  private session(session: NativeSession): AcpSessionState {
    const state = this.sessions.get(session.nativeId);
    if (!state || state.slot.worker !== session.worker || state.slot.worker.stopping || state.slot.connection.signal.aborted) {
      throw new Error('ACP session is unavailable');
    }
    return state;
  }

  private async getSlot(writable: boolean, cwd = this.discoveryDirectory): Promise<Slot> {
    const workerCwd = this.workerDirectory(cwd);
    const name = JSON.stringify([writable, workerCwd]);
    const current = this.slots.get(name);
    if (current) {
      const slot = await current;
      if (!slot.worker.stopping && !slot.connection.signal.aborted) return slot;
      await slot.worker.stop();
      if (this.slots.get(name) === current) this.slots.delete(name);
      return this.getSlot(writable, cwd);
    }
    const start = this.initialize(writable, workerCwd).then((slot) => {
      void slot.connection.closed.then(async () => {
        this.ready.delete(slot);
        for (const [id, session] of this.sessions) if (session.slot === slot) this.sessions.delete(id);
        await slot.worker.stop();
        if (this.slots.get(name) === start) this.slots.delete(name);
      }).catch(() => {});
      return slot;
    }).catch((error) => {
      if (this.slots.get(name) === start) this.slots.delete(name);
      throw error;
    });
    this.slots.set(name, start);
    return start;
  }

  private async initialize(writable: boolean, cwd: string | undefined): Promise<Slot> {
    const worker = this.launch(writable, cwd);
    const app = new ClientApp();
    app.onRequest('session/request_permission', async ({ params: parameters }) => {
      const turn = this.turns.get(parameters.sessionId);
      const id = parameters.toolCall.toolCallId;
      const tool = turn?.tools.get(id);
      const summary = this.approvalSummary(id, tool);
      const decision: ApprovalDecision = turn && summary ? await turn.context.requestApproval(summary.slice(0, 2_000)) : 'deny';
      const option = parameters.options.find(({ kind }) => kind === (decision === 'deny' ? 'reject_once' : 'allow_once'));
      return { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } };
    });
    app.onNotification('session/update', ({ params: { sessionId, update } }) => {
      const turn = this.turns.get(sessionId);
      if (turn && update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') turn.text += update.content.text;
      if (turn && update.sessionUpdate === 'tool_call') {
        turn.tools.set(update.toolCallId, { title: update.title, input: update.rawInput });
      }
    });
    const stream = ndJsonStream(Writable.toWeb(worker.stdin), Readable.toWeb(worker.stdout) as ReadableStream<Uint8Array>);
    const connection = app.connect(stream);
    const slot = { worker, connection };
    try {
      await this.request(slot, 'initialize', {
        protocolVersion: 1, clientCapabilities: {},
        clientInfo: { name: 'multi-harness-hub', version: '0.1.0' },
      });
    } catch (error) {
      connection.close();
      await worker.stop();
      throw error;
    }
    this.ready.add(slot);
    return slot;
  }
}

export type { ConfigOption, History, Slot };
