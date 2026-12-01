import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { connectMode1 } from '../src/daemon/control.js';
import { endpointFor, readDiscovery, runtimeDirectory } from '../src/daemon/lifecycle.js';
import { HubStore } from '../src/daemon/store.js';
import { harnesses } from '../src/adapters/registry.js';

const visual = process.argv.slice(2).includes('--visual');
const runtime = runtimeDirectory(mkdtempSync(path.join(tmpdir(), 'mhh-panel-')));
const work = runtimeDirectory(path.join(runtime, 'work'));
const hubId = randomUUID();
const nativeId = randomUUID();
const prompt = '<b>literal fixture markup</b>';
writeFileSync(path.join(runtime, 'config.json'), JSON.stringify({
  allowed_roots: [work], idle_timeout_ms: 750, max_permission: 'manual-approval', web_port: 0,
}));

const store = new HubStore(path.join(runtime, 'hub.db'));
try {
  store.recordConversation({
    taskId: randomUUID(), hubId, callerHarness: 'agy', harness: 'codex', model: 'sol', nativeId,
    cwd: work, prompt, reply: 'PONG', status: 'completed', started: Date.now(), elapsed: 42,
  });
} finally {
  store.db.close();
}

const peer = await connectMode1(runtime, { caller: 'codex' });
assert.notEqual(peer, 'nested');
if (peer === 'nested') throw new Error('Expected a desktop test client');
const cli = fileURLToPath(new URL('../src/daemon/web-token.js', import.meta.url));
function newCode() {
  const output = execFileSync(process.execPath, [cli, '--runtime', runtime], { encoding: 'utf8', windowsHide: true });
  const [origin, token] = output.trim().split(/\r?\n/);
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(token, /^[A-Za-z0-9_-]+$/);
  return { origin, token };
}

const fetchMetadata = {
  'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'same-origin', 'Sec-Fetch-Dest': 'empty',
};
try {
  const { origin, token } = newCode();
  const login = await fetch(`${origin}/login`, {
    method: 'POST', mode: 'same-origin', headers: { ...fetchMetadata, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('Set-Cookie')?.split(';')[0];
  assert.ok(cookie);
  const query = (route: string) => fetch(`${origin}${route}`, {
    mode: 'same-origin', headers: { ...fetchMetadata, Cookie: cookie },
  });
  const status = await query('/api/status');
  assert.equal(status.status, 200);
  const summary = await status.json() as { harnesses: { harness: string }[] };
  assert.deepEqual(summary.harnesses.map(({ harness }) => harness).sort(), [...harnesses].sort());
  const conversations = await query(`/api/conversations?session=${hubId}`);
  assert.equal(conversations.status, 200);
  const feed = await conversations.json() as { conversations: { prompt: string; reply: string; recovery: Record<string, string> }[] };
  const row = feed.conversations[0];
  assert.equal(row.prompt, prompt);
  assert.equal(row.reply, 'PONG');
  assert.equal(row.recovery.native_id, nativeId);
  assert.equal(row.recovery.cwd, work);
  assert.match(row.recovery.command, /^codex resume --cd /);
  for (const format of ['jsonl', 'md']) {
    const archive = await query(`/api/export?format=${format}&session=${hubId}`);
    assert.equal(archive.status, 200);
    const filename = archive.headers.get('Content-Disposition');
    assert.match(filename ?? '', /^attachment; filename="mhh-log-\d+-[a-f0-9]+\.(jsonl|md)"$/);
    const body = await archive.text();
    assert.ok(body.includes(prompt) && body.includes('PONG') && !body.includes(token) && !body.includes(cookie));
    if (format === 'jsonl') assert.equal(JSON.parse(body).native_id, nativeId);
    else assert.match(body, /^### Reply$/m);
  }
  console.log('Phase 2 HTTP smoke passed: CLI login, status, text feed, recovery, JSONL and Markdown');
  if (visual) {
    const code = newCode().token;
    const clipboard = process.platform === 'win32'
      ? [['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', 'Set-Clipboard -Value ([Console]::In.ReadToEnd())']]
      : [['wl-copy'], ['xclip', '-selection', 'clipboard']];
    const copied = clipboard.some(([command, ...args]) => spawnSync(command, args, {
      input: code, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'], timeout: 2_000,
    }).status === 0);
    console.log(`Visual check: ${origin} (fixture login code ${copied ? 'is on the clipboard' : code}; press Enter here when finished)`);
    const finish = new AbortController();
    process.stdin.resume();
    process.stdin.once('data', () => finish.abort());
    await delay(240_000, undefined, { signal: finish.signal }).catch(() => {});
    process.stdin.pause();
  }
} finally {
  peer.close();
  const discovery = readDiscovery(runtime, endpointFor(runtime));
  if (discovery) {
    const deadline = Date.now() + 8_000;
    while (true) {
      try {
        process.kill(discovery.pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        break;
      }
      if (Date.now() >= deadline) throw new Error('Temporary Daemon did not idle-exit');
      await delay(50);
    }
  }
  rmSync(runtime, { recursive: true, force: true });
}
