import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { endpointFor, readDiscovery, runtimeDirectory } from '../src/daemon/lifecycle.js';

assert.deepEqual(process.argv.slice(2), ['--slice', 'codex'], 'Use --slice codex');
const runtime = runtimeDirectory(mkdtempSync(path.join(tmpdir(), 'mhh-smoke-')));
const work = runtimeDirectory(path.join(runtime, 'work'));
writeFileSync(path.join(runtime, 'config.json'), JSON.stringify({
  allowed_roots: [work], idle_timeout_ms: 750,
}), { flag: 'wx' });
const shim = fileURLToPath(new URL('../src/mcp-shim/main.js', import.meta.url));
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [shim, '--caller', 'agy', '--runtime', runtime],
  stderr: 'inherit',
  env: Object.fromEntries(['MHH_CODEX_EXE', 'CODEX_HOME', 'PATH', 'Path'].flatMap((key) => {
    const value = process.env[key];
    return value ? [[key, value]] : [];
  })),
});
const client = new Client({ name: 'multi-harness-hub-smoke', version: '0.1.0' });

async function call(name: string, args: Record<string, unknown>, timeout = 25_000) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout });
  assert.ok('content' in result && Array.isArray(result.content));
  const text = result.content.find((content) => content.type === 'text');
  assert.ok(text);
  const output = JSON.parse(text.text);
  assert.ok(!output.error, output.error?.message);
  return output;
}

try {
  await client.connect(transport);
  const listed = await client.listTools();
  assert.ok(listed.tools.some(({ name }) => name === 'hub_send'));
  const discovered = await call('hub_list_harnesses', { include_models_for: 'codex' });
  const codex = discovered.harnesses.find((entry: { harness: string }) => entry.harness === 'codex');
  assert.equal(codex.capabilities.readOnlyStrength, 'enforced');
  assert.ok(codex.models.some((entry: { model: string }) => entry.model === 'gpt-6.2-sol'));
  const session = await call('hub_open_session', { harness: 'codex', working_dir: work, model: 'gpt-6.2-sol' });
  assert.ok(session.hub_session_id && session.native_session_id);
  const reply = await call('hub_send', { session_ids: [session.hub_session_id], prompt: 'Reply with exactly one word: PONG' }, 105_000);
  assert.equal(reply.status, 'completed');
  assert.equal(reply.text.trim(), 'PONG');
  console.log('Codex read-only MCP slice returned PONG');
} finally {
  await client.close();
  const discovery = readDiscovery(runtime, endpointFor(runtime));
  if (discovery) {
    const deadline = Date.now() + 7_000;
    while (true) {
      try {
        process.kill(discovery.pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        break;
      }
      if (Date.now() >= deadline) throw new Error('Temporary Daemon did not exit');
      await delay(50);
    }
  }
  rmSync(runtime, { recursive: true, force: true });
}
