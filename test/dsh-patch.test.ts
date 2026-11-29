import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { desktopPatch } from '../src/adapters/dsh-patch.js';

test('DSH patch includes the specified provider entry and narrowly scoped writable-slot settings', () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'mhh-dsh-'));
  try {
    const profile = path.join(folder, 'profiles', 'desktop');
    mkdirSync(profile, { recursive: true });
    const file = path.join(profile, 'cordis.patch.yml');
    const content = '- id: llm-pi-ai\n  config:\n    provider: test\n- id: desktop-ui\n  config:\n    unused: true\n';
    writeFileSync(file, content);
    const credentialPath = path.join(folder, '.credentials.yaml');
    mkdirSync(credentialPath); // A mistaken read as a file fails the test.
    const readOnly = parse(desktopPatch(folder, false, folder));
    assert.deepEqual(readOnly, [{ id: 'llm-pi-ai', config: { provider: 'test' } }]);
    const writable = parse(desktopPatch(folder, true, folder));
    assert.deepEqual(writable.map((entry: { id: string }) => entry.id), ['llm-pi-ai', 'approval', 'sandbox-policy']);
    assert.equal(writable[1].config.policy, 'ask');
    assert.equal(writable[2].config.mode, 'read-only');
    assert.equal(readFileSync(file, 'utf8'), content);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
