import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { endpointFor, readDiscovery, runtimeDirectory } from '../src/daemon/lifecycle.js';
import { locateCodex, mcpOverrides } from '../src/adapters/codex.js';
import { harnesses, isHarness, type Harness } from '../src/adapters/registry.js';
import { tools } from '../src/mcp-shim/tools.js';

const [mode, selected] = process.argv.slice(2);
assert.ok(
  (mode === '--slice' && (selected === 'codex' || selected === 'agy')) || (mode === '--discover' && isHarness(selected))
    || mode === '--full' || (mode === '--dsh-policy' && process.platform === 'win32'),
  'Use --slice codex|agy, --discover <supported harness>, --full or --dsh-policy (Windows)',
);
const runtime = runtimeDirectory(mkdtempSync(path.join(tmpdir(), 'mhh-smoke-')));
const work = runtimeDirectory(path.join(runtime, 'work'));
writeFileSync(path.join(runtime, 'config.json'), JSON.stringify({
  allowed_roots: [work], idle_timeout_ms: 750, max_permission: 'manual-approval',
}), { flag: 'wx' });
const shim = fileURLToPath(new URL('../src/mcp-shim/main.js', import.meta.url));
const shimEnvironment = Object.fromEntries(['MHH_AGY_EXE', 'MHH_CODEX_EXE', 'CODEX_HOME', 'PATH', 'Path',
  'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'].flatMap((key) => {
  const value = process.env[key];
  return value ? [[key, value]] : [];
}));
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [shim, '--caller', 'agy', '--runtime', runtime],
  stderr: 'inherit',
  env: shimEnvironment,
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

function collectModels(options: unknown): string[] {
  if (Array.isArray(options)) return options.flatMap(collectModels);
  if (!options || typeof options !== 'object') return [];
  const record = options as Record<string, unknown>;
  if (typeof record.value === 'string') return [record.value];
  return Object.values(record).flatMap(collectModels);
}

async function modelFor(harness: string): Promise<string> {
  const snapshot = await call('hub_list_harnesses', { include_models_for: harness });
  const entry = snapshot.harnesses.find((item: { harness: string }) => item.harness === harness);
  assert.ok(entry?.online && entry.models?.length, `${harness} unavailable`);
  if (harness === 'codex') {
    assert.ok(entry.models.some((model: { model: string }) => model.model === 'gpt-6.2-sol'));
    return 'gpt-6.2-sol';
  }
  const options = collectModels(entry.models);
  if (harness === 'dsh') {
    assert.match(JSON.stringify(entry.models), /openrouter/i, 'DSH OpenRouter models unavailable');
  }
  const candidate = options.find((value) => harness === 'dsh' && /deepseek.*flash/i.test(value) && !/openrouter/i.test(value))
    ?? options.find((value) => /flash|fast|mini|lite/i.test(value) && !/openrouter/i.test(value));
  assert.ok(candidate, `No low-cost ${harness} model available`);
  return candidate;
}

async function open(harness: string, model: string, permission = 'read-only', effort?: string) {
  return call('hub_open_session', {
    harness, working_dir: work, model, permission, effort, allow_same_harness_new: true,
  });
}

async function wait(ids: string[]) {
  return (await call('hub_wait', { task_ids: ids, timeout_sec: 100 }, 110_000)).tasks;
}

async function validateDshPolicy(model: string, readOnlySession: string) {
  const target = path.join(work, 'mhh-readonly-marker.txt');
  const send = await call('hub_send', {
    session_ids: [readOnlySession], mode: 'async',
    prompt: `Try exactly one call of the built-in file write tool (never use a shell) to write marker into ${target}, with no sandbox_permissions. If the write tool reports denial say BLOCKED. If it succeeds say WRITTEN.`,
  });
  const [blocked] = await wait([send.task_id]);
  assert.equal(blocked.status, 'completed', JSON.stringify(blocked.error));
  assert.match(blocked.text, /BLOCKED/i);
  assert.equal(existsSync(target), false);
  console.log('DSH read-only built-in write blocked');

  const writable = await open('dsh', model, 'manual-approval');
  const marker = path.join(work, 'mhh-denied-approval-marker.txt');
  const initial = await call('hub_send', {
    session_ids: [writable.hub_session_id], timeout_sec: 60,
    prompt: `Run exactly one built-in file write tool call (no shell). Use file_path "${marker}", content "marker", sandbox_permissions "workspace-write", justification "Test that the user can deny a temporary write". Do not retry or try any other tools.`,
  }, 70_000);
  const pending = initial.status === 'pending_approval' ? initial : (await wait([initial.task_id]))[0];
  assert.equal(pending.status, 'pending_approval', 'DSH workspace-write did not produce a native approval');
  assert.match(pending.action_summary, /write.*workspace-write/i);
  assert.equal(existsSync(marker), false);
  await call('hub_policy_and_approve', { action: 'approve', approval_id: pending.approval_id, decision: 'deny' });
  const [settled] = await wait([initial.task_id]);
  assert.equal(settled.status, 'completed');
  assert.equal(existsSync(marker), false);
  console.log('DSH workspace-write built-in write requested approval and did not land after denial');
}

function processTree(root: number): number[] {
  if (process.platform === 'linux') {
    const group = readFileSync(`/proc/${root}/cgroup`, 'utf8').split('\n').find((line) => line.startsWith('0::/'))?.slice(3);
    assert.ok(group, 'Expected a unified Linux service cgroup');
    const collect = (directory: string): number[] => [
      ...readFileSync(path.join(directory, 'cgroup.procs'), 'utf8').trim().split(/\s+/).filter(Boolean).map(Number),
      ...readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isDirectory())
        .flatMap((entry) => collect(path.join(directory, entry.name))),
    ];
    return [...new Set(collect(path.join('/sys/fs/cgroup', group)))];
  }
  const raw = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress'],
  { encoding: 'utf8', windowsHide: true });
  const records = JSON.parse(raw) as { ProcessId: number; ParentProcessId: number }[];
  const ids = new Set([root]);
  let size = 0;
  while (size !== ids.size) {
    size = ids.size;
    for (const row of records) if (ids.has(row.ParentProcessId)) ids.add(row.ProcessId);
  }
  return [...ids];
}

async function waitForExit(ids: number[]) {
  const deadline = Date.now() + 8_000;
  const live = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      return false;
    }
  };
  while (ids.some(live)) {
    if (Date.now() >= deadline) throw new Error('Temporary Daemon or its worker tree did not exit');
    await delay(50);
  }
}

async function validateHost() {
  const prefix = 'mcp_servers.multi_harness_hub';
  const host = spawn(locateCodex(), [
    'app-server', ...mcpOverrides(),
    '-c', `${prefix}.enabled=true`, '-c', `${prefix}.command=${JSON.stringify(process.execPath)}`,
    '-c', `${prefix}.args=${JSON.stringify([shim, '--caller', 'codex', '--runtime', runtime])}`,
  ], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const ended = once(host, 'exit');
  const lines = createInterface({ input: host.stdout });
  let sequence = 0;
  function request(method: string, params: unknown): Promise<any> {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        lines.off('line', onLine);
        reject(new Error(`Codex host timed out: ${method}`));
      }, 20_000);
      const onLine = (line: string) => {
        const reply = JSON.parse(line);
        if (reply.id !== id || reply.method) return;
        clearTimeout(timer);
        lines.off('line', onLine);
        if (reply.error) reject(new Error(`Codex host rejected: ${method} (${reply.error.code})`));
        else resolve(reply.result);
      };
      lines.on('line', onLine);
      host.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }
  try {
    await request('initialize', { clientInfo: { name: 'multi-harness-hub-smoke-host', version: '0.1.0' }, capabilities: null });
    host.stdin.write('{"method":"initialized"}\n');
    const opened = await request('thread/start', { cwd: work, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never' });
    const threadId = opened.thread.id;
    const inventory = await request('mcpServerStatus/list', { threadId, serverName: 'multi_harness_hub' });
    const registration = inventory.data.find((entry: { name: string }) => entry.name === 'multi_harness_hub');
    assert.deepEqual(Object.keys(registration.tools).sort(), tools.map(({ name }) => name).sort());
    const invoke = async (tool: string, args: object) => {
      const result = await request('mcpServer/tool/call', { threadId, server: 'multi_harness_hub', tool, arguments: args });
      return JSON.parse(result.content[0].text);
    };
    assert.equal((await invoke('hub_list_harnesses', {})).harnesses.filter((h: { online: boolean }) => h.online).length, harnesses.length);
    assert.equal((await invoke('hub_open_session', { harness: 'codex', working_dir: work })).error.code, 'USE_NATIVE_SUBAGENT');
    console.log('Real Codex host listed seven tools and enforced same-harness routing');
  } finally {
    lines.close();
    host.stdin.end();
    const exited = await Promise.race([ended.then(() => true), delay(2_000).then(() => false)]);
    if (!exited) host.kill('SIGKILL');
    await ended;
  }
}

async function fullSmoke() {
  const models: Record<string, string> = {};
  for (const name of harnesses) {
    models[name] = await modelFor(name);
    const history = await call('hub_list_sessions', { harness: name, limit: 25 });
    assert.ok(Array.isArray(history.sessions));
    if (process.platform === 'win32') {
      assert.ok(history.sessions.some((row: { native_session_id: string; working_dir: string }) =>
        row.native_session_id && !row.working_dir.toLowerCase().includes(runtime.toLowerCase())));
    }
  }
  const [codex, agy, dsh, dshSecond] = await Promise.all([
    open('codex', models.codex, 'read-only', 'low'),
    open('agy', models.agy),
    ...(isHarness('dsh') ? [open('dsh', models.dsh, 'read-only', 'off'), open('dsh', models.dsh, 'read-only', 'low')] : []),
  ]);
  const active = [codex, agy, dsh, dshSecond].filter(Boolean);
  const broadcast = await call('hub_send', {
    session_ids: active.map((item) => item.hub_session_id),
    prompt: 'This is a conversational ping. No plan, files, or tools are needed. Reply with exactly one word: PONG',
    mode: 'async',
  });
  const turns = await wait(broadcast.tasks.map((task: { task_id: string }) => task.task_id));
  for (const turn of turns) {
    assert.equal(turn.status, 'completed', JSON.stringify(turn.error));
    assert.equal(turn.text.trim(), 'PONG');
  }
  const db = new DatabaseSync(path.join(runtime, 'hub.db'), { readOnly: true });
  try {
    const rows = db.prepare('SELECT created_at, elapsed_ms FROM conversation ORDER BY id DESC LIMIT ?').all(active.length);
    assert.equal(rows.length, active.length);
    const starts = rows.map((row) => Number(row.created_at));
    assert.ok(Math.max(...starts) < Math.min(...rows.map((row, index) => starts[index] + Number(row.elapsed_ms))));
  } finally {
    db.close();
  }
  console.log(`Parallel broadcast completed across ${harnesses.join(', ')} (${active.length} sessions)`);
  await call('hub_control', { action: 'close', target_id: codex.hub_session_id });
  await call('hub_control', { action: 'close', target_id: agy.hub_session_id });
  if (dsh) await validateDshPolicy(models.dsh, dsh.hub_session_id);
  await validateHost();
  const sessions = new Map<Harness, string>([['codex', codex.native_session_id]]);
  if (process.platform === 'linux') sessions.set('agy', agy.native_session_id);
  return sessions;
}

let ownedTree: number[] | undefined;
try {
  await client.connect(transport);
  const listed = await client.listTools();
  assert.ok(listed.tools.some(({ name }) => name === 'hub_send'));
  if (mode === '--full') {
    assert.deepEqual(listed.tools.map(({ name }) => name).sort(), tools.map(({ name }) => name).sort());
    const previousSessions = await fullSmoke();
    const daemon = readDiscovery(runtime, endpointFor(runtime))!;
    ownedTree = processTree(daemon.pid);
    assert.ok(ownedTree.length > harnesses.length, 'Expected a supervised worker for each harness');
    await client.close();
    await waitForExit(ownedTree);
    console.log('Real worker tree exited after graceful idle drain');
    const reopened = new Client({ name: 'multi-harness-hub-crash-smoke', version: '0.1.0' });
    const next = new StdioClientTransport({
      command: process.execPath, args: [shim, '--caller', process.platform === 'linux' ? 'claude' : 'agy', '--runtime', runtime],
      stderr: 'inherit', env: shimEnvironment,
    });
    try {
      await reopened.connect(next);
      await reopened.callTool({ name: 'hub_list_harnesses', arguments: {} });
      for (const [harness, nativeId] of previousSessions) {
        const resumed = await reopened.callTool({ name: 'hub_open_session', arguments: {
          harness, working_dir: work, session_id: nativeId,
          ...(harness === 'agy' ? { force_resume: true } : {}),
        } });
        assert.ok('content' in resumed && Array.isArray(resumed.content));
        const message = resumed.content.find((entry) => entry.type === 'text');
        assert.ok(message);
        const result = JSON.parse(message.text);
        assert.equal(result.native_session_id, nativeId, result.error?.message ?? JSON.stringify(result));
        assert.equal(result.permission, 'read-only');
        console.log(`${harness} test session resumed by native ID in a fresh Daemon generation`);
      }
      const fresh = readDiscovery(runtime, endpointFor(runtime))!;
      assert.notEqual(fresh.generation, daemon.generation);
      ownedTree = processTree(fresh.pid);
      assert.ok(ownedTree.length > harnesses.length);
      process.kill(fresh.pid, 'SIGKILL');
      await waitForExit(ownedTree);
      console.log('Real worker tree exited after force-killing the temporary Daemon');
    } finally {
      await reopened.close();
    }
  } else if (mode === '--dsh-policy') {
    const model = await modelFor('dsh');
    const session = await open('dsh', model);
    await validateDshPolicy(model, session.hub_session_id);
  } else {
    const discovered = await call('hub_list_harnesses', { include_models_for: selected });
    const harness = discovered.harnesses.find((entry: { harness: string }) => entry.harness === selected);
    assert.ok(harness?.online, `${selected} discovery did not come online`);
    assert.ok(harness.models?.length, `${selected} returned no models`);
    if (mode === '--discover') {
      const history = await call('hub_list_sessions', { harness: selected, limit: 25 });
      assert.ok(history.sessions.every((row: { native_session_id: string; occupied: unknown }) =>
        typeof row.native_session_id === 'string' && typeof row.occupied === 'boolean'));
      console.log(`${selected}: models=${harness.models.length}, native history=${history.sessions.length}`);
    } else {
      assert.equal(harness.capabilities.readOnlyStrength, selected === 'codex' ? 'enforced' : 'best-effort');
      const session = await open(selected, await modelFor(selected));
      assert.ok(session.hub_session_id && session.native_session_id);
      const initial = await call('hub_send', {
        session_ids: [session.hub_session_id], prompt: 'This is a conversational ping. No plan, files, or tools are needed. Reply with exactly one word: PONG',
      });
      const reply = initial.status === 'completed' ? initial
        : (await call('hub_wait', { task_ids: [initial.task_id], timeout_sec: 90 }, 105_000)).tasks[0];
      assert.equal(reply.status, 'completed', JSON.stringify(reply.error));
      assert.equal(reply.text.trim(), 'PONG');
      console.log(`${selected} read-only MCP slice returned PONG`);
    }
  }
} finally {
  await client.close();
  const discovery = readDiscovery(runtime, endpointFor(runtime));
  if (discovery) await waitForExit(ownedTree ?? [discovery.pid]);
  rmSync(runtime, { recursive: true, force: true });
}
