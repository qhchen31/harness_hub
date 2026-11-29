import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parse, stringify } from 'yaml';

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
