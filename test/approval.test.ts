import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { ApprovalDecision, NativeSession } from '../src/adapters/harness-adapter.js';
import type { Owner } from '../src/daemon/control.js';
import type { HubSession } from '../src/daemon/sessions.js';
import { HubStore } from '../src/daemon/store.js';
import { Tasks } from '../src/daemon/tasks.js';
import { adapterFixture } from './fixtures/adapter.js';

test('approval returns all snapshots early, expires once, and disconnect denies and clears elevation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const store = new HubStore(':memory:');
  const decisions: ApprovalDecision[] = [];
  const cancellations: string[] = [];
  const releases: string[] = [];
  const adapter = adapterFixture({
    async startTurn(session, _prompt, context) {
      if (session.nativeId === 'other') return 'already done';
      decisions.push(await context.requestApproval('create fixture marker'));
      return 'concluded';
    },
    async cancel(session) { cancellations.push(session.nativeId); },
  });
  const tasks = new Tasks(store, async (session) => {
    session.native.permission = 'read-only';
    releases.push(session.hubId);
  }, 120, 4_000);
  const owner: Owner = { caller: 'agy' };
  const session = (id: string, permission: NativeSession['permission'], sessionOwner = owner): HubSession => ({
    hubId: id, owner: sessionOwner, harness: 'dsh', adapter, key: id,
    native: { nativeId: id, cwd: '.', permission },
  });
  try {
    const first = session('ttl', 'manual-approval');
    const ids = tasks.start([first, session('other', 'read-only')], 'test');
    const initial = await tasks.wait(ids, 4_000, 30);
    assert.equal(initial.length, 2);
    assert.equal(initial[0].status, 'pending_approval');
    assert.ok(initial[0].approval_id && initial[0].expires_at && initial[0].next_action);
    assert.throws(() => tasks.approve({ caller: 'agy' }, initial[0].approval_id!, 'allow_once'), { code: 'APPROVAL_EXPIRED' });
    t.mock.timers.tick(120);
    await nextTurn();
    assert.throws(() => tasks.approve(owner, initial[0].approval_id!, 'allow_once'), { code: 'APPROVAL_EXPIRED' });
    const disconnected = session('disconnect', 'manual-approval');
    const next = tasks.start([disconnected], 'test');
    assert.equal((await tasks.wait(next, 3_000, 10))[0].status, 'pending_approval');
    await tasks.endSession(disconnected);
    const reconnected = session('reconnected', 'read-only', { caller: 'agy' });
    const fresh = tasks.start([reconnected], 'test');
    assert.equal((await tasks.wait(fresh, 3_000, 3))[0].truncated, true);
    assert.deepEqual(decisions, ['deny', 'deny', 'deny']);
    assert.deepEqual(cancellations, ['ttl', 'disconnect']);
    assert.deepEqual(releases, ['ttl', 'disconnect']);
    assert.equal(disconnected.native.permission, 'read-only');
  } finally {
    store.db.close();
  }
});
