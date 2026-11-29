import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { ApprovalDecision, NativeSession } from '../adapters/harness-adapter.js';
import type { Owner } from './control.js';
import { errorResult, HubError, invalid } from './errors.js';
import type { HubSession } from './sessions.js';
import type { HubStore } from './store.js';

type Status = 'queued' | 'running' | 'pending_approval' | 'cancelling' | 'completed' | 'failed' | 'cancelled';
type Snapshot = {
  task_id: string; hub_session_id: string; status: Status; text?: string; truncated?: true;
  approval_id?: string; expires_at?: string; action_summary?: string; next_action?: string;
  error?: ReturnType<typeof errorResult>['error'];
};
type Approval = {
  id: string; summary: string; expires: number; timer: NodeJS.Timeout; answer(decision: ApprovalDecision): void;
};
type Task = {
  session: HubSession; snapshot: Snapshot; abort: AbortController; done: Promise<void>; complete(): void;
  prompt: string; started: number; deadline?: NodeJS.Timeout; worker?: NativeSession['worker']; lost?: HubError;
  approval?: Approval; cancelling?: Promise<void>;
};

function terminal(status: Status): boolean {
  return status === 'completed' || status === 'cancelled' || status === 'failed';
}

export class Tasks {
  private readonly running = new Map<string, Task>();
  private readonly bySession = new Map<string, Task>();
  private readonly events = new EventEmitter().setMaxListeners(0);
  private readonly preapproved = new WeakMap<HubSession, Set<string>>();

  constructor(
    private readonly store: HubStore,
    private readonly release: (session: HubSession) => Promise<void>,
    private readonly releaseWorker: (worker: NonNullable<NativeSession['worker']>) => void,
    private readonly ttlMs = 600_000,
    private readonly deadlineMs = 900_000,
    private readonly drainMs = 5_000,
  ) {}

  get active(): boolean {
    return this.running.size !== 0;
  }

  busy(hubId: string): boolean {
    return this.bySession.has(hubId);
  }

  start(sessions: HubSession[], prompt: string): string[] {
    if (sessions.some(({ hubId }) => this.busy(hubId))) {
      throw new HubError('SESSION_BUSY', 'A session has a running task', 'Wait for the active task');
    }
    return sessions.map((session) => {
      const snapshot: Snapshot = { task_id: randomUUID(), hub_session_id: session.hubId, status: 'queued' };
      const { promise: done, resolve: complete } = Promise.withResolvers<void>();
      const task: Task = {
        session, snapshot, abort: new AbortController(), done, complete, prompt, started: Date.now(),
        worker: session.native.worker,
      };
      this.running.set(snapshot.task_id, task);
      this.bySession.set(session.hubId, task);
      this.change(task, 'queued');
      void this.run(task);
      return snapshot.task_id;
    });
  }

  async wait(owner: Owner, ids: string[], budgetMs: number, maxChars: number): Promise<Snapshot[]> {
    const end = Date.now() + budgetMs;
    while (true) {
      const all = ids.map((id) => this.snapshot(owner, id, maxChars));
      const remaining = end - Date.now();
      if (remaining <= 0 || all.some(({ status }) => status === 'pending_approval') || all.every(({ status }) => terminal(status))) {
        return all;
      }
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.events.off('change', wake);
          resolve();
        };
        const timer = setTimeout(wake, remaining);
        this.events.once('change', wake);
      });
    }
  }

  approve(owner: Owner, id: string, decision: ApprovalDecision): void {
    const task = [...this.running.values()].find((candidate) => candidate.approval?.id === id);
    if (!task || task.session.owner !== owner || !task.approval || task.approval.expires <= Date.now()) {
      throw new HubError('APPROVAL_EXPIRED', 'Approval is no longer available to this shim', 'Read the task snapshot');
    }
    if (decision === 'allow_session') {
      let approvals = this.preapproved.get(task.session);
      if (!approvals) this.preapproved.set(task.session, approvals = new Set());
      approvals.add(task.approval.summary);
    }
    this.settle(task, decision);
    this.change(task, 'running');
  }

  async cancel(owner: Owner, id: string): Promise<void> {
    const task = this.running.get(id);
    if (task?.session.owner !== owner) return invalid('Task is unavailable to this shim');
    await this.cancelTask(task, false);
  }

  async endSession(session: HubSession): Promise<void> {
    const task = this.bySession.get(session.hubId);
    if (task) await this.cancelTask(task, false);
    await this.release(session);
  }

  private async run(task: Task): Promise<void> {
    const { session } = task;
    task.deadline = setTimeout(() => void this.cancelTask(task, true).catch(() => {}), this.deadlineMs);
    let text = '';
    let failure: ReturnType<typeof errorResult> | undefined;
    try {
      this.change(task, 'running');
      const turn = session.adapter.startTurn(session.native, task.prompt, {
        signal: task.abort.signal, requestApproval: (summary) => this.requestApproval(task, summary),
      });
      for await (const chunk of session.adapter.streamEvents(turn)) text += chunk;
    } catch (error) {
      if (!task.abort.signal.aborted) failure = errorResult(error);
    }
    if (task.lost) return; // The worker-stop path owns terminal settlement and lease release.
    const status = task.abort.signal.aborted ? 'cancelled' : failure ? 'failed' : 'completed';
    this.finish(task, status, { ...failure, text });
  }

  private finish(task: Task, status: Status, extra?: Partial<Snapshot>): void {
    if (terminal(task.snapshot.status)) return;
    const { session, snapshot } = task;
    clearTimeout(task.deadline);
    this.settle(task, 'deny');
    try {
      this.change(task, status, extra);
      this.store.recordConversation({
        taskId: snapshot.task_id, hubId: session.hubId, callerHarness: session.owner.caller,
        harness: session.harness, model: session.native.model,
        nativeId: session.native.nativeId, cwd: session.native.cwd, prompt: task.prompt, reply: snapshot.text ?? '',
        status, started: task.started, elapsed: Date.now() - task.started,
      });
    } finally {
      this.bySession.delete(session.hubId);
      this.running.delete(snapshot.task_id);
      task.complete();
    }
  }

  private requestApproval(task: Task, summary: string): Promise<ApprovalDecision> {
    if (task.abort.signal.aborted || task.session.native.permission === 'read-only' || task.approval) return Promise.resolve('deny');
    if (task.session.native.permission === 'allow-all' || this.preapproved.get(task.session)?.has(summary)) return Promise.resolve('allow_once');
    return new Promise((answer) => {
      const id = randomUUID();
      const expires = Date.now() + this.ttlMs;
      const timer = setTimeout(() => void this.cancelTask(task, true).catch(() => {}), this.ttlMs);
      task.approval = { id, summary, expires, timer, answer };
      this.change(task, 'pending_approval', {
        approval_id: id, expires_at: new Date(expires).toISOString(), action_summary: summary,
        next_action: 'Call hub_policy_and_approve with approve, then hub_wait. Do not resend the prompt.',
      });
    });
  }

  private settle(task: Task, decision: ApprovalDecision): void {
    if (!task.approval) return;
    const { timer, answer } = task.approval;
    task.approval = undefined;
    clearTimeout(timer);
    delete task.snapshot.approval_id;
    delete task.snapshot.expires_at;
    delete task.snapshot.action_summary;
    delete task.snapshot.next_action;
    answer(decision);
  }

  private async cancelTask(task: Task, close: boolean): Promise<void> {
    task.cancelling ??= this.cancelOnce(task);
    await task.cancelling;
    if (close) await this.release(task.session);
  }

  private async cancelOnce(task: Task): Promise<void> {
    if (terminal(task.snapshot.status)) return;
    if (task.lost) return task.done;
    this.settle(task, 'deny');
    this.change(task, 'cancelling');
    task.abort.abort();
    void Promise.resolve().then(() => task.session.adapter.cancel(task.session.native)).catch(() => {});
    let timer: NodeJS.Timeout | undefined;
    const drained = await Promise.race([
      task.done.then(() => true),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), this.drainMs); }),
    ]);
    clearTimeout(timer);
    if (drained || terminal(task.snapshot.status)) return;

    const worker = task.worker;
    const lost = new HubError('WORKER_LOST', 'Worker did not drain after cancellation', 'Resume the native session before sending another turn');
    if (!worker) throw lost;
    if (task.lost) return task.done;
    const affected = [...this.running.values()].filter((item) => item.worker === worker)
      .map((item) => ({ item, cancelled: item.snapshot.status === 'cancelling' }));
    for (const { item } of affected) {
      item.lost = lost;
      this.settle(item, 'deny');
      this.change(item, 'cancelling');
      item.abort.abort();
    }
    try {
      await worker.stop();
    } catch {
      const unknown = new HubError('OUTCOME_UNKNOWN', 'Worker exit could not be confirmed', 'Inspect native history before retrying');
      for (const { item } of affected) this.finish(item, 'failed', errorResult(unknown));
      throw unknown;
    }
    this.releaseWorker(worker);
    for (const { item, cancelled } of affected) {
      this.finish(item, cancelled ? 'cancelled' : 'failed', errorResult(lost));
    }
  }

  private change(task: Task, status: Status, extra?: Partial<Snapshot>): void {
    Object.assign(task.snapshot, extra, { status });
    this.store.saveSnapshot(task.snapshot.task_id, task.snapshot, task.session.owner.id);
    this.events.emit('change');
  }

  private snapshot(owner: Owner, id: string, maxChars: number): Snapshot {
    const task = this.running.get(id);
    const snapshot = task
      ? (task.session.owner.id === owner.id ? task.snapshot : undefined)
      : this.store.readSnapshot(id, owner.id) as Snapshot | undefined;
    if (!snapshot) return invalid('Task is unavailable to this shim');
    if (!task && !terminal(snapshot.status)) {
      const failure = errorResult(new HubError('OUTCOME_UNKNOWN', 'The task ended without a confirmed result', 'Inspect native history before retrying'));
      return { task_id: id, hub_session_id: snapshot.hub_session_id, status: 'failed', ...failure };
    }
    if (!snapshot.text) return { ...snapshot };
    const characters = Array.from(snapshot.text);
    return characters.length > maxChars ? { ...snapshot, text: characters.slice(0, maxChars).join(''), truncated: true } : { ...snapshot };
  }
}
