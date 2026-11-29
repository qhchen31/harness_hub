import { readFileSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parse, stringify } from 'yaml';

// Call only after winning the runtime directory's exclusive daemon listener.
export function removeOrphanedDshPatches(runtime: string): void {
  for (const entry of readdirSync(runtime, { withFileTypes: true })) {
    if (!entry.isFile() || !/^dsh-acp-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\.yml$/i.test(entry.name)) continue;
    try {
      rmSync(path.join(runtime, entry.name), { force: true });
    } catch {
      console.error('Could not remove an orphaned DSH patch');
    }
  }
}

export function desktopPatch(home: string, writable: boolean, workspace: string): string {
  const document: unknown = parse(readFileSync(path.join(home, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8'));
  if (!Array.isArray(document)) throw new Error('DSH Desktop patch is not an entry list');
  const providers = document.filter((entry: { id?: string }) => entry?.id === 'llm-pi-ai');
  if (providers.length !== 1) throw new Error('Expected one DSH llm-pi-ai entry');
  const entries = [...providers];
  if (writable) {
    entries.push({ id: 'approval', name: '@deepseek-ai/dsh-user-approval', config: { policy: 'ask' } });
    // The packaged write tool requests approval only for a wider per-call mode.
    // Start at read-only so a workspace write must use that approval path.
    entries.push({
      id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy',
      config: { mode: 'read-only', workspaceRoot: workspace },
    });
  }
  return stringify(entries);
}
