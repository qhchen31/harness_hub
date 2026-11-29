import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import type { Owner } from '../src/daemon/control.js';
import { Sessions } from '../src/daemon/sessions.js';
import { HubStore } from '../src/daemon/store.js';
import { adapterFixture } from './fixtures/adapter.js';

test('native aliases share one lease; force resumes only external occupancy; same-harness rules stay enforced', async () => {
  const store = new HubStore(':memory:');
  try {
    const cwd = resolve('.');
    const raw = `/${cwd[0].toLowerCase()}%3A${cwd.slice(2).replaceAll('\\', '/')}`;
    const adapter = adapterFixture({
      async listSessions({ nativeId }) {
        return [{ nativeId: nativeId!, cwd: raw, active: nativeId === 'gui' }];
      },
      async open(options) {
        if (options.nativeId) assert.equal(options.rawCwd, raw);
        return { ...options, nativeId: options.nativeId ?? 'new-id' };
      },
    });
    store.saveSession({ hubId: 'one', harness: 'agy', store: adapter.storeIdentity, nativeId: 'history', alias: 'a' });
    store.saveSession({ hubId: 'two', harness: 'agy', store: adapter.storeIdentity, nativeId: 'history', alias: 'b' });
    const sessions = new Sessions({ agy: adapter }, store, [cwd], 'manual-approval');
    const owner: Owner = { caller: 'agy', nativeId: 'self' };
    const base = { cwd, permission: 'read-only' as const, force: false, allowSameNew: false };
    await assert.rejects(sessions.open(owner, 'agy', base), { code: 'USE_NATIVE_SUBAGENT' });
    await assert.rejects(sessions.open(owner, 'agy', { ...base, nativeId: 'self', force: true }), { code: 'SESSION_BUSY' });
    await assert.rejects(sessions.open(owner, 'agy', { ...base, nativeId: 'gui' }), { code: 'SESSION_BUSY' });
    await sessions.open(owner, 'agy', { ...base, nativeId: 'gui', force: true });
    const results = await Promise.allSettled([
      sessions.open(owner, 'agy', { ...base, nativeId: 'a' }),
      sessions.open({ ...owner }, 'agy', { ...base, nativeId: 'b', force: true }),
    ]);
    assert.deepEqual(results.map(({ status }) => status), ['fulfilled', 'rejected']);
    await sessions.open(owner, 'agy', { ...base, allowSameNew: true });
    await assert.rejects(sessions.open(owner, 'agy', { ...base, nativeId: 'other', permission: 'allow-all' }), { code: 'POLICY_UNENFORCEABLE' });
  } finally {
    store.db.close();
  }
});
