import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { WindowsJobs } from '../platform/windows-job.js';
import { GenericAcpAdapter, type ConfigOption, type History, type Slot } from './generic-acp.js';
import { powershellLiteral, type Capabilities, type Permission } from './harness-adapter.js';

export class AgyAcpAdapter extends GenericAcpAdapter {
  readonly storeIdentity = path.join(homedir(), '.gemini', 'antigravity', 'conversations');
  readonly capabilities: Capabilities = {
    readOnlyStrength: 'best-effort', resumeMode: 'native', occupancyTrust: 'reported', cancelGuarantee: 'protocol',
  };

  constructor(private readonly jobs: WindowsJobs, discoveryDirectory: string) {
    super(discoveryDirectory);
  }

  protected launch() {
    const executable = this.executable();
    if (!existsSync(executable)) throw new Error('AGY executable not found');
    return this.jobs.spawn(executable, ['acp', '--sandbox', '--process-per-session']);
  }

  recoveryCommand(nativeId: string, cwd: string): string {
    return `Set-Location -LiteralPath ${powershellLiteral(cwd)}; & ${powershellLiteral(this.executable())} --conversation ${powershellLiteral(nativeId)}`;
  }

  private executable(): string {
    return process.env.MHH_AGY_EXE ?? path.join(homedir(), '.gemini', 'bin', 'agy.exe');
  }

  protected writableSlot(): boolean {
    return false;
  }

  protected occupied(item: History): boolean {
    const state = item.runState ?? item._meta?.runState;
    return state !== 'RUN_STATE_IDLE';
  }

  protected async policy(slot: Slot, id: string, options: ConfigOption[], permission: Permission): Promise<void> {
    const mode = permission === 'read-only' ? 'plan' : permission === 'manual-approval' ? 'default' : 'auto';
    const config = options.find(({ id }) => id === 'mode');
    if (config) {
      if (config.currentValue !== mode) {
        await this.request(slot, 'session/set_config_option', { sessionId: id, configId: 'mode', value: mode });
      }
    } else {
      await this.request(slot, 'session/set_mode', { sessionId: id, modeId: mode });
    }
  }
}
