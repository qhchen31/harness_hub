import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { WorkerSupervisor } from '../platform/index.js';
import { isExecutable, pathExecutables } from '../platform/executables.js';
import { GenericAcpAdapter, type ConfigOption, type History, type Slot } from './generic-acp.js';
import { shellLiteral, type Capabilities, type Permission } from './harness-adapter.js';

export class AgyAcpAdapter extends GenericAcpAdapter {
  readonly storeIdentity = path.join(homedir(), '.gemini', process.platform === 'linux' ? 'antigravity-cli' : 'antigravity', 'conversations');
  readonly capabilities: Capabilities = {
    readOnlyStrength: 'best-effort', resumeMode: 'native', occupancyTrust: 'reported', cancelGuarantee: 'protocol',
  };

  constructor(private readonly jobs: WorkerSupervisor, discoveryDirectory: string, private readonly configured?: string) {
    super(discoveryDirectory);
  }

  protected workerDirectory(cwd: string): string | undefined {
    // AGY 1.5.12 records a conversation under the ACP process's startup directory.
    return process.platform === 'linux' ? cwd : undefined;
  }

  protected launch(_writable: boolean, cwd?: string) {
    const executable = this.executable();
    if (!executable || !existsSync(executable)) throw new Error('AGY executable not found');
    return this.jobs.spawn(executable, ['acp', '--sandbox', '--process-per-session'], { cwd });
  }

  recoveryCommand(nativeId: string, cwd: string): string {
    const executable = this.executable() ?? 'agy';
    if (process.platform === 'win32') {
      return `Set-Location -LiteralPath ${shellLiteral(cwd)}; & ${shellLiteral(executable)} --conversation ${shellLiteral(nativeId)}`;
    }
    return `cd -- ${shellLiteral(cwd)} && ${shellLiteral(executable)} --conversation ${shellLiteral(nativeId)}`;
  }

  private executable(): string | undefined {
    const override = process.env.MHH_AGY_EXE ?? this.configured;
    if (process.platform === 'win32') return override ?? path.join(homedir(), '.gemini', 'bin', 'agy.exe');
    if (override !== undefined) return isExecutable(override) ? override : undefined;
    return [...pathExecutables('agy'), path.join(homedir(), '.local', 'bin', 'agy')].find(isExecutable);
  }

  protected writableSlot(): boolean {
    return false;
  }

  protected occupied(item: History): boolean | 'unknown' {
    const state = item.runState ?? item._meta?.runState;
    if (typeof state !== 'string' || !state) return 'unknown';
    return state !== 'RUN_STATE_IDLE';
  }

  protected async policy(slot: Slot, id: string, options: ConfigOption[], permission: Permission): Promise<void> {
    const mode = permission === 'read-only' ? 'plan' : permission === 'manual-approval' ? 'default' : 'auto';
    if (options.some(({ id }) => id === 'mode')) {
      await this.request(slot, 'session/set_config_option', { sessionId: id, configId: 'mode', value: mode });
    } else {
      await this.request(slot, 'session/set_mode', { sessionId: id, modeId: mode });
    }
  }
}
