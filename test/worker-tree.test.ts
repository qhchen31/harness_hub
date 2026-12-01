import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ControlClient } from '../src/daemon/control.js';
import { endpointFor, readDiscovery, runtimeDirectory } from '../src/daemon/lifecycle.js';
import { platform } from '../src/platform/index.js';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    return false;
  }
}

test('kernel denies a marker-free nested MCP and kills its worker tree on Daemon crash', { timeout: 20_000 }, async () => {
  const directory = runtimeDirectory(mkdtempSync(path.join(tmpdir(), 'mhh-job-')));
  const script = fileURLToPath(new URL('./fixtures/process-tree.js', import.meta.url));
  const linux = process.platform === 'linux';
  const daemon = linux ? undefined : spawn(process.execPath, [script, 'daemon', directory], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
  });
  const ended = daemon && once(daemon, 'exit');
  const log = path.join(directory, 'fixture.log');
  let output = '';
  daemon?.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
  let daemonPid = daemon?.pid;
  try {
    if (linux) await platform.spawnDetached(script, ['daemon', directory], directory);
    for (let attempt = 0; attempt < 160; attempt++) {
      if (linux && existsSync(log)) output = readFileSync(log, 'utf8');
      if (output.includes('"tokenDenied":true') && (!linux || output.includes('"independent":'))) break;
      if (daemon) assert.equal(daemon.exitCode, null);
      await delay(40);
    }
    assert.match(output, /"kernelGuard":true/);
    assert.match(output, /"tools":\[\]/);
    assert.match(output, /"tokenDenied":true/);
    const ids = /"parent":(\d+),"grandchild":(\d+)/.exec(output);
    assert.ok(ids, output);
    const pids = ids.slice(1).map(Number);
    assert.ok(pids.every(alive));
    const info = readDiscovery(directory, endpointFor(directory));
    assert.ok(info);
    daemonPid = info.pid;
    const host = await ControlClient.connect(info, { caller: 'codex' });
    assert.ok(host instanceof ControlClient);
    if (linux) {
      const independent = /"independent":(\d+)/.exec(output);
      assert.ok(independent);
      assert.equal(await host.call('stop-fixture-worker', {}), 'stopped');
      for (let attempt = 0; attempt < 100 && pids.some(alive); attempt++) await delay(20);
      assert.ok(pids.every((pid) => !alive(pid)), 'Cancelled subtree exited, including its detached descendant');
      const other = Number(independent[1]);
      assert.ok(alive(other), 'Independent slot remained alive');
      pids.push(other);
    }
    host.close();
    if (daemon) daemon.kill('SIGKILL');
    else process.kill(daemonPid, 'SIGKILL');
    await ended;
    for (let attempt = 0; attempt < 100 && pids.some(alive); attempt++) await delay(20);
    assert.ok(pids.every((pid) => !alive(pid)), 'No worker or grandchild survived');
  } finally {
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) daemon.kill('SIGKILL');
    daemonPid ??= readDiscovery(directory, endpointFor(directory))?.pid;
    if (linux && daemonPid && alive(daemonPid)) process.kill(daemonPid, 'SIGKILL');
    await ended;
    rmSync(directory, { recursive: true, force: true });
  }
});
