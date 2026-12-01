import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { acceptControl, requestWebToken } from '../src/daemon/control.js';
import { endpointFor, Lifecycle, publishDiscovery, runtimeDirectory } from '../src/daemon/lifecycle.js';
import { HubStore } from '../src/daemon/store.js';
import { platform } from '../src/platform/index.js';
import { formatExport, removeExpiredExports, retentionMs, startWeb, type Conversation } from '../src/web/server.js';

type Reply = { status: number; headers: IncomingHttpHeaders; body: string };

function http(base: string, route: string, options: {
  method?: string; headers?: OutgoingHttpHeaders; body?: object;
} = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = options.body ? JSON.stringify(options.body) : undefined;
    const req = request(new URL(route, base), {
      method: options.method, headers: {
        'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'same-origin', 'Sec-Fetch-Dest': 'empty',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...options.headers,
      },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(payload);
  });
}

test('web-auth uses local peer credentials, exact hosts and same-origin one-shot exchange', { timeout: 10_000 }, async () => {
  const directory = runtimeDirectory(mkdtempSync(path.join(tmpdir(), 'mhh-web-')));
  const jobs = process.platform === 'win32' ? platform.createSupervisor() : undefined;
  let time = Date.now();
  const surface = await startWeb({
    port: 0, exportDirectory: path.join(directory, 'exports'), now: () => time,
    status: () => ({ harnesses: [], sessions: [] }), conversations: () => [], recovery: () => undefined,
  });
  const endpoint = endpointFor(directory);
  const discovery = publishDiscovery(directory, endpoint);
  const lifecycle = new Lifecycle(250);
  const listener = await platform.listenExclusive(endpoint, (stream) => {
    acceptControl(stream, discovery, lifecycle, {
      classify: (pid) => jobs?.classify(pid) ?? (pid === process.pid ? 'host' : 'denied'), issueWebToken: () => surface.issue(),
    });
  }, (error) => { throw error; });
  assert.ok(listener);
  try {
    const first = await requestWebToken(directory);
    assert.equal(lifecycle.leases.size, 0);
    const second = await requestWebToken(directory);
    const base = second.url;
    const port = new URL(base).port;
    assert.ok(Number(port) >= 49_152, 'automatic ports are in the browser-safe range');
    const login = (code: string, route = '/login', headers: OutgoingHttpHeaders = {}) =>
      http(base, route, { method: 'POST', headers: { Origin: base, ...headers }, body: { token: code } });
    const poison = await http(base, '/', { headers: { Host: `rebound.invalid:${port}`, 'X-Forwarded-Host': `127.0.0.1:${port}` } });
    assert.equal(poison.status, 403);
    assert.match(String(poison.headers['content-security-policy']), /frame-ancestors 'none'/);
    assert.equal(poison.headers['cache-control'], 'no-store');
    const page = await http(base, '/', { headers: {
      'Sec-Fetch-Site': 'none', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document',
    } });
    assert.equal(page.status, 200);
    assert.match(page.body, /autocomplete="one-time-code"/);
    assert.doesNotMatch(page.body, /type="password"/);
    assert.equal((await http(base, '/api/status')).status, 401);
    assert.equal((await http(base, '/login')).status, 405);
    assert.equal((await login(second.token, '/login?code=supplied-in-url')).status, 403);
    const cross = await login(second.token, '/login', { Origin: 'https://untrusted.invalid', 'Sec-Fetch-Site': 'cross-site' });
    assert.equal(cross.status, 403);
    assert.equal(cross.headers['access-control-allow-origin'], undefined);
    assert.equal((await http(base, '/login', { method: 'OPTIONS', headers: { Origin: base } })).status, 405);
    assert.equal((await login(second.token, '/login', { 'Sec-Fetch-Site': 'same-site' })).status, 403);
    assert.equal((await login(first.token)).status, 401);

    if (jobs) {
      const cli = fileURLToPath(new URL('../src/daemon/web-token.js', import.meta.url));
      const nested = jobs.spawn(process.execPath, [cli, '--runtime', directory]);
      let leaked = '';
      nested.stdout.setEncoding('utf8').on('data', (chunk: string) => { leaked += chunk; });
      for (let attempt = 0; attempt < 50 && !nested.exited; attempt++) await delay(30);
      assert.equal(nested.exited, true);
      assert.equal(leaked, '');
    }
    const accepted = await login(second.token);
    assert.equal(accepted.status, 200);
    const auth = accepted.headers['set-cookie']![0];
    assert.match(auth, /HttpOnly; SameSite=Strict/);
    assert.doesNotMatch(auth, /Domain=/);
    const Cookie = auth.split(';')[0];
    assert.equal((await http(base, '/api/status', { headers: { Cookie } })).status, 200);
    assert.equal((await http(base, '/api/status', { headers: { Host: `localhost:${port}`, Cookie } })).status, 401);
    assert.equal((await http(base, '/api/control', { method: 'POST', headers: { Cookie }, body: {} })).status, 405);
    assert.equal((await login(second.token)).status, 401);
    const expired = await requestWebToken(directory);
    time += 5 * 60 * 1000;
    assert.equal((await login(expired.token)).status, 401);
    const local = await requestWebToken(directory);
    assert.equal((await login(local.token, '/login', { Host: `localhost:${port}`, Origin: `http://localhost:${port}` })).status, 200);
    lifecycle.state = 'DRAINING';
    await assert.rejects(requestWebToken(directory), /draining/);
  } finally {
    await jobs?.stopAll();
    listener.close();
    surface.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

function sample(id: number, data = '<b>plain content</b>'): Conversation {
  return {
    id, task_id: 'task', hub_id: 'session', caller_harness: 'agy', harness: 'codex', model: 'sol',
    native_id: 'native', cwd: 'C:\\temporary', prompt: data, reply: 'PONG',
    status: 'completed', created_at: 1_800_000_000_000, elapsed_ms: 42,
  };
}

test('export-limit keeps full records within count and UTF-8 byte limits', () => {
  const rows = Array.from({ length: 1001 }, (_, index) => sample(index));
  for (const format of ['jsonl', 'md'] as const) {
    const capped = formatExport(rows, format);
    assert.equal(capped.truncated, true);
    const decoded = capped.body.toString('utf8');
    if (format === 'jsonl') {
      const records = decoded.trimEnd().split('\n').map((line) => JSON.parse(line));
      assert.equal(records.length, 1_000);
      assert.equal(records.at(-1).id, 999);
    } else {
      assert.equal(decoded.match(/^## /gm)?.length, 1_000);
      assert.match(decoded, /^    <b>plain content<\/b>$/m);
    }
    const big = formatExport([sample(1, '审'.repeat(450_000)), sample(2, '审'.repeat(450_000))], format);
    assert.equal(big.truncated, true);
    assert.ok(big.body.length <= 2 * 1024 * 1024);
    assert.equal(big.body.toString('utf8').includes('�'), false);
  }
});

test('retention deletes only older Hub conversations and generated exports', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'mhh-retention-'));
  const store = new HubStore(':memory:');
  try {
    const cutoff = 1_800_000_000_000 - retentionMs;
    const exports = path.join(directory, 'exports');
    const away = path.join(directory, 'outside');
    mkdirSync(exports);
    mkdirSync(away);
    for (const time of [cutoff - 1, cutoff, cutoff + 1]) {
      store.recordConversation({
        taskId: String(time), hubId: 'session', harness: 'codex', nativeId: 'native', cwd: 'C:\\temp',
        prompt: 'prompt', reply: 'reply', status: 'completed', started: time, elapsed: 5,
      });
      writeFileSync(path.join(exports, `mhh-log-${time}-123456abcdef.md`), 'contents');
    }
    store.saveSession({ hubId: 'session', harness: 'codex', store: 'fixture', nativeId: 'native', alias: 'alias' });
    const external = path.join(away, `mhh-log-${cutoff - 1}-ff123456abcd.jsonl`);
    writeFileSync(external, 'outside marker');
    symlinkSync(away, path.join(exports, `mhh-log-${cutoff - 1}-012345abcdef.jsonl`), 'junction');
    writeFileSync(path.join(exports, 'untouched.txt'), 'unrelated');
    store.pruneConversations(cutoff);
    removeExpiredExports(exports, cutoff);
    assert.deepEqual(store.conversations(5).map(({ created_at }) => created_at), [cutoff + 1, cutoff]);
    assert.equal(store.getAlias('codex', 'fixture', 'alias'), 'native');
    assert.equal(existsSync(path.join(exports, `mhh-log-${cutoff - 1}-123456abcdef.md`)), false);
    assert.equal(existsSync(path.join(exports, `mhh-log-${cutoff}-123456abcdef.md`)), true);
    assert.equal(existsSync(path.join(exports, 'untouched.txt')), true);
    assert.equal(existsSync(external), true);
  } finally {
    store.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
