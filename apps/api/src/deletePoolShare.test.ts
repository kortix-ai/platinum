// deletePoolShare.ts: at most half of the request pool, in order, a release once, the slot handed straight on.
import { afterEach, expect, test } from 'bun:test';
import { publishRequestPoolMax, requestPoolMax } from './db/poolSize';
import { __resetDeletePoolShare, acquireDeleteSlot as acquireAnywhere, deletePoolShareCap, deletePoolShareNow, deletePoolShareStats, DELETE_SLOT_WAIT_MS } from './deletePoolShare';
import { requestScope } from './db/backgroundStatements';

/** As a request's delete does: inside requestScope. */
const acquireDeleteSlot = () => requestScope.run(true, () => acquireAnywhere());
import { __setConfigValueForTest, configValidationError, deletePoolShareEnabled, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from './config';

const pool0 = requestPoolMax();
afterEach(() => {
  publishRequestPoolMax(pool0); __resetDeletePoolShare();
  __setConfigValueForTest(K.DELETE_POOL_SHARE, undefined); __setConfigValueForTest(K.CREATE_GATE_BATCH, undefined); __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});

test('each kind\'s share is a quarter of the request pool (half together), at least one', () => {
  publishRequestPoolMax(16); expect(deletePoolShareCap()).toBe(4);
  publishRequestPoolMax(12); expect(deletePoolShareCap()).toBe(3);
  publishRequestPoolMax(1); expect(deletePoolShareCap()).toBe(1);
});

test('never more than the share at once; the rest in order; a slot handed straight to the next; a release counts once', async () => {
  publishRequestPoolMax(8);
  const order: number[] = [];
  const a = await acquireDeleteSlot(), b = await acquireDeleteSlot();
  expect(deletePoolShareNow()).toEqual({ held: 2, waiting: 0, cap: 2 });
  const c = acquireDeleteSlot().then((r) => { order.push(3); return r; });
  const d = acquireDeleteSlot().then((r) => { order.push(4); return r; });
  await Bun.sleep(5);
  expect(deletePoolShareNow()).toEqual({ held: 2, waiting: 2, cap: 2 });
  a(); a();                                   // a second release of the same slot changes nothing
  const rc = await c;
  expect(order).toEqual([3]);
  expect(deletePoolShareNow()).toEqual({ held: 2, waiting: 1, cap: 2 });
  b();
  const rd = await d;
  expect(order).toEqual([3, 4]);
  rc(); rd();
  expect(deletePoolShareNow()).toEqual({ held: 0, waiting: 0, cap: 2 });
  expect(deletePoolShareStats.delete.waited).toBe(2);
});

test('deletes and reports are two lines: a delete never waits behind reports holding theirs', async () => {
  publishRequestPoolMax(4);                   // a share of 1 each
  const r1 = await requestScope.run(true, () => acquireAnywhere('report'));
  const r2 = requestScope.run(true, () => acquireAnywhere('report'));
  const d1 = await acquireDeleteSlot();       // not behind the reports
  expect(deletePoolShareNow('report')).toEqual({ held: 1, waiting: 1, cap: 1 });
  expect(deletePoolShareNow('delete')).toEqual({ held: 1, waiting: 0, cap: 1 });
  d1(); r1(); (await r2)();
  expect([deletePoolShareNow('report').held, deletePoolShareNow('delete').held]).toEqual([0, 0]);
});

test('the setting: off by default; the flag reaches only orgs that batch their create gates; the override wins; patchable', () => {
  expect(REGISTRY[K.DELETE_POOL_SHARE]?.default).toBe(false);
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_gb: { createGateBatch: true }, org_in: { createGateBatch: true, deletePoolShare: true },
    org_out: { createGateBatch: true, deletePoolShare: false }, org_nogb: { deletePoolShare: true } });
  expect(['org_gb', 'org_in', 'org_out', 'org_nogb', 'org_x'].map(deletePoolShareEnabled)).toEqual([false, true, false, false, false]);
  __setConfigValueForTest(K.DELETE_POOL_SHARE, true);
  expect(['org_gb', 'org_in', 'org_out', 'org_nogb', 'org_x'].map(deletePoolShareEnabled)).toEqual([true, true, false, false, false]);
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('deletePoolShare')).toBe(true);
  expect(configValidationError(REGISTRY[K.ORG_OVERRIDES], { org_a: { deletePoolShare: 'yes' } })).toContain('deletePoolShare must be a boolean');
});

test('a delete outside a request (the TTL sweep, pool retirement) takes no slot and never waits', async () => {
  publishRequestPoolMax(4);                  // a share of 1
  const a = await acquireDeleteSlot();
  const outside = await acquireAnywhere();   // not in requestScope
  expect(deletePoolShareNow()).toEqual({ held: 1, waiting: 0, cap: 1 });
  outside(); a();
  expect(deletePoolShareNow()).toEqual({ held: 0, waiting: 0, cap: 1 });
});

test('a delete waiting past the pool\'s connect deadline fails as a stalled pool does (53300); the line moves on', async () => {
  publishRequestPoolMax(4);
  const a = await acquireDeleteSlot();
  const t0 = Date.now();
  const late = acquireDeleteSlot();
  const next = acquireDeleteSlot();
  const err = await late.then(() => null, (e) => e);
  expect(err?.code).toBe('53300');
  expect(Date.now() - t0).toBeGreaterThanOrEqual(DELETE_SLOT_WAIT_MS - 50);
  expect(await next.then(() => 'got', (e) => e?.code)).toBe('53300');
  expect(deletePoolShareStats.delete.timedOut).toBe(2);     // both waited past the deadline
  a();
  expect(deletePoolShareNow()).toEqual({ held: 0, waiting: 0, cap: 1 });
  const again = await acquireDeleteSlot();       // the gate is whole again
  again();
}, 10_000);
