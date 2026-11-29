import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { historyCwd, resolveWorkingDir } from '../src/daemon/sessions.js';
import { HubStore } from '../src/daemon/store.js';

test('canonical paths reject junction escapes and unlisted UNC before accessing it', () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'mhh-path-'));
  try {
    const root = path.join(folder, 'root');
    const outside = path.join(folder, 'outside');
    mkdirSync(root);
    mkdirSync(outside);
    symlinkSync(outside, path.join(root, 'escape'), 'junction');
    assert.equal(resolveWorkingDir(root, [root]).toLowerCase(), root.toLowerCase());
    const missing = path.join(folder, 'removed-drive');
    assert.equal(resolveWorkingDir(root, [missing, root]).toLowerCase(), root.toLowerCase());
    assert.throws(() => resolveWorkingDir(root, [missing]), { code: 'POLICY_UNENFORCEABLE' });
    assert.throws(() => resolveWorkingDir(path.join(root, 'escape'), [root]), { code: 'POLICY_UNENFORCEABLE' });
    assert.throws(() => resolveWorkingDir('\\\\unlisted\\share', [root]), { code: 'POLICY_UNENFORCEABLE' });
    assert.throws(() => resolveWorkingDir('library\\path', [root]), { code: 'INVALID_REQUEST' });
    const original = '/e%3A/University/%2520';
    assert.equal(historyCwd('agy', original), 'e:\\University\\%20');
    assert.equal(original, '/e%3A/University/%2520');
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
