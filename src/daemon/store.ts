import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { errorResult, HubError, invalid } from './errors.js';
import type { Conversation } from '../web/server.js';

function digest(payload: unknown): string {
  const json = JSON.stringify(payload, (_key, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([first], [second]) => first.localeCompare(second)));
  });
  return createHash('sha256').update(json).digest('hex');
}

export interface StoredSession {
  hubId: string;
  harness: string;
  store: string;
  nativeId: string;
  alias?: string;
}

export class HubStore {
  readonly db: DatabaseSync;
  private readonly pending = new Map<string, Promise<unknown>>();

  constructor(filename: string) {
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS requests (
        method TEXT NOT NULL, id TEXT NOT NULL, digest TEXT NOT NULL, result TEXT, PRIMARY KEY (method, id)
      );
      CREATE TABLE IF NOT EXISTS sessions (
        hub_id TEXT PRIMARY KEY, harness TEXT NOT NULL, store TEXT NOT NULL, native_id TEXT NOT NULL, alias TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS session_alias ON sessions(harness, store, alias) WHERE alias IS NOT NULL;
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, snapshot TEXT NOT NULL, owner_id TEXT);
      CREATE TABLE IF NOT EXISTS conversation (
        id INTEGER PRIMARY KEY, task_id TEXT NOT NULL, hub_id TEXT NOT NULL, caller_harness TEXT, harness TEXT NOT NULL,
        model TEXT, native_id TEXT NOT NULL, cwd TEXT NOT NULL,
        prompt TEXT NOT NULL, reply TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, elapsed_ms INTEGER NOT NULL
      );
    `);
    if (!this.db.prepare('PRAGMA table_info(conversation)').all().some((column) => column.name === 'caller_harness')) {
      this.db.exec('ALTER TABLE conversation ADD COLUMN caller_harness TEXT');
    }
    if (!this.db.prepare('PRAGMA table_info(tasks)').all().some((column) => column.name === 'owner_id')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN owner_id TEXT');
    }
  }

  async once(method: string, id: string | undefined, payload: unknown, action: () => Promise<unknown>): Promise<unknown> {
    if (!id) return action();
    const key = JSON.stringify([method, id]);
    const fingerprint = digest(payload);
    const created = this.db.prepare('INSERT OR IGNORE INTO requests(method,id,digest) VALUES(?,?,?)')
      .run(method, id, fingerprint).changes;
    if (!created) {
      const existing = this.db.prepare('SELECT digest,result FROM requests WHERE method=? AND id=?')
        .get(method, id) as { digest: string; result: string | null };
      if (existing.digest !== fingerprint) invalid('request_id already identifies a different operation');
      if (existing.result !== null) return JSON.parse(existing.result) as unknown;
      const pending = this.pending.get(key);
      if (pending) return pending;
      throw new HubError('OUTCOME_UNKNOWN', 'The previous dispatch could not be confirmed', 'Inspect native history before retrying');
    }
    const processing = Promise.resolve().then(action).catch(errorResult).then((result) => {
      this.db.prepare('UPDATE requests SET result=? WHERE method=? AND id=?')
        .run(JSON.stringify(result), method, id);
      return result;
    }).finally(() => this.pending.delete(key));
    this.pending.set(key, processing);
    return processing;
  }

  getAlias(harness: string, store: string, alias: string): string | undefined {
    const row = this.db.prepare('SELECT native_id FROM sessions WHERE harness=? AND store=? AND alias=?').get(harness, store, alias);
    return row?.native_id as string | undefined;
  }

  saveSession(session: StoredSession): void {
    this.db.prepare('INSERT INTO sessions(hub_id,harness,store,native_id,alias) VALUES(?,?,?,?,?)')
      .run(session.hubId, session.harness, session.store, session.nativeId, session.alias ?? null);
  }

  saveSnapshot(id: string, snapshot: object, owner: string): void {
    this.db.prepare('INSERT INTO tasks(id,snapshot,owner_id) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET snapshot=excluded.snapshot')
      .run(id, JSON.stringify(snapshot), owner);
  }

  readSnapshot(id: string, owner: string): Record<string, unknown> | undefined {
    const row = this.db.prepare('SELECT snapshot FROM tasks WHERE id=? AND owner_id=?').get(id, owner);
    if (row) return JSON.parse(String(row.snapshot)) as Record<string, unknown>;
  }

  recordConversation(row: {
    taskId: string; hubId: string; callerHarness?: string; harness: string; model?: string; nativeId: string; cwd: string;
    prompt: string; reply: string; status: string; started: number; elapsed: number;
  }): void {
    this.db.prepare(`
      INSERT INTO conversation(task_id,hub_id,caller_harness,harness,model,native_id,cwd,prompt,reply,status,created_at,elapsed_ms)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(row.taskId, row.hubId, row.callerHarness ?? null, row.harness, row.model ?? null, row.nativeId, row.cwd,
      row.prompt, row.reply, row.status, row.started, row.elapsed);
  }

  conversations(limit: number, hubId?: string): Conversation[] {
    const sql = 'SELECT * FROM conversation';
    const suffix = ' ORDER BY created_at DESC, id DESC LIMIT ?';
    const rows = hubId ? this.db.prepare(sql + ' WHERE hub_id=?' + suffix).all(hubId, limit)
      : this.db.prepare(sql + suffix).all(limit);
    return rows as unknown as Conversation[];
  }

  pruneConversations(cutoff: number): void {
    this.db.prepare('DELETE FROM conversation WHERE created_at < ?').run(cutoff);
  }
}
