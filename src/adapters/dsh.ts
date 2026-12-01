import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { WorkerSupervisor } from '../platform/index.js';
import { desktopPatch } from './dsh-patch.js';
import { GenericAcpAdapter, type History } from './generic-acp.js';
import { powershellLiteral, type Capabilities, type Permission } from './harness-adapter.js';

const dshHome = path.join(homedir(), '.dsh');

export class DshAcpAdapter extends GenericAcpAdapter {
  readonly storeIdentity = path.join(dshHome, 'sessions');
  readonly capabilities: Capabilities = {
    readOnlyStrength: 'enforced', resumeMode: 'native', occupancyTrust: 'heuristic', cancelGuarantee: 'protocol',
  };

  constructor(private readonly jobs: WorkerSupervisor, private readonly runtime: string) {
    super(runtime);
  }

  protected launch(writable: boolean) {
    const base = path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness');
    const executable = path.join(base, 'DeepSeek Harness.exe');
    const cli = path.join(base, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
    if (!existsSync(executable)) throw new Error('DSH desktop runtime not found');
    const temporary = path.join(this.runtime, `dsh-acp-${randomUUID()}.yml`);
    writeFileSync(temporary, desktopPatch(dshHome, writable, this.runtime), { flag: 'wx' });
    const cleanup = () => rmSync(temporary, { force: true });
    try {
      const worker = this.jobs.spawn(executable, ['--expose-internals', cli, '--profile', 'acp', '--patch', temporary], {
        env: { ELECTRON_RUN_AS_NODE: '1', DSH_PERMISSION_MODE: writable ? 'workspace-write' : 'read-only' },
      });
      worker.stdout.once('close', cleanup);
      return worker;
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  protected writableSlot(permission: Permission): boolean {
    return permission !== 'read-only';
  }

  recoveryCommand(nativeId: string, cwd: string): string {
    return `Set-Location -LiteralPath ${powershellLiteral(cwd)}; dsh tui --resume ${powershellLiteral(nativeId)}`;
  }

  protected override approvalSummary(_id: string, tool?: { title: string; input: unknown }): string | undefined {
    if (!tool?.input || typeof tool.input !== 'object') return;
    const args = tool.input as Record<string, unknown>;
    if (args.sandbox_permissions !== 'workspace-write') return;
    const target = typeof args.file_path === 'string' ? `: ${args.file_path}` : '';
    return `${tool.title} (workspace-write)${target}`;
  }

  protected occupied(item: History): boolean {
    if (!existsSync(this.storeIdentity)) return true;
    const needle = item.sessionId.toLowerCase();
    const entries = readdirSync(this.storeIdentity, { withFileTypes: true, recursive: true });
    const files = entries.filter((entry) => entry.isFile() && entry.name.includes('.jsonl')
      && path.join(entry.parentPath, entry.name).toLowerCase().includes(needle));
    if (!files.length) return true;
    return files.some((entry) => {
      const file = statSync(path.join(entry.parentPath, entry.name), { throwIfNoEntry: false });
      return !file || Date.now() - file.mtimeMs < 10_000;
    });
  }

  protected async policy(): Promise<void> {
    // DSH policy is pinned at process start. The permission callback gates each escalation.
  }
}
