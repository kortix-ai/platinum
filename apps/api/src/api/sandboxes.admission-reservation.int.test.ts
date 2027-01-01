// The two pre-transaction gates may overlap, but every acquired resource must
// be captured before a denial/error exits. Real admissions/reservations/cleanup;
// held collaborator replies exercise both completion orders deterministically.
import { beforeAll, afterAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { makeOrg, makeHost, makeTemplate, cleanupOrg } from '../test/factories';
import { db } from '../db/client';
import * as scheduler from '../scheduler';
import * as inflight from '../spawnInflightGate';
import * as pools from '../orgPool';
import * as config from '../config';
import * as policy from '../hostCommandPolicy';
import * as wake from '../commandWake';
import { cfgBool, K, setConfig } from '../config';
import { flushAudit } from '../audit';
import { sandboxesRoute } from './sandboxes';

const pg = intPg();
let org = '', host = '', tpl = '';
const family = `admission-wave-${process.pid}`;
const keys = [K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX, K.BILLING_ENFORCED];
let saved: any[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
const create = (key?: string) => app.request('/v1/sandboxes', { method: 'POST',
  headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) },
  body: JSON.stringify({ template: tpl, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false }) });
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}
const bounded = (p: Promise<unknown>) => Promise.race([p, Bun.sleep(3000).then(() => { throw new Error('gate not reached'); })]);
const allocations = async () => {
  const [row] = await pg`SELECT cpu_allocated::int AS cpu FROM hosts WHERE id = ${host}`;
  const [adm] = await pg`SELECT count(*)::int AS n FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
  return { cpu: row.cpu, admissions: adm.n };
};
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); host = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  tpl = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET manifest_s3_key = ${`templates/${tpl}/manifest.json`} WHERE id = ${tpl}`;
  await pg`UPDATE hosts SET family = ${family}, cpu_total = 1000, ram_total_mb = 1048576, disk_total_gb = 100000,
    proxy_reachable = true, last_heartbeat = now(), metadata = ${pg.json({ s3Configured: true, cpu_used_pct: 1, mem_used_pct: 1, load1: 0 })}
    WHERE id = ${host}`;
  saved = await pg`SELECT key, value FROM app_config WHERE key = ANY(${keys})`;
  for (const key of keys) await setConfig(key, key !== K.BILLING_ENFORCED, 'admission-wave-test');
});
afterAll(async () => {
  if (!DB_READY) return pg.end();
  await flushAudit();
  await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${org}`;
  await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg, org);
  for (const key of keys) {
    const before = saved.find((r) => r.key === key);
    if (before) await setConfig(key, before.value, 'admission-wave-restore');
    else await pg`DELETE FROM app_config WHERE key = ${key}`;
  }
  await pg.end();
});

for (const kind of ['inflight', 'pool'] as const) for (const late of ['admission', 'reservation'] as const) {
  dbTest(`${kind} denial drains late ${late} and releases known capacity without transaction`, async () => {
    const initial = await allocations();
    const enteredA = deferred(), enteredR = deferred(), finishA = deferred(), finishR = deferred();
    const reserve = scheduler.reserveHost;
    const adm = spyOn(inflight, 'admitInflight').mockImplementation(async () => {
      enteredA.resolve(); await finishA.promise;
      return kind === 'pool' ? { admitted: false, kind: 'pool', resource: 'cpu', used: 10, adding: 1, cap: 10 }
        : { admitted: false, kind: 'inflight', inflight: 10, cap: 10 };
    });
    // The host reservation is its own one-round-trip transaction (scheduler.ts
    // Reservation); what must not start before both gates settle is the spawn transaction.
    const transaction = spyOn(db, 'transaction');
    let reservationTx = 0;
    const spawnTx = () => transaction.mock.calls.length - reservationTx;
    const res = spyOn(scheduler, 'reserveHost').mockImplementation(async (req, tx) => {
      const before = transaction.mock.calls.length;
      const answer = await reserve({ ...req, family }, tx);
      reservationTx += transaction.mock.calls.length - before;
      expect(answer?.id).toBe(host);
      enteredR.resolve(); await finishR.promise; return answer;
    });
    let done = false;
    const pending = Promise.resolve(create()).then((r) => { done = true; return r; });
    try {
      await bounded(Promise.all([enteredA.promise, enteredR.promise]));
      (late === 'admission' ? finishR : finishA).resolve();
      await Bun.sleep(25);
      expect(done).toBe(false); expect(spawnTx()).toBe(0);
      (late === 'admission' ? finishA : finishR).resolve();
      const answer = await pending;
      expect(answer.status, await answer.clone().text()).toBe(429);
      const body = await answer.json() as any;
      if (kind === 'pool') expect(body).toMatchObject({ code: 'pool_exceeded', resource: 'cpu', used: 10, adding: 1, cap: 10 });
      else expect(body).toMatchObject({ inflight: 10, cap: 10 });
      expect(await allocations()).toEqual(initial);
      expect(spawnTx()).toBe(0);
      expect(res.mock.calls.length).toBe(1);
    } finally {
      finishA.resolve(); finishR.resolve(); await pending;
      adm.mockRestore(); res.mockRestore(); transaction.mockRestore();
    }
  });
}

for (const late of ['admission', 'reservation'] as const) {
  dbTest(`reservation error drains late ${late} and releases real admission`, async () => {
    const initial = await allocations();
    const enteredA = deferred(), enteredR = deferred(), finishA = deferred(), finishR = deferred();
    const admit = inflight.admitInflight;
    const adm = spyOn(inflight, 'admitInflight').mockImplementation(async (...args) => {
      const answer = await admit(...args); expect(answer.admitted).toBe(true);
      enteredA.resolve(); await finishA.promise; return answer;
    });
    const res = spyOn(scheduler, 'reserveHost').mockImplementation(async () => {
      enteredR.resolve(); await finishR.promise; throw new Error('reservation rejected');
    });
    const transaction = spyOn(db, 'transaction');
    let done = false;
    const pending = Promise.resolve(create()).then((r) => { done = true; return r; });
    try {
      await bounded(Promise.all([enteredA.promise, enteredR.promise]));
      (late === 'admission' ? finishR : finishA).resolve();
      await Bun.sleep(25); expect(done).toBe(false);
      (late === 'admission' ? finishA : finishR).resolve();
      const answer = await pending;
      expect(answer.status).toBe(500); expect(await answer.text()).toContain('reservation rejected');
      expect(await allocations()).toEqual(initial);
      expect(transaction.mock.calls.length).toBe(0);
    } finally {
      finishA.resolve(); finishR.resolve(); await pending;
      adm.mockRestore(); res.mockRestore(); transaction.mockRestore();
    }
  });
}

dbTest('supply failure wins over reservation failure after both drain', async () => {
  const gate = deferred(), entered = deferred();
  const supply = spyOn(pools, 'regionSupply').mockRejectedValue(new Error('supply rejected'));
  const reserve = spyOn(scheduler, 'reserveHost').mockImplementation(async () => {
    entered.resolve(); await gate.promise; throw new Error('later reservation rejected');
  });
  let done = false;
  const pending = Promise.resolve(create()).then((r) => { done = true; return r; });
  try {
    await bounded(entered.promise); await Bun.sleep(25); expect(done).toBe(false);
    gate.resolve(); const answer = await pending;
    expect(answer.status).toBe(500); expect(await answer.text()).toContain('supply rejected');
  } finally { gate.resolve(); await pending; supply.mockRestore(); reserve.mockRestore(); }
});

dbTest('supply failure returns a concurrently acquired real reservation', async () => {
  const initial = await allocations();
  const real = scheduler.reserveHost;
  const supply = spyOn(pools, 'regionSupply').mockRejectedValue(new Error('supply rejected'));
  const reserve = spyOn(scheduler, 'reserveHost').mockImplementation((req, tx) => real({ ...req, family }, tx));
  try {
    const answer = await create(); expect(answer.status).toBe(500);
    expect(await allocations()).toEqual(initial);
  } finally { supply.mockRestore(); reserve.mockRestore(); }
});

dbTest('successful keyed create waits for both, reserves once and consumes real slot; replay reserves nothing', async () => {
  const gate = deferred(), entered = deferred();
  const realReserve = scheduler.reserveHost, realAdmission = inflight.admitInflight;
  // The reservation's own one-round-trip transaction is not the spawn transaction.
  const transaction = spyOn(db, 'transaction');
  let reservationTx = 0;
  const reserve = spyOn(scheduler, 'reserveHost').mockImplementation(async (req, tx) => {
    const n = transaction.mock.calls.length;
    const answer = await realReserve({ ...req, family }, tx);
    reservationTx += transaction.mock.calls.length - n;
    entered.resolve(); await gate.promise; return answer;
  });
  const admit = spyOn(inflight, 'admitInflight').mockImplementation((...args) => realAdmission(...args));
  const before = await allocations();
  const key = `wave-${Date.now()}`;
  const pending = create(key);
  try {
    await bounded(entered.promise); await Bun.sleep(25);
    expect(admit.mock.calls.length).toBe(1); expect(transaction.mock.calls.length - reservationTx).toBe(0);
    gate.resolve(); const answer = await pending;
    expect(answer.status, await answer.clone().text()).toBe(201);
    const body = await answer.json() as any;
    expect(await allocations()).toEqual({ cpu: before.cpu + 1, admissions: before.admissions });
    expect(reserve.mock.calls.length).toBe(1);
    const replay = await create(key);
    expect(replay.status).toBe(200); expect((await replay.json() as any).id).toBe(body.id);
    expect(reserve.mock.calls.length).toBe(1); expect(admit.mock.calls.length).toBe(1);
  } finally { gate.resolve(); await pending; reserve.mockRestore(); admit.mockRestore(); transaction.mockRestore(); }
});

dbTest('disabled early reservation retains legacy scheduling and admission gate', async () => {
  const previous = cfgBool(K.SPAWN_RESERVE_BEFORE_TX);
  await setConfig(K.SPAWN_RESERVE_BEFORE_TX, false, 'admission-wave-test');
  const reserve = spyOn(scheduler, 'reserveHost').mockRejectedValue(new Error('unexpected reservation'));
  const admit = spyOn(inflight, 'admitInflight').mockResolvedValue({ admitted: false, inflight: 20, cap: 20 });
  try { expect((await create()).status).toBe(429); expect(reserve.mock.calls.length).toBe(0); }
  finally { reserve.mockRestore(); admit.mockRestore(); await setConfig(K.SPAWN_RESERVE_BEFORE_TX, previous, 'admission-wave-test'); }
});

for (const kind of ['inflight', 'pool'] as const) for (const late of ['admission', 'reservation'] as const) {
  dbTest(`${kind} denial takes precedence over a ${late}-last reservation error`, async () => {
    const enteredA = deferred(), enteredR = deferred(), finishA = deferred(), finishR = deferred();
    const admit = spyOn(inflight, 'admitInflight').mockImplementation(async () => {
      enteredA.resolve(); await finishA.promise;
      return kind === 'pool' ? { admitted: false, kind: 'pool', resource: 'cpu', used: 10, adding: 1, cap: 10 }
        : { admitted: false, kind: 'inflight', inflight: 10, cap: 10 };
    });
    const reserve = spyOn(scheduler, 'reserveHost').mockImplementation(async () => {
      enteredR.resolve(); await finishR.promise; throw new Error('reservation failed');
    });
    const transaction = spyOn(db, 'transaction');
    const initial = await allocations();
    let done = false;
    const pending = Promise.resolve(create()).then((r) => { done = true; return r; });
    try {
      await bounded(Promise.all([enteredA.promise, enteredR.promise]));
      (late === 'admission' ? finishR : finishA).resolve();
      await Bun.sleep(25); expect(done).toBe(false);
      (late === 'admission' ? finishA : finishR).resolve();
      const answer = await pending; expect(answer.status).toBe(429);
      const body = await answer.json() as any;
      if (kind === 'pool') expect(body).toMatchObject({ code: 'pool_exceeded', resource: 'cpu' });
      else expect(body).toMatchObject({ inflight: 10, cap: 10 });
      expect(transaction.mock.calls.length).toBe(0); expect(await allocations()).toEqual(initial);
    } finally { finishA.resolve(); finishR.resolve(); await pending; admit.mockRestore(); reserve.mockRestore(); transaction.mockRestore(); }
  });
}

for (const refusal of ['none', 'inflight', 'pool'] as const) {
  dbTest(`fail-open admission retains in-transaction ${refusal} check and cleans its real admission`, async () => {
    const real = inflight.admitInflight, reserveReal = scheduler.reserveHost, limitsReal = config.orgLimits;
    const reserve = spyOn(scheduler, 'reserveHost').mockImplementation((req, tx) => reserveReal({ ...req, family }, tx));
    // The standalone gate still admits normally; only fallback's cap changes.
    const limits = spyOn(config, 'orgLimits').mockImplementation((id) => ({ ...limitsReal(id), inflight: refusal === 'inflight' ? 0 : 100 }));
    // admitInflight's cap argument must stay permissive for this lost-ack simulation.
    const admit = spyOn(inflight, 'admitInflight').mockImplementation(async (id, _cap, pool) => {
      const result = await real(id, 100, pool); expect(result.admitted).toBe(true);
      return result.admitted ? { ...result, gated: false } : result;
    });
    const poolCheck = spyOn(pools, 'orgPoolViolation').mockImplementation(async () => refusal === 'pool'
      ? { resource: 'cpu', used: 100, adding: 1, cap: 100, configured: 100, share_ceiling: null } : null);
    const initial = await allocations();
    try {
      const answer = await create(); expect(answer.status, await answer.clone().text()).toBe(refusal === 'none' ? 201 : 429);
      expect(poolCheck.mock.calls.length).toBe(1);
      expect(await allocations()).toEqual({ cpu: initial.cpu + (refusal === 'none' ? 1 : 0), admissions: initial.admissions });
      if (refusal === 'pool') expect(await answer.json()).toMatchObject({ code: 'pool_exceeded' });
      if (refusal === 'inflight') expect(await answer.json()).toMatchObject({ cap: 0 });
    } finally { admit.mockRestore(); reserve.mockRestore(); limits.mockRestore(); poolCheck.mockRestore(); }
  });
}

dbTest('null early result means no capacity, not a second reserve or legacy allocation', async () => {
  const reserve = spyOn(scheduler, 'reserveHost').mockResolvedValue(null);
  const schedule = spyOn(scheduler, 'schedule').mockRejectedValue(new Error('unexpected legacy allocation'));
  const initial = await allocations();
  try {
    const answer = await create(); expect(answer.status, await answer.clone().text()).toBe(503);
    expect(reserve.mock.calls.length).toBe(1); expect(schedule.mock.calls.length).toBe(0);
    expect(await allocations()).toEqual(initial);
  } finally { reserve.mockRestore(); schedule.mockRestore(); }
});

for (const flag of [K.SPAWN_RESERVE_BEFORE_TX, K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS]) {
  dbTest(`successful create preserves scheduling when ${flag} is off`, async () => {
    const previous = cfgBool(flag); await setConfig(flag, false, 'admission-wave-test');
    const real = scheduler.reserveHost, scheduleReal = scheduler.schedule;
    const reserve = spyOn(scheduler, 'reserveHost').mockImplementation((req, tx) => real({ ...req, family }, tx));
    const schedule = spyOn(scheduler, 'schedule').mockImplementation((req, tx) => scheduleReal({ ...req, family }, tx));
    const admit = spyOn(inflight, 'admitInflight');
    try {
      const answer = await create(); expect(answer.status, await answer.clone().text()).toBe(201);
      // Legacy schedule internally calls reserveHost on the transaction.
      expect(reserve.mock.calls.length).toBe(1);
      expect(Boolean(reserve.mock.calls[0]![1])).toBe(flag === K.SPAWN_RESERVE_BEFORE_TX);
      expect(schedule.mock.calls.length).toBe(flag === K.SPAWN_RESERVE_BEFORE_TX ? 1 : 0);
      expect(admit.mock.calls.length).toBe(flag === K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS ? 0 : 1);
    } finally { reserve.mockRestore(); schedule.mockRestore(); admit.mockRestore(); await setConfig(flag, previous, 'admission-wave-restore'); }
  });
}

dbTest('ambiguous terminal dispatch does not retry, release reserved host capacity or wake', async () => {
  const reserveReal = scheduler.reserveHost;
  const reserve = spyOn(scheduler, 'reserveHost').mockImplementation((req, tx) => reserveReal({ ...req, family }, tx));
  const enqueue = spyOn(policy, 'enqueueHostCommand').mockImplementation(async (_args, _tx, dispatched) => {
    dispatched!(); throw Object.assign(new Error('terminal reply lost'), { code: 'CONNECTION_CLOSED' });
  });
  const signal = spyOn(wake, 'wakeHost');
  const initial = await allocations();
  try {
    const answer = await create(); expect(answer.status).toBe(500);
    expect(enqueue.mock.calls.length).toBe(1); expect(reserve.mock.calls.length).toBe(1);
    expect(signal.mock.calls.length).toBe(0);
    expect(await allocations()).toEqual({ cpu: initial.cpu + 1, admissions: initial.admissions });
  } finally {
    reserve.mockRestore(); enqueue.mockRestore(); signal.mockRestore();
    // The test knows it injected before real COMMIT; only fixture repair, not route behavior.
    await scheduler.releaseCapacity(host, 1, 512, 2, 0);
  }
});

// A starting browser's sandbox is not billed until the browser is handed out (billingHold.ts): the
// browsers service asks for the hold through its service channel, and the create opens the billing
// watermark held in the same transaction as the row. A caller's metadata cannot ask for it.
dbTest('a browser\'s create opens its billing watermark held; a caller\'s metadata key holds nothing', async () => {
  const realReserve = scheduler.reserveHost;
  const reserve = spyOn(scheduler, 'reserveHost').mockImplementation(async (req, tx) => realReserve({ ...req, family }, tx));
  const once = (metadata?: Record<string, unknown>, service?: Record<string, unknown>) => app.request('/v1/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ template: tpl, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false, ...(metadata ? { metadata } : {}) }),
  }, service ? { __serviceMetadata: service } : undefined);
  // The file's earlier creates spend the per-IP spawn burst: a 429 is waited out as it says.
  const make = async (metadata?: Record<string, unknown>, service?: Record<string, unknown>) => {
    for (let i = 0; ; i++) {
      const r = await once(metadata, service);
      if (r.status !== 429 || i >= 5) return r;
      await Bun.sleep(1000 * (((await r.json()) as any).retry_after_seconds ?? 1));
    }
  };
  try {
    const brw = 'brw_01KZ00000000000000000000AA';
    const browser = await make(undefined, { browser_id: brw, browserBillingHeld: true });
    expect(browser.status, await browser.clone().text()).toBe(201);
    const caller = await make({ browserBillingHeld: true, team: 'growth' });
    expect(caller.status, await caller.clone().text()).toBe(201);
    const [b, c] = [await browser.json() as any, await caller.json() as any];
    const rows = await pg`SELECT s.id, w.held, s.metadata FROM sandboxes s JOIN sandbox_billing_watermark w ON w.sandbox_id = s.id
                           WHERE s.id IN (${b.id}, ${c.id})` as any[];
    const of = (id: string) => rows.find((r) => r.id === id);
    expect([of(b.id).held, of(b.id).metadata.browser_id, of(b.id).metadata.browserBillingHeld]).toEqual([true, brw, undefined]);
    expect([of(c.id).held, of(c.id).metadata.team, of(c.id).metadata.browserBillingHeld]).toEqual([null, 'growth', undefined]);
  } finally { reserve.mockRestore(); }
});
