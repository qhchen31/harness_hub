import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { historyCwd, resolveWorkingDir } from '../src/daemon/sessions.js';
import { HubStore } from '../src/daemon/store.js';

test('canonical paths reject links that escape allowed roots and respect native path identity', () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'mhh-path-'));
  try {
    const root = path.join(folder, 'root');
    const outside = path.join(folder, 'outside');
    mkdirSync(root);
    mkdirSync(outside);
    symlinkSync(outside, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    const identity = (directory: string) => process.platform === 'win32' ? directory.toLowerCase() : directory;
    assert.equal(identity(resolveWorkingDir(root, [root])), identity(root));
    const missing = path.join(folder, 'removed-drive');
    assert.equal(identity(resolveWorkingDir(root, [missing, root])), identity(root));
    assert.throws(() => resolveWorkingDir(root, [missing]), { code: 'POLICY_UNENFORCEABLE' });
    assert.throws(() => resolveWorkingDir(path.join(root, 'escape'), [root]), { code: 'POLICY_UNENFORCEABLE' });
    assert.throws(() => resolveWorkingDir('library\\path', [root]), { code: 'INVALID_REQUEST' });
    if (process.platform === 'win32') {
      assert.throws(() => resolveWorkingDir('\\\\unlisted\\share', [root]), { code: 'POLICY_UNENFORCEABLE' });
      assert.equal(historyCwd('agy', '/e%3A/University/%2520'), 'e:\\University\\%20');
    } else {
      const otherCase = path.join(folder, 'Root');
      const sibling = path.join(folder, 'root-other');
      mkdirSync(otherCase);
      mkdirSync(sibling);
      assert.throws(() => resolveWorkingDir(otherCase, [root]), { code: 'POLICY_UNENFORCEABLE' });
      assert.throws(() => resolveWorkingDir(sibling, [root]), { code: 'POLICY_UNENFORCEABLE' });
      assert.equal(historyCwd('agy', pathToFileURL(path.join(root, 'a space %')).href), path.join(root, 'a space %'));
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('request replay shares one dispatch and an interrupted reservation is never resent', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'mhh-idempotent-'));
  const file = path.join(folder, 'hub.db');
  let store = new HubStore(file);
  try {
    let dispatches = 0;
    const dispatch = async () => ({ native: ++dispatches });
    for (const method of ['hub_open_session', 'hub_send']) {
      const [a, b] = await Promise.all([
        store.once(method, 'repeat', { cwd: 'one', model: 'two' }, dispatch),
        store.once(method, 'repeat', { model: 'two', cwd: 'one' }, dispatch),
      ]);
      assert.deepEqual(a, b);
      assert.deepEqual(a, await store.once(method, 'repeat', { cwd: 'one', model: 'two' }, dispatch));
      await assert.rejects(store.once(method, 'repeat', { cwd: 'other' }, dispatch), { code: 'INVALID_REQUEST' });
    }
    assert.equal(dispatches, 2);
    void store.once('hub_send', 'unknown', {}, async () => new Promise(() => {}));
    store.db.close();
    store = new HubStore(file);
    await assert.rejects(store.once('hub_send', 'unknown', {}, dispatch), { code: 'OUTCOME_UNKNOWN' });
    assert.equal(dispatches, 2);
  } finally {
    store.db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
