import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ControlClient } from '../src/daemon/control.js';
import { endpointFor, Lifecycle, readDiscovery, runtimeDirectory } from '../src/daemon/lifecycle.js';
import { platform } from '../src/platform/index.js';

test('two independent Daemons race for one instance, reject a stale generation and elect a successor', { timeout: 20_000 }, async () => {
  const directory = runtimeDirectory(mkdtempSync(path.join(tmpdir(), 'mhh-mode1-')));
  const orphan = path.join(directory, 'dsh-acp-741288d9-8a67-4fa0-89aa-9c03041e1625.yml');
  if (process.platform === 'win32') writeFileSync(orphan, 'old temporary patch');
  const endpoint = endpointFor(directory);
  const daemon = fileURLToPath(new URL('../src/daemon/main.js', import.meta.url));
  const children = process.platform === 'linux' ? [] : [0, 1].map(() => spawn(process.execPath, [daemon, '--runtime', directory], {
    detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'],
  }));
  const shimPath = fileURLToPath(new URL('../src/mcp-shim/main.js', import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath, args: [shimPath, '--runtime', directory, '--caller', 'agy'], stderr: 'inherit',
  });
  const host = new Client({ name: 'reconnection-fixture', version: '1' });
  const waitForDiscovery = async (previous?: string) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const info = readDiscovery(directory, endpoint);
      if (info && info.generation !== previous) return info;
      await delay(30);
    }
    throw new Error('No new discovery generation');
  };
  try {
    if (process.platform === 'linux') {
      await Promise.all([0, 1].map(() => platform.spawnDetached(daemon, ['--runtime', directory], directory)));
    }
    const first = await waitForDiscovery();
    assert.equal(existsSync(orphan), false);
    const winner = children.find((child) => child.pid === first.pid);
    const loser = children.find((child) => child !== winner);
    if (process.platform === 'linux') {
      assert.equal(await platform.listenExclusive(endpoint, () => assert.fail(), assert.fail), undefined);
      assert.notEqual(endpoint, endpointFor(directory.toUpperCase()));
    } else {
      assert.ok(winner && loser);
      if (loser.exitCode === null) await once(loser, 'exit');
      assert.equal(loser.exitCode, 0);
    }
    assert.equal(await ControlClient.connect({ ...first, generation: 'old' }, { caller: 'agy' }), 'stale');
    const shim = await ControlClient.connect(first, { caller: 'agy' });
    assert.ok(shim instanceof ControlClient, String(shim));
    shim.close();
    const secondShim = await ControlClient.connect(first, { caller: 'codex' });
    assert.ok(secondShim instanceof ControlClient);
    secondShim.close();
    await host.connect(transport);
    const shimPid = transport.pid;
    const probe = async () => {
      const result = await host.callTool({ name: 'hub_list_sessions', arguments: { harness: 'invalid' } });
      assert.ok('content' in result && Array.isArray(result.content));
      const message = result.content.find((part) => part.type === 'text');
      assert.ok(message);
      return JSON.parse(message.text).error.code;
    };
    assert.equal(await probe(), 'INVALID_REQUEST');
    if (winner) {
      winner.kill();
      await once(winner, 'exit');
    } else {
      process.kill(first.pid, 'SIGKILL');
      for (let attempt = 0; attempt < 100 && existsSync(`/proc/${first.pid}`); attempt++) await delay(20);
    }
    const code = await probe();
    assert.equal(code === 'WORKER_LOST' ? await probe() : code, 'INVALID_REQUEST');
    assert.equal(transport.pid, shimPid);
    const second = await waitForDiscovery(first.generation);
    const reconnected = await ControlClient.connect(second, { caller: 'agy' });
    assert.ok(reconnected instanceof ControlClient);
    reconnected.close();
  } finally {
    await host.close();
    await Promise.all(children.filter((child) => child.exitCode === null && child.signalCode === null).map(async (child) => {
      const ended = once(child, 'exit');
      child.kill();
      await ended;
    }));
    const successor = readDiscovery(directory, endpoint);
    if (successor && !children.some((child) => child.pid === successor.pid)) {
      try {
        process.kill(successor.pid);
        await delay(200);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('expired shim lease and no work are required before the atomic draining transition', () => {
  let now = 0;
  const lifecycle = new Lifecycle(50, () => now);
  const connection = {};
  assert.ok(lifecycle.attach(connection));
  now = 9_999;
  assert.equal(lifecycle.tick(false, () => assert.fail()), false);
  now++;
  const expired: object[] = [];
  assert.equal(lifecycle.tick(true, (peer) => expired.push(peer)), false);
  assert.deepEqual(expired, [connection]);
  assert.equal(lifecycle.heartbeat(connection), false);
  now = 20_000;
  assert.equal(lifecycle.tick(false, () => assert.fail()), false);
  now += 49;
  assert.ok(lifecycle.attach({}));
  assert.equal(lifecycle.tick(false, () => assert.fail()), false);
  now += 10_000;
  assert.equal(lifecycle.tick(false, () => {}), false);
  now += 50;
  assert.equal(lifecycle.tick(false, () => assert.fail()), true);
  assert.equal(lifecycle.attach({}), false);
  assert.equal(lifecycle.state, 'DRAINING');
});
