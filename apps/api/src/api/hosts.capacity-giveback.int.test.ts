// hosts.capacity_giveback_setwise (per org capacityGivebackSetwise, scheduler.ts foldCapacityGivebacksSql): a host's
// report of an org's delete writes the sandbox's given-back room as one row of host_capacity_givebacks instead of an
// UPDATE of the host's row, and a host's rows are folded into its counters by one statement per host per batch, or
// taken by the capacity recomputes in the statement that recomputes the counters.
//
// Every case checks one identity, read in one snapshot:
//
//   host *_allocated = Σ room of the sandboxes on it that hold room
//                    + Σ host_recent_reservations of it (the reservations the test makes)
//                    + Σ host_capacity_givebacks of it (given back, not folded yet)
//
// With the setting off the third term is always 0 and each report's UPDATE keeps the identity in the same commit. A
// double give-back leaves the counter below the right side, a lost one above it. "Holds room": a state the recomputes
// count (not failed-start, archived, archiving, stopped or deleted); a sandbox DELETE has tombstoned holds its room
// until its host reports the delete, as before. (In the cases whose reservations are running sandboxes, the
// reservation rows are not a term of their own: the sandbox is.)
//
// A capacity recompute that runs between a DELETE and its host's report already leaves the tombstoned sandbox out of
// the live sum (the recomputes count deleted_at IS NULL only), and the report then gives its room back again, with or
// without the setting; the identity does not hold there in either. The last case shows the setting ends where the old
// UPDATE did. The random rounds with a recompute therefore report each delete right after it is made, or report deletes
// enqueued without a tombstone.
//
// Run: cd apps/api && DATABASE_URL=postgres://…/platinum_test bun test ./src/api/hosts.capacity-giveback.int.test.ts
import { beforeAll, afterAll, afterEach, expect } from 'bun:test';
import postgres from 'postgres';
import { Hono } from 'hono';
import { url } from '../db/client';
import { sandboxesRoute } from './sandboxes';
import { hostsRoute } from './hosts';
import { dbTest, DB_READY, intPg, isDisposableTestDatabaseUrl } from '../test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { flushAudit } from '../audit';
import { __setConfigValueForTest, K, loadConfig } from '../config';
import { drainDeleteSettlements } from '../deleteSettlement';
import { requestScope } from '../db/backgroundStatements';
import { capacityFoldStats, capacityFoldsInFlight, capacityFoldTestSeams, reconcileHostCapacity, scheduleCapacityFold } from '../scheduler';
import { recomputeRegionHostCapacity } from '../reconciler';

let pg: ReturnType<typeof intPg>, on = '', off = '', tpl = '';
const hostIds: string[] = [];
const ids: string[] = [];
const keys = [K.BILLING_ENFORCED, K.BILLING_WRITE_MODE, K.COMPACT_READ_FROM, K.BILLING_RESUME_AT];
const app = new Hono();
app.use('*', (_c, next) => requestScope.run(true, () => next()));
app.use('*', async (c: any, next) => { c.set('auth', { role: 'org', orgId: c.req.header('x-test-org') || on, apiKeyId: null, userId: null, scopes: ['*'] }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
// The hosts' side: their reports, inside requestScope as server.ts serves them.
const hostApp = new Hono();
hostApp.use('*', (_c, next) => requestScope.run(true, () => next()));
hostApp.use('*', async (c: any, next) => { c.set('auth', { role: 'host', hostId: c.req.header('x-test-host'), apiKeyId: 'key_test', orgId: 'org_admin' }); await next(); });
hostApp.route('/h', hostsRoute);
hostApp.onError((e, c) => c.json({ error: String(e) }, 500));

beforeAll(async () => {
  if (!DB_READY) return;
  if (!isDisposableTestDatabaseUrl(url)) throw new Error('the capacity give-back proof requires disposable PostgreSQL');
  pg = intPg(); on = await makeOrg(pg); off = await makeOrg(pg); tpl = await makeTemplate(pg);
  const saved = await pg`SELECT * FROM app_config WHERE key=ANY(${keys})`;
  (globalThis as any).__cgSaved = saved;
  for (const [key, value] of [[K.BILLING_ENFORCED, false], [K.BILLING_WRITE_MODE, 'accumulators'],
    [K.COMPACT_READ_FROM, new Date(0).toISOString()], [K.BILLING_RESUME_AT, '']] as const) {
    await pg`INSERT INTO app_config(key,value,updated_by) VALUES(${key},${pg.json(value)},'capacity-giveback')
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
  }
  await loadConfig();
});
afterEach(async () => {
  capacityFoldTestSeams.hold = false;
  await foldsDone();
  __setConfigValueForTest(K.CAPACITY_GIVEBACK_SETWISE, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});
afterAll(async () => {
  if (!pg) return;
  await drainDeleteSettlements(5_000);
  await flushAudit();
  await pg`DELETE FROM app_config WHERE key=ANY(${keys})`;
  for (const r of (globalThis as any).__cgSaved ?? []) await pg`INSERT INTO app_config(key,value,updated_by,updated_at)
    VALUES(${r.key},${pg.json(r.value)},${r.updated_by},${r.updated_at})`;
  await loadConfig();
  for (const table of ['billing_settlement_outbox', 'billing_usage_segments', 'billing_events', 'host_commands', 'sandbox_billing_watermark', 'sandboxes']) {
    await pg.unsafe(`DELETE FROM ${table} WHERE ${table === 'sandboxes' ? 'id' : 'sandbox_id'}=ANY($1)`, [ids]);
  }
  await pg`DELETE FROM host_capacity_givebacks WHERE host_id = ANY(${hostIds})`;
  await pg`DELETE FROM host_recent_reservations WHERE host_id = ANY(${hostIds})`;
  await pg`DELETE FROM templates WHERE id=${tpl}`;
  await pg`DELETE FROM hosts WHERE id = ANY(${hostIds})`;
  await cleanupOrg(pg, on); await cleanupOrg(pg, off); await pg.end();
});

const setting = (enabled: boolean, createGateBatch = true) =>
  __setConfigValueForTest(K.ORG_OVERRIDES, enabled ? { [on]: { createGateBatch, capacityGivebackSetwise: true } } : {});

async function foldsDone(ms = 5_000) {
  const t0 = Date.now();
  while (capacityFoldsInFlight() > 0 && Date.now() - t0 < ms) await Bun.sleep(5);
  return capacityFoldsInFlight();
}

/** A ready host whose counters hold exactly its `n` running sandboxes (of org `of`), and their ids. */
async function hostWith(n: number, of = on): Promise<{ host: string; boxes: string[] }> {
  const host = await makeHost(pg, { state: 'ready' }); hostIds.push(host);
  const boxes = await Promise.all(Array.from({ length: n }, () => runningBox(host, of)));
  await pg`UPDATE hosts SET cpu_allocated = ${n}, ram_allocated_mb = ${512 * n}, disk_allocated_gb = ${2 * n} WHERE id = ${host}`;
  return { host, boxes };
}

async function runningBox(host: string, of = on): Promise<string> {
  const id = await makeSandbox(pg, { orgId: of, templateId: tpl, hostId: host }, { state: 'running' }); ids.push(id);
  await pg`UPDATE sandbox_billing_watermark SET billed_through=now()-interval '60 seconds',
    storage_billed_through=now()-interval '60 seconds' WHERE sandbox_id=${id}`;
  return id;
}

/** DELETE through the API: the tombstone and the sandbox.delete command its host will report. */
async function deleteBox(id: string, of = on): Promise<{ id: string; sandbox_id: string }> {
  const r = await app.request(`/v1/sandboxes/${id}`, { method: 'DELETE', headers: { 'x-test-org': of } });
  expect(r.status, await r.clone().text()).toBe(200);
  const [cmd] = await pg`SELECT id, sandbox_id FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.delete'`;
  return cmd as any;
}

/** The host's report that the delete ran. */
async function report(host: string, cmd: { id: string; sandbox_id: string }): Promise<number> {
  const r = await hostApp.request(`/h/${host}/commands/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-test-host': host },
    body: JSON.stringify({ commandId: cmd.id, status: 'done', result: {}, sandboxStateUpdate: { sandboxId: cmd.sandbox_id, state: 'deleted' } }),
  });
  return r.status;
}

/** A placement's reservation, as the scheduler writes it: the counters and the reservation's row in one commit. The row
 *  is dated an hour ahead so that every recompute of the test still counts it (RESERVATION_GRACE_S). */
async function reserve(host: string) {
  await pg.begin(async (t) => {
    await t`UPDATE hosts SET cpu_allocated = cpu_allocated + 1, ram_allocated_mb = ram_allocated_mb + 512,
              disk_allocated_gb = disk_allocated_gb + 2 WHERE id = ${host}`;
    await t`INSERT INTO host_recent_reservations (host_id, cpu, ram_mb, disk_gb, gpus, at)
            VALUES (${host}, 1, 512, 2, 0, clock_timestamp() + interval '1 hour')`;
  });
}

/** Both sides of the identity, read in one snapshot. recent=false: the reservation rows are not a term (the cases whose
 *  reservations are running sandboxes). */
async function identity(host: string, recent = true) {
  const [r] = await pg`
    SELECT ARRAY[h.cpu_allocated, h.ram_allocated_mb, h.disk_allocated_gb]::int[] AS counters,
           ARRAY[
             (SELECT COALESCE(sum(cpu), 0) FROM sandboxes s WHERE s.host_id = h.id AND s.state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted'))
             + CASE WHEN ${recent} THEN (SELECT COALESCE(sum(cpu), 0) FROM host_recent_reservations r WHERE r.host_id = h.id) ELSE 0 END
             + (SELECT COALESCE(sum(cpu), 0) FROM host_capacity_givebacks g WHERE g.host_id = h.id),
             (SELECT COALESCE(sum(GREATEST(ram_mb, COALESCE(burst_ram_mb, 0))), 0) FROM sandboxes s WHERE s.host_id = h.id AND s.state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted'))
             + CASE WHEN ${recent} THEN (SELECT COALESCE(sum(ram_mb), 0) FROM host_recent_reservations r WHERE r.host_id = h.id) ELSE 0 END
             + (SELECT COALESCE(sum(ram_mb), 0) FROM host_capacity_givebacks g WHERE g.host_id = h.id),
             (SELECT COALESCE(sum(disk_gb), 0) FROM sandboxes s WHERE s.host_id = h.id AND s.state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted'))
             + CASE WHEN ${recent} THEN (SELECT COALESCE(sum(disk_gb), 0) FROM host_recent_reservations r WHERE r.host_id = h.id) ELSE 0 END
             + (SELECT COALESCE(sum(disk_gb), 0) FROM host_capacity_givebacks g WHERE g.host_id = h.id)
           ]::int[] AS expected,
           (SELECT count(*) FROM host_capacity_givebacks g WHERE g.host_id = h.id)::int AS pending
      FROM hosts h WHERE h.id = ${host}`;
  return r as { counters: number[]; expected: number[]; pending: number };
}

/** A placement's reservation whose sandbox is already running: the counters, its running sandbox and its reservation row
 *  (within RESERVATION_GRACE_S, as right after a create) in one commit. */
async function reserveRunning(host: string): Promise<string> {
  const id = `sbx_cg_${Math.random().toString(36).slice(2, 12)}`; ids.push(id);
  await pg.begin(async (t) => {
    await t`UPDATE hosts SET cpu_allocated = cpu_allocated + 1, ram_allocated_mb = ram_allocated_mb + 512,
              disk_allocated_gb = disk_allocated_gb + 2 WHERE id = ${host}`;
    await t`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at, runtime)
            VALUES (${id}, ${on}, ${tpl}, ${host}, 'running', 1, 512, 2, now(), 'microvm')`;
    await t`INSERT INTO host_recent_reservations (host_id, cpu, ram_mb, disk_gb, gpus) VALUES (${host}, 1, 512, 2, 0)`;
  });
  return id;
}

/** A sandbox.delete of a running sandbox enqueued with no tombstone: its host's report is the first thing that takes the
 *  sandbox out of the live sum, so a recompute at any moment keeps the identity (unlike a DELETE's tombstone). */
async function deleteCommand(host: string, sandboxId: string): Promise<{ id: string; sandbox_id: string }> {
  const id = `cmd_cg_${Math.random().toString(36).slice(2, 12)}`;
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, picked_at)
           VALUES (${id}, ${host}, ${sandboxId}, 'sandbox.delete', ${pg.json({ sandboxId })}, 'in_progress', now(), now())`;
  return { id, sandbox_id: sandboxId };
}

/** A blocker session holding the host's row (as a reservation or another report would), until release(). */
async function holdHostRow(host: string) {
  const blocker = postgres(url, { max: 1, onnotice() {} });
  let release!: () => void, taken!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const ready = new Promise<void>((r) => { taken = r; });
  const tx = blocker.begin(async (t) => { await t`SELECT id FROM hosts WHERE id = ${host} FOR UPDATE`; taken(); await held; });
  await ready;
  return async () => { release(); await tx; await blocker.end({ timeout: 2 }); };
}

const answeredWithin = async (ps: Promise<number>[], ms: number) =>
  (await Promise.all(ps.map((p) => Promise.race([p.then(() => 1), Bun.sleep(ms).then(() => 0)])))).reduce((a, b) => a + b, 0);

dbTest('setting ON: 5 delete reports commit while another session holds their host\'s row; two folds give the room back after it', async () => {
  setting(true);
  const { host, boxes } = await hostWith(5);
  const cmds = [];
  for (const id of boxes) cmds.push(await deleteBox(id));
  const before = { ...capacityFoldStats };
  const release = await holdHostRow(host);
  const reports = cmds.map((c) => report(host, c));
  const answered = await answeredWithin(reports, 1_500);
  const during = await identity(host);
  await release();
  expect(await Promise.all(reports)).toEqual([200, 200, 200, 200, 200]);
  expect(await foldsDone()).toBe(0);
  // Every report answered with the row held; the room stayed booked (5 rows, counters as they were) until the lock went.
  expect({ answered, counters: during.counters, pending: during.pending }).toEqual({ answered: 5, counters: [5, 2560, 10], pending: 5 });
  expect(during.counters).toEqual(during.expected);
  // One fold was in flight on the lock; the four reports behind it asked for one more, which took what was left.
  expect({ folds: capacityFoldStats.folds - before.folds, rows: capacityFoldStats.rows - before.rows, failed: capacityFoldStats.failed - before.failed })
    .toEqual({ folds: 2, rows: 5, failed: 0 });
  expect(await identity(host)).toEqual({ counters: [0, 0, 0], expected: [0, 0, 0], pending: 0 });
}, 20_000);

dbTest('setting OFF, or an org without createGateBatch: each report waits for the host\'s row and gives back with its own UPDATE', async () => {
  for (const variant of ['off', 'no createGateBatch'] as const) {
    if (variant === 'off') setting(false); else setting(true, false);
    const { host, boxes } = await hostWith(3);
    const cmds = [];
    for (const id of boxes) cmds.push(await deleteBox(id));
    const before = capacityFoldStats.folds;
    const release = await holdHostRow(host);
    const reports = cmds.map((c) => report(host, c));
    const answered = await answeredWithin(reports, 1_200);
    await release();
    expect(await Promise.all(reports)).toEqual([200, 200, 200]);
    expect({ variant, answered }).toEqual({ variant, answered: 0 });
    expect(capacityFoldStats.folds - before).toBe(0);
    expect(await identity(host)).toEqual({ counters: [0, 0, 0], expected: [0, 0, 0], pending: 0 });
  }
}, 20_000);

dbTest('a report sent twice, at once or after its fold, gives its room back once', async () => {
  setting(true);
  const { host, boxes } = await hostWith(3);
  const [a, b] = [await deleteBox(boxes[0]!), await deleteBox(boxes[1]!)];
  // At once: one finalizes the command, the other is its duplicate.
  expect(await Promise.all([report(host, a), report(host, a)])).toEqual([200, 200]);
  await foldsDone();
  expect(await identity(host)).toEqual({ counters: [2, 1024, 4], expected: [2, 1024, 4], pending: 0 });
  // After its fold took its row: the command is finished, so nothing is written again.
  expect(await report(host, a)).toBe(200);
  await foldsDone();
  expect(await identity(host)).toEqual({ counters: [2, 1024, 4], expected: [2, 1024, 4], pending: 0 });
  // Before its fold (the process died after the commit): the row is there once, and a resend adds none.
  capacityFoldTestSeams.hold = true;
  expect(await report(host, b)).toBe(200);
  expect(await report(host, b)).toBe(200);
  expect((await identity(host)).pending).toBe(1);
  capacityFoldTestSeams.hold = false;
  scheduleCapacityFold(host); await foldsDone();
  expect(await identity(host)).toEqual({ counters: [1, 512, 2], expected: [1, 512, 2], pending: 0 });
}, 20_000);

dbTest('rows no fold took (the process died) are taken by the capacity recomputes, once: a later fold gives nothing back again', async () => {
  setting(true);
  for (const recompute of [() => reconcileHostCapacity(), () => recomputeRegionHostCapacity()]) {
    // A host that keeps sandboxes (the recompute's first statement), and one left with none (its second).
    const busy = await hostWith(4), idle = await hostWith(2);
    capacityFoldTestSeams.hold = true;
    for (const id of [busy.boxes[0]!, busy.boxes[1]!]) expect(await report(busy.host, await deleteBox(id))).toBe(200);
    for (const id of idle.boxes) expect(await report(idle.host, await deleteBox(id))).toBe(200);
    expect(await identity(busy.host)).toEqual({ counters: [4, 2048, 8], expected: [4, 2048, 8], pending: 2 });
    expect(await identity(idle.host)).toEqual({ counters: [2, 1024, 4], expected: [2, 1024, 4], pending: 2 });
    capacityFoldTestSeams.hold = false;
    await recompute();
    expect(await identity(busy.host)).toEqual({ counters: [2, 1024, 4], expected: [2, 1024, 4], pending: 0 });
    expect(await identity(idle.host)).toEqual({ counters: [0, 0, 0], expected: [0, 0, 0], pending: 0 });
    // The fold that comes later (another report of the host, on any process) finds nothing to give back twice.
    scheduleCapacityFold(busy.host); scheduleCapacityFold(idle.host); await foldsDone();
    expect(await identity(busy.host)).toEqual({ counters: [2, 1024, 4], expected: [2, 1024, 4], pending: 0 });
    expect(await identity(idle.host)).toEqual({ counters: [0, 0, 0], expected: [0, 0, 0], pending: 0 });
  }
  // A host whose counters already read 0 (drift) and still has a row: the recompute takes the row too, so a reservation
  // made after it is not given back by that row.
  const drift = await hostWith(1);
  capacityFoldTestSeams.hold = true;
  expect(await report(drift.host, await deleteBox(drift.boxes[0]!))).toBe(200);
  capacityFoldTestSeams.hold = false;
  await pg`UPDATE hosts SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0 WHERE id = ${drift.host}`;
  await reconcileHostCapacity();
  expect((await identity(drift.host)).pending).toBe(0);
  await reserve(drift.host);
  scheduleCapacityFold(drift.host); await foldsDone();
  expect(await identity(drift.host)).toEqual({ counters: [1, 512, 2], expected: [1, 512, 2], pending: 0 });
}, 30_000);

/** A small deterministic PRNG (mulberry32), so a failing round names its seed. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

dbTest('random concurrent rounds of reserve, give-back (with and without the setting), crash, resend and fold keep the identity at every moment', async () => {
  setting(true);
  for (const seed of [1, 2, 3, 4]) {
    const rand = rng(seed);
    const { host, boxes } = await hostWith(12, on);
    const offBoxes = await Promise.all(Array.from({ length: 6 }, () => runningBox(host, off)));
    await pg`UPDATE hosts SET cpu_allocated = 18, ram_allocated_mb = ${512 * 18}, disk_allocated_gb = 36 WHERE id = ${host}`;
    // Every delete is made first (its sandbox holds its room until the report); the reports then race.
    const onCmds = [], offCmds = [];
    for (const id of boxes) onCmds.push(await deleteBox(id, on));
    for (const id of offBoxes) offCmds.push(await deleteBox(id, off));
    const crashed = new Set(onCmds.filter(() => rand() < 0.25).map((c) => c.id));
    // The crashed reports commit first with no fold (their process died); the rest race with them still pending.
    capacityFoldTestSeams.hold = true;
    for (const c of onCmds.filter((c) => crashed.has(c.id))) expect(await report(host, c)).toBe(200);
    capacityFoldTestSeams.hold = false;
    const ops: Array<() => Promise<unknown>> = [];
    for (const c of onCmds.filter((c) => !crashed.has(c.id))) ops.push(() => report(host, c));
    for (const c of offCmds) ops.push(() => report(host, c));
    for (let i = 0; i < 8; i++) ops.push(() => reserve(host));
    for (const c of onCmds.filter(() => rand() < 0.3)) ops.push(() => report(host, c));   // resent
    for (let i = 0; i < 3; i++) ops.push(async () => { scheduleCapacityFold(host); });
    for (let i = ops.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [ops[i], ops[j]] = [ops[j]!, ops[i]!]; }
    let sampling = true;
    const broken: unknown[] = [];
    const sampler = (async () => {
      while (sampling) {
        const s = await identity(host);
        if (s.counters.some((v, i) => v !== s.expected[i])) broken.push({ seed, ...s });
        await Bun.sleep(2);
      }
    })();
    // A few at a time, in the shuffled order, with a random pause between waves.
    for (let i = 0; i < ops.length;) {
      const wave = ops.slice(i, i += 1 + Math.floor(rand() * 5));
      await Promise.all(wave.map((op) => op()));
      if (rand() < 0.5) await Bun.sleep(Math.floor(rand() * 10));
    }
    await foldsDone();
    scheduleCapacityFold(host); await foldsDone();   // the crashed rows, if no report of the host folded them since
    sampling = false; await sampler;
    expect(broken).toEqual([]);
    // Settled: every give-back applied once; what is left is the 8 reservations.
    expect(await identity(host)).toEqual({ counters: [8, 4096, 16], expected: [8, 4096, 16], pending: 0 });
  }
}, 60_000);

dbTest('random rounds with the capacity recomputes among reserve, delete-and-report, crash, resend and fold keep the identity after every step', async () => {
  setting(true);
  for (const seed of [11, 12, 13]) {
    const rand = rng(seed);
    const { host, boxes } = await hostWith(10, on);
    const sent: Array<{ id: string; sandbox_id: string }> = [];
    const live = [...boxes];
    const step = async (what: string, run: () => Promise<unknown>) => {
      await run(); await foldsDone();
      const s = await identity(host);
      expect({ seed, what, counters: s.counters }).toEqual({ seed, what, counters: s.expected });
    };
    for (let i = 0; i < 40; i++) {
      const r = rand();
      if (r < 0.25 && live.length) {
        const id = live.splice(Math.floor(rand() * live.length), 1)[0]!;
        const crash = rand() < 0.3;
        await step(crash ? 'delete+report, process died' : 'delete+report', async () => {
          const c = await deleteBox(id); sent.push(c);
          capacityFoldTestSeams.hold = crash;
          try { expect(await report(host, c)).toBe(200); } finally { capacityFoldTestSeams.hold = false; }
        });
      } else if (r < 0.4) await step('reserve', () => reserve(host));
      else if (r < 0.55) await step('recompute (scheduler)', () => reconcileHostCapacity());
      else if (r < 0.7) await step('recompute (reconciler)', () => recomputeRegionHostCapacity());
      else if (r < 0.8) await step('recompute and fold at once', () => Promise.all([reconcileHostCapacity(), (async () => scheduleCapacityFold(host))(), recomputeRegionHostCapacity()]));
      else if (r < 0.9 && sent.length) await step('resend', () => report(host, sent[Math.floor(rand() * sent.length)]!));
      else await step('fold', async () => scheduleCapacityFold(host));
    }
    await step('final fold', async () => scheduleCapacityFold(host));
    expect((await identity(host)).pending).toBe(0);
  }
}, 90_000);

dbTest('a recompute takes the rows off before it clamps: with fresh reservations already running, a dead process\'s rows are not left booked', async () => {
  setting(true);
  for (const recompute of [() => reconcileHostCapacity(), () => recomputeRegionHostCapacity()]) {
    const { host, boxes } = await hostWith(4);
    for (let i = 0; i < 3; i++) await reserveRunning(host);
    capacityFoldTestSeams.hold = true;
    for (const id of [boxes[0]!, boxes[1]!]) expect(await report(host, await deleteBox(id))).toBe(200);
    capacityFoldTestSeams.hold = false;
    // 5 running, 2 given back and not folded: 7 booked. The reservations' rows (3, in the grace) let the recompute keep
    // up to 5 + 3; only taking the rows off first brings it to 5.
    expect(await identity(host, false)).toEqual({ counters: [7, 3584, 14], expected: [7, 3584, 14], pending: 2 });
    await recompute();
    expect(await identity(host, false)).toEqual({ counters: [5, 2560, 10], expected: [5, 2560, 10], pending: 0 });
  }
}, 20_000);

dbTest('random concurrent rounds of report, resend, fold and both recomputes keep the identity at every moment', async () => {
  setting(true);
  for (const seed of [21, 22, 23]) {
    const rand = rng(seed);
    const { host, boxes } = await hostWith(16);
    const cmds = [];
    for (const id of boxes.slice(0, 12)) cmds.push(await deleteCommand(host, id));
    // Some reports committed by a process that died before folding them.
    const crashed = cmds.filter(() => rand() < 0.3);
    capacityFoldTestSeams.hold = true;
    for (const c of crashed) expect(await report(host, c)).toBe(200);
    capacityFoldTestSeams.hold = false;
    const ops: Array<() => Promise<unknown>> = [];
    for (const c of cmds.filter((c) => !crashed.includes(c))) ops.push(() => report(host, c));
    for (const c of cmds.filter(() => rand() < 0.3)) ops.push(() => report(host, c));   // resent
    for (let i = 0; i < 4; i++) ops.push(() => reconcileHostCapacity());
    for (let i = 0; i < 4; i++) ops.push(() => recomputeRegionHostCapacity());
    for (let i = 0; i < 3; i++) ops.push(async () => { scheduleCapacityFold(host); });
    for (let i = ops.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [ops[i], ops[j]] = [ops[j]!, ops[i]!]; }
    let sampling = true;
    const broken: unknown[] = [];
    const sampler = (async () => {
      while (sampling) {
        const s = await identity(host);
        if (s.counters.some((v, i) => v !== s.expected[i])) broken.push({ seed, ...s });
        await Bun.sleep(2);
      }
    })();
    for (let i = 0; i < ops.length;) {
      const wave = ops.slice(i, i += 1 + Math.floor(rand() * 5));
      await Promise.all(wave.map((op) => op()));
      if (rand() < 0.5) await Bun.sleep(Math.floor(rand() * 10));
    }
    await foldsDone();
    scheduleCapacityFold(host); await foldsDone();
    sampling = false; await sampler;
    expect(broken).toEqual([]);
    expect(await identity(host)).toEqual({ counters: [4, 2048, 8], expected: [4, 2048, 8], pending: 0 });
  }
}, 60_000);

dbTest('a recompute between a DELETE and its report: the setting ends where the old UPDATE did, on a busy host and on one left empty', async () => {
  // DELETE (tombstone) -> recompute (leaves the sandbox out) -> the host's report -> a reservation -> the fold.
  const run = async (enabled: boolean, n: number) => {
    setting(enabled);
    const { host, boxes } = await hostWith(n);
    const cmd = await deleteBox(boxes[0]!);
    await reconcileHostCapacity();
    capacityFoldTestSeams.hold = true;   // the fold comes after the reservation
    expect(await report(host, cmd)).toBe(200);
    capacityFoldTestSeams.hold = false;
    await reserve(host);
    scheduleCapacityFold(host); await foldsDone();
    const [h] = await pg`SELECT cpu_allocated::int AS c FROM hosts WHERE id = ${host}`;
    expect((await identity(host)).pending).toBe(0);
    return h.c as number;
  };
  // Busy: the report gives the room back a second time either way (9 running + 1 reserved, 9 booked).
  expect([await run(false, 10), await run(true, 10)]).toEqual([9, 9]);
  // Left empty: the old UPDATE floored at 0 at the report, and the row holds 0, so the reservation stays booked.
  expect([await run(false, 1), await run(true, 1)]).toEqual([1, 1]);
}, 30_000);
