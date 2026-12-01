import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Owner } from '../src/daemon/control.js';
import { Sessions } from '../src/daemon/sessions.js';
import { HubStore } from '../src/daemon/store.js';
import { adapterFixture } from './fixtures/adapter.js';

test('native aliases share one lease; force resumes only external occupancy; same-harness rules stay enforced', async () => {
  const store = new HubStore(':memory:');
  try {
    const cwd = resolve('.');
    const raw = process.platform === 'win32' ? `/${cwd[0].toLowerCase()}%3A${cwd.slice(2).replaceAll('\\', '/')}` : pathToFileURL(cwd).href;
    const adapter = adapterFixture({
      async listSessions({ nativeId }) {
        const id = nativeId ?? 'unknown';
        return [{ nativeId: id, cwd: raw, active: id === 'gui' || id === 'unknown',
          occupancyUnknown: id === 'unknown' ? true : undefined }];
      },
      async open(options) {
        if (options.nativeId) assert.equal(options.rawCwd, raw);
        return { ...options, nativeId: options.nativeId ?? 'new-id' };
      },
    });
    store.saveSession({ hubId: 'one', harness: 'agy', store: adapter.storeIdentity, nativeId: 'history', alias: 'a' });
    store.saveSession({ hubId: 'two', harness: 'agy', store: adapter.storeIdentity, nativeId: 'history', alias: 'b' });
    const sessions = new Sessions({ agy: adapter }, store, [cwd], 'manual-approval');
    const owner: Owner = { caller: 'agy', nativeId: 'self', id: 'owner' };
    const base = { cwd, permission: 'read-only' as const, force: false, allowSameNew: false };
    await assert.rejects(sessions.open(owner, 'agy', base), { code: 'USE_NATIVE_SUBAGENT' });
    await assert.rejects(sessions.open(owner, 'agy', { ...base, nativeId: 'self', force: true }), { code: 'SESSION_BUSY' });
    await assert.rejects(sessions.open(owner, 'agy', { ...base, nativeId: 'gui' }), { code: 'SESSION_BUSY' });
    await sessions.open(owner, 'agy', { ...base, nativeId: 'gui', force: true });
    assert.match(JSON.stringify(await sessions.list('agy', 1)), /"occupancy_unknown":true/);
    await assert.rejects(sessions.open(owner, 'agy', { ...base, nativeId: 'unknown' }), {
      code: 'SESSION_BUSY', message: 'Native GUI occupancy is unknown',
    });
    await sessions.open(owner, 'agy', { ...base, nativeId: 'unknown', force: true });
    const results = await Promise.allSettled([
      sessions.open(owner, 'agy', { ...base, nativeId: 'a' }),
      sessions.open({ ...owner, id: 'other-shim' }, 'agy', { ...base, nativeId: 'b', force: true }),
    ]);
    assert.deepEqual(results.map(({ status }) => status), ['fulfilled', 'rejected']);
    await sessions.open(owner, 'agy', { ...base, allowSameNew: true });
    await assert.rejects(sessions.open(owner, 'agy', { ...base, nativeId: 'other', permission: 'allow-all' }), { code: 'POLICY_UNENFORCEABLE' });
  } finally {
    store.db.close();
  }
});

test('a session cannot dispatch while its native policy is changing, and close waits for the change', async () => {
  const store = new HubStore(':memory:');
  const updated = Promise.withResolvers<void>();
  const owner: Owner = { caller: 'agy', id: 'owner' };
  let closed = false;
  const adapter = adapterFixture({
    async applyConfig(session, config) {
      await updated.promise;
      Object.assign(session, config);
    },
    async close() { closed = true; },
  });
  try {
    const cwd = resolve('.');
    const sessions = new Sessions({ codex: adapter }, store, [cwd], 'manual-approval');
    const { hub_session_id: id } = await sessions.open(owner, 'codex', {
      cwd, permission: 'read-only', force: false, allowSameNew: false,
    }) as { hub_session_id: string };
    const session = sessions.get(id, owner);
    const change = sessions.policy(session, 'manual-approval', 'other');
    assert.throws(() => sessions.get(id, owner), { code: 'SESSION_BUSY' });
    const close = sessions.close(session);
    assert.equal(closed, false);
    updated.resolve();
    await Promise.all([change, close]);
    assert.equal(closed, true);
    assert.equal(sessions.active.size, 0);
  } finally {
    store.db.close();
  }
});
