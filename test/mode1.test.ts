import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ControlClient } from '../src/daemon/control.js';
import { endpointFor, Lifecycle, readDiscovery, runtimeDirectory } from '../src/daemon/lifecycle.js';

test('two independent Daemons race for one instance, reject a stale generation and elect a successor', { timeout: 20_000 }, async () => {
  const directory = runtimeDirectory(mkdtempSync(path.join(tmpdir(), 'mhh-mode1-')));
  const endpoint = endpointFor(directory);
  const daemon = fileURLToPath(new URL('../src/daemon/main.js', import.meta.url));
  const children = [0, 1].map(() => spawn(process.execPath, [daemon, '--runtime', directory], {
    detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'],
  }));
  const waitForDiscovery = async (previous?: string) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const info = readDiscovery(directory, endpoint);
      if (info && info.generation !== previous) return info;
      await delay(30);
    }
    throw new Error('No new discovery generation');
  };
  try {
    const first = await waitForDiscovery();
    const winner = children.find((child) => child.pid === first.pid);
    const loser = children.find((child) => child !== winner);
    assert.ok(winner && loser);
    if (loser.exitCode === null) await once(loser, 'exit');
    assert.equal(loser.exitCode, 0);
    assert.equal(await ControlClient.connect({ ...first, generation: 'old' }, { caller: 'agy' }), 'stale');
    const shim = await ControlClient.connect(first, { caller: 'agy' });
    assert.ok(shim instanceof ControlClient, String(shim));
    shim.close();
    const secondShim = await ControlClient.connect(first, { caller: 'codex' });
    assert.ok(secondShim instanceof ControlClient);
    secondShim.close();
    winner.kill();
    await once(winner, 'exit');
    const successor = spawn(process.execPath, [daemon, '--runtime', directory], { stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true });
    children.push(successor);
    const second = await waitForDiscovery(first.generation);
    const reconnected = await ControlClient.connect(second, { caller: 'agy' });
    assert.ok(reconnected instanceof ControlClient);
    reconnected.close();
  } finally {
    await Promise.all(children.filter((child) => child.exitCode === null && child.signalCode === null).map(async (child) => {
      const ended = once(child, 'exit');
      child.kill();
      await ended;
    }));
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
