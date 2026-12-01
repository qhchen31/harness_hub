export type ReadOnlyStrength = 'enforced' | 'best-effort' | 'none';
export type Permission = 'read-only' | 'manual-approval' | 'allow-all';

export interface Capabilities {
  readOnlyStrength: ReadOnlyStrength;
  resumeMode: 'native' | 'none';
  occupancyTrust: 'reported' | 'heuristic';
  cancelGuarantee: 'protocol' | 'terminate';
}

export interface OpenSession {
  cwd: string;
  rawCwd?: string;
  model?: string;
  effort?: string;
  nativeId?: string;
  permission: Permission;
}

export interface NativeSession {
  nativeId: string;
  cwd: string;
  model?: string;
  effort?: string;
  permission: Permission;
  worker?: { readonly stopping: boolean; stop(): Promise<void> };
}

export interface NativeHistory {
  nativeId: string;
  cwd: string;
  model?: string;
  title?: string;
  active: boolean;
  occupancyUnknown?: true;
}

export type ApprovalDecision = 'allow_once' | 'allow_session' | 'deny';
export interface TurnContext {
  signal: AbortSignal;
  requestApproval(summary: string): Promise<ApprovalDecision>;
}

export interface HarnessAdapter {
  readonly storeIdentity: string;
  readonly capabilities: Capabilities;
  readonly online?: boolean;
  recoveryCommand?(nativeId: string, cwd: string): string;
  discover(includeModels: boolean): Promise<{ online: boolean; capabilities: Capabilities; models?: unknown[] }>;
  open(options: OpenSession): Promise<NativeSession>;
  listSessions(filter: { cwd?: string; nativeId?: string; limit: number }): Promise<NativeHistory[]>;
  applyConfig(session: NativeSession, config: { permission: Permission; model?: string }): Promise<void>;
  startTurn(session: NativeSession, prompt: string, context: TurnContext): Promise<string>;
  streamEvents(turn: Promise<string>): AsyncIterable<string>;
  cancel(session: NativeSession): Promise<void>;
  close(session: NativeSession): Promise<void>;
}

export async function* turnOutput(turn: Promise<string>): AsyncIterable<string> {
  yield await turn;
}

export function powershellLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function shellLiteral(value: string): string {
  return process.platform === 'win32' ? powershellLiteral(value) : `'${value.replaceAll("'", "'\"'\"'")}'`;
}
