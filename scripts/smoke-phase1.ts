import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { endpointFor, readDiscovery, runtimeDirectory } from '../src/daemon/lifecycle.js';

const [mode, selected] = process.argv.slice(2);
assert.ok(
  (mode === '--slice' && selected === 'codex') || (mode === '--discover' && ['codex', 'agy', 'dsh'].includes(selected)),
  'Use --slice codex or --discover <harness>',
);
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
  const discovered = await call('hub_list_harnesses', { include_models_for: selected });
  const harness = discovered.harnesses.find((entry: { harness: string }) => entry.harness === selected);
  assert.ok(harness?.online, `${selected} discovery did not come online`);
  assert.ok(harness.models?.length, `${selected} returned no models`);
  if (mode === '--discover') {
    const history = await call('hub_list_sessions', { harness: selected, limit: 25 });
    assert.ok(history.sessions.length > 0, `${selected} returned no native history`);
    assert.ok(history.sessions.every((row: { native_session_id: string; occupied: unknown }) =>
      typeof row.native_session_id === 'string' && typeof row.occupied === 'boolean'));
    console.log(`${selected}: models=${harness.models.length}, native history=${history.sessions.length}`);
  } else {
    assert.equal(harness.capabilities.readOnlyStrength, 'enforced');
    assert.ok(harness.models.some((entry: { model: string }) => entry.model === 'gpt-6.2-sol'));
    const session = await call('hub_open_session', { harness: 'codex', working_dir: work, model: 'gpt-6.2-sol' });
    assert.ok(session.hub_session_id && session.native_session_id);
    const initial = await call('hub_send', { session_ids: [session.hub_session_id], prompt: 'Reply with exactly one word: PONG' });
    const reply = initial.status === 'completed' ? initial
      : (await call('hub_wait', { task_ids: [initial.task_id], timeout_sec: 90 }, 105_000)).tasks[0];
    assert.equal(reply.status, 'completed');
    assert.equal(reply.text.trim(), 'PONG');
    console.log('Codex read-only MCP slice returned PONG');
  }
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
