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
  model?: string;
  nativeId?: string;
  permission: Permission;
}

export interface NativeSession {
  nativeId: string;
  cwd: string;
  model?: string;
  permission: Permission;
}

export interface HarnessAdapter {
  readonly capabilities: Capabilities;
  discover(includeModels: boolean): Promise<{ online: boolean; capabilities: Capabilities; models?: unknown[] }>;
  open(options: OpenSession): Promise<NativeSession>;
  startTurn(session: NativeSession, prompt: string): Promise<string>;
}
