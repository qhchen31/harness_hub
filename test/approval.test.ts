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
  }, () => assert.fail('Cooperative cancellation must not stop any Job'), 120, 4_000);
  const owner: Owner = { caller: 'agy', id: 'owner' };
  const otherShim: Owner = { ...owner, id: 'other-shim' };
  const session = (id: string, permission: NativeSession['permission'], sessionOwner = owner): HubSession => ({
    hubId: id, owner: sessionOwner, harness: 'dsh', adapter, key: id,
    native: { nativeId: id, cwd: '.', permission },
  });
  try {
    const first = session('ttl', 'manual-approval');
    const ids = tasks.start([first, session('other', 'read-only')], 'test');
    const initial = await tasks.wait(owner, ids, 4_000, 30);
    assert.equal(initial.length, 2);
    assert.equal(initial[0].status, 'pending_approval');
    assert.ok(initial[0].approval_id && initial[0].expires_at && initial[0].next_action);
    await assert.rejects(tasks.wait(otherShim, ids, 0, 30), { code: 'INVALID_REQUEST' });
    assert.throws(() => tasks.approve({ ...owner }, initial[0].approval_id!, 'allow_once'), { code: 'APPROVAL_EXPIRED' });
    t.mock.timers.tick(120);
    await nextTurn();
    assert.throws(() => tasks.approve(owner, initial[0].approval_id!, 'allow_once'), { code: 'APPROVAL_EXPIRED' });
    const disconnected = session('disconnect', 'manual-approval');
    const next = tasks.start([disconnected], 'test');
    assert.equal((await tasks.wait(owner, next, 3_000, 10))[0].status, 'pending_approval');
    await tasks.endSession(disconnected);
    const reconnected = session('reconnected', 'read-only', { ...owner });
    const fresh = tasks.start([reconnected], 'test');
    assert.equal((await tasks.wait(reconnected.owner, fresh, 3_000, 3))[0].truncated, true);
    assert.equal((await tasks.wait(reconnected.owner, [ids[1]], 0, 30))[0].text, 'already done');
    await assert.rejects(tasks.wait(otherShim, [ids[1]], 0, 30), { code: 'INVALID_REQUEST' });
    store.db.prepare("INSERT INTO tasks(id, snapshot) VALUES ('legacy', '{\"status\":\"completed\"}')").run();
    await assert.rejects(tasks.wait(owner, ['legacy'], 0, 30), { code: 'INVALID_REQUEST' });
    assert.deepEqual(decisions, ['deny', 'deny', 'deny']);
    assert.deepEqual(cancellations, ['ttl', 'disconnect']);
    assert.deepEqual(releases, ['ttl', 'disconnect']);
    assert.equal(disconnected.native.permission, 'read-only');
  } finally {
    store.db.close();
  }
});

test('a stuck cancellation tears down only its worker and releases leases after confirmed exit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const store = new HubStore(':memory:');
  const owner: Owner = { caller: 'agy', id: 'owner' };
  const stopped = Promise.withResolvers<void>();
  const nativeTurn = Promise.withResolvers<string>();
  let stops = 0;
  let released = 0;
  let stopConfirmed = false;
  const worker = {
    get stopping() { return stops > 0; },
    async stop() {
      stops++;
      await stopped.promise;
      stopConfirmed = true;
    },
  };
  const unaffected = { stopping: false, stop: async () => assert.fail('Unrelated slot was stopped') };
  const adapter = adapterFixture({
    startTurn: (_session) => nativeTurn.promise,
    cancel: () => new Promise<void>(() => {}),
  });
  const session = (id: string, domain: NativeSession['worker']): HubSession => ({
    hubId: id, owner, harness: 'dsh', adapter, key: id,
    native: { nativeId: id, cwd: '.', permission: 'read-only', worker: domain },
  });
  const tasks = new Tasks(store, async () => {}, (exitedWorker) => {
    assert.equal(exitedWorker, worker);
    assert.equal(stopConfirmed, true);
    released++;
  }, 600_000, 900_000, 5_000);
  try {
    const ids = tasks.start([session('target', worker), session('sibling', worker), session('other', unaffected)], 'test');
    const cancelling = tasks.cancel(owner, ids[0]);
    t.mock.timers.tick(4_999);
    await nextTurn();
    assert.equal(stops, 0);
    t.mock.timers.tick(1);
    await nextTurn();
    assert.equal(stops, 1);
    assert.equal(released, 0);
    assert.equal(tasks.busy('target'), true);
    stopped.resolve();
    await cancelling;
    const snapshots = await tasks.wait(owner, ids, 0, 20);
    assert.deepEqual(snapshots.map(({ status }) => status), ['cancelled', 'failed', 'running']);
    assert.equal(snapshots[1].error?.code, 'WORKER_LOST');
    assert.equal(released, 1);
    nativeTurn.resolve('late');
    await nextTurn();
    assert.equal((await tasks.wait(owner, [ids[0]], 0, 20))[0].status, 'cancelled');
    assert.equal(store.conversations(10).length, 3);
  } finally {
    store.db.close();
  }
});
