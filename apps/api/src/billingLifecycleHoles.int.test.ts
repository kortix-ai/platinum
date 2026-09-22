// Every lifecycle transition that ENDS a billable interval must settle it.
//
// finalizeInterval is the fenced primitive that does that, and the stop and
// delete paths were already wired to it. Seven other writers were not. Each one
// moved a sandbox out of a billable state, wrote the new state, and stopped —
// and the residual since the last 60 s sample went with it, permanently: the
// sampler floors the compute base at started_at, which the next start re-stamps,
// so no later cycle can ever reach those seconds again. The reconciler's
// close-out sweep is not a net either — it only looks at rows with deleted_at
// set, and not one of these transitions tombstones anything.
//
// The holes, in the order they are tested:
//
//   1. PHANTOM REAP (api/hosts.ts, on the heartbeat). running -> failed-start.
//   2. SYNTHETIC CH DEATH (api/hosts.ts, on commands/complete). Same shape,
//      different door: the guest's hypervisor died under it.
//   3. STUCK 'stopping' (reconciler). 'stopping' IS a compute state, so the
//      converge to 'stopped' is a stop flush that nobody was running. Prod has
//      had rows wedged there for ~11 h.
//   4. HOST LOSS (reconciler §1.5). The no-backup branch did not even stamp
//      stopped_at, so a later DELETE settled at new Date(0) and billed NOTHING
//      — not the compute, not the storage the rootfs still occupies.
//   5. MIGRATION (migration.ts). The claim takes running -> 'migrating', which
//      is not a compute state, and the stop that follows reads 'migrating' and
//      settles storage only. The compute residual was forfeited.
//   6. CLONE / FORK ($0 window). ensureWatermark ran AFTER the commit with its
//      error swallowed, so a crash in that window minted a RUNNING child with
//      no billing anchor. Asserted structurally, on xmin: the sandbox row and
//      its watermark must be written by the SAME transaction.
//   7. RESIZE. cpu/ram/disk were rewritten in place with up to MAX_SAMPLE_SECS
//      of storage unsettled, which then priced at the NEW disk_gb. disk only
//      grows, so this always OVER-bills.
//
// TIMING WITHOUT SLEEPING. Intervals are made by backdating the watermark
// (`agedSecs`), scoped to this suite's own sandbox ids — the same trick
// billingSegments.int.test.ts uses. Every expectation is derived from how far
// the watermark ACTUALLY moved, never from a hand-computed wall-clock number.
//
// Every test asserts three things, because any one of them alone can pass while
// the money is still wrong: the watermark advanced to the TRANSITION INSTANT
// (not now(), not the old anchor), billing rows exist for the residual, and
// RE-DRIVING THE TRIGGER bills nothing more.
//
// THE THIRD ONE REPLAYS THE TRIGGER, NOT THE ARITHMETIC. Calling finalizeInterval
// again with endAt = the watermark the settlement just advanced to proves nothing
// whatsoever: boundedSecs(base, end) with base == end is 0, so that call returns
// billed=false and writes no rows *whether or not the compare-and-swap fence
// exists* — on a never-settled sandbox holding 600 s of genuinely unbilled
// compute it returns exactly the same answer. What production actually repeats is
// the retried heartbeat, the duplicate completion, the next reconciler pass, the
// second POST — so that is what gets re-driven here, and the assertion is that
// billing_events' row count and summed quantities do not move.
//
// SCOPE — THIS SUITE MAY ONLY BILL ITS OWN IDS. reconcileStuckTransitions and
// reconcileLostHostSandboxes are fleet-wide passes that do not merely observe:
// every branch they take SETTLES an interval, i.e. writes billing_events. Driven
// unscoped from a test they converge and charge every matching row in the
// database, including sandboxes belonging to orgs this suite never created (a
// foreign tenant seeded alongside it came out with 6 billing_events rows and
// 235,435 micro-dollars, surviving cleanup). Worse, the pingInvm 'guest-dead'
// stub below is module-wide while it is installed, so every wedged 'stopping' row
// in the database converges on that verdict. Both entry points are now handed
// this suite's own sandbox id — the parameter is optional and production still
// calls them fleet-wide — so nothing outside IDS can be reached. Same rule as
// test/factories.ts: no test reads, or bills, ambient rows.
//
// Run:
//   DATABASE_URL=... bun test src/billingLifecycleHoles.int.test.ts

import { expect, beforeAll, afterAll, mock, setDefaultTimeout } from 'bun:test';
import { Hono } from 'hono';
import postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeCreditAccount, cleanupOrg } from './test/factories';
import { setConfig, loadConfig, cfgBool, K } from './config';
import { hostsRoute, phantomsAfterSustainedAbsence, _resetPhantomTrackingForTests } from './api/hosts';
import { sandboxesRoute } from './api/sandboxes';
import { reconcileStuckTransitions, reconcileLostHostSandboxes } from './reconciler';
import { migrateSandbox } from './migration';

// The migration case drives the REAL migrateSandbox, whose Step 1 waits 30 s for
// the source host to report the stop. There is no host-agent here, so that wait
// runs to its deadline and the migration rolls back — which is exactly the case
// worth asserting (the settlement must survive the rollback). Bun's 5 s default
// cannot hold it.
setDefaultTimeout(120_000);

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '';
let TEMPLATE = '';
const USER = 'usr_bhole_test';

const RUN = `${process.pid}_${Date.now().toString(36)}`;
const sbxId = (tag: string) => `sbx_bhole_${RUN}_${tag}`;
const hostId = (tag: string) => `host_bhole_${RUN}_${tag}`;

/** Every row this suite made, in creation order — the only ids it ever touches. */
const IDS: string[] = [];
const HOSTS: string[] = [];

/** Restored in afterAll: the other billing suites in this run depend on it. */
let PRIOR_BILL_STORAGE = false;

const app = new Hono<{ Variables: { auth: any } }>();
let ACTOR: any = { role: 'org', orgId: '', apiKeyId: null, userId: USER, scopes: undefined };
app.use('*', async (c, next) => {
  const h = c.req.header('x-test-host-id');
  c.set('auth', h
    ? { role: 'host', hostId: h, apiKeyId: 'key_bhole', orgId: 'org_admin' }
    : { ...ACTOR });
  await next();
});
app.route('/h', hostsRoute);
app.route('/v1/sandboxes', sandboxesRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await loadConfig();
  // Storage metering must be ON: hole 7 is entirely about the price of an
  // unsettled STORAGE interval, and holes 1/2/4 assert the storage half of the
  // residual too. Captured and restored so the suites that run after this one
  // (billingSettlement, billingFinalize) see the database exactly as they found it.
  PRIOR_BILL_STORAGE = cfgBool(K.BILL_STORAGE);
  await setConfig(K.BILL_STORAGE, true, 'bhole-int-test');
  await loadConfig();

  ORG = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, 500_000_000);
  TEMPLATE = await makeTemplate(pg);
  ACTOR = { ...ACTOR, orgId: ORG };
});

afterAll(async () => {
  if (!pg) return;
  // FIRST, before anything that can throw: the shared config must go back.
  await setConfig(K.BILL_STORAGE, PRIOR_BILL_STORAGE, 'bhole-int-test').catch(() => {});
  await loadConfig().catch(() => {});
  if (IDS.length > 0) {
    await pg`DELETE FROM host_commands              WHERE sandbox_id = ANY(${IDS})`.catch(() => {});
    await pg`DELETE FROM snapshots                  WHERE sandbox_id = ANY(${IDS})`.catch(() => {});
    await pg`DELETE FROM billing_usage_segments     WHERE sandbox_id = ANY(${IDS})`.catch(() => {});
    await pg`DELETE FROM sandbox_billing_watermark  WHERE sandbox_id = ANY(${IDS})`.catch(() => {});
    await pg`DELETE FROM sandboxes                  WHERE id = ANY(${IDS})`.catch(() => {});
  }
  // Anything the routes minted under this suite's org that IDS does not name
  // (a clone/fork child gets a server-generated id).
  await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM billing_usage_segments WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM snapshots WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ANY(${HOSTS})`.catch(() => {});
  await cleanupOrg(pg, ORG).catch((e) => console.warn('[bhole] cleanup org:', e?.message));
  await pg`DELETE FROM templates WHERE id = ${TEMPLATE}`.catch(() => {});
  if (HOSTS.length > 0) await pg`DELETE FROM hosts WHERE id = ANY(${HOSTS})`.catch(() => {});
  await pg.end();
});

// ── fixtures ────────────────────────────────────────────────────────────────

/**
 * A host this suite owns. Capacity is deliberately generous: two of these tests
 * go through reserveCapacity (clone, resize) and a saturated host would turn a
 * billing assertion into a 503 that looks like a different bug entirely.
 */
async function seedHost(
  tag: string,
  opts: { state?: string; heartbeatAgeS?: number; ip: string; family?: string; region?: string } ,
): Promise<string> {
  const id = hostId(tag);
  await pg!`INSERT INTO hosts
      (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
       family, last_heartbeat, created_at, metadata)
    VALUES (${id}, ${opts.region ?? 'test-dc-bhole'}, 'tz', ${opts.ip}, ${opts.state ?? 'ready'},
            64, 262144, 4000, ${opts.family ?? 'skylake-test'},
            now() - (${opts.heartbeatAgeS ?? 0} || ' seconds')::interval, now(),
            -- cpu_used_pct is not decoration: reserveCapacity COALESCEs a missing
            -- value to 100 and refuses, so a host without it 503s every clone and
            -- every resize as "host saturated".
            ${pg!.json({ cpu_used_pct: 5 })})`;
  HOSTS.push(id);
  return id;
}

type SeedOpts = {
  state: string;
  hostId?: string | null;
  cpu?: number;
  ramMb?: number;
  diskGb?: number;
  /** How far in the past the billing anchor sits — i.e. the residual under test. */
  agedSecs: number;
  backupS3Key?: string | null;
  backupIntervalMin?: number | null;
  lastBackupAgeMin?: number | null;
};

/**
 * A sandbox plus its watermark, backdated by `agedSecs`.
 *
 * started_at is an hour in the past on purpose: the sampler's compute clamp is
 * max(anchor, started_at), so a started_at near now() would silently swallow the
 * residual and make a broken assertion look like a passing one.
 */
async function seedSbx(tag: string, o: SeedOpts): Promise<string> {
  const id = sbxId(tag);
  await pg!`INSERT INTO sandboxes
      (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_by,
       created_at, started_at, runtime, backup_s3_key, backup_interval_min, last_backup_at)
    VALUES (${id}, ${ORG}, ${TEMPLATE}, ${o.hostId ?? null}, ${o.state},
            ${o.cpu ?? 2}, ${o.ramMb ?? 2048}, ${o.diskGb ?? 4}, ${USER},
            now() - interval '1 hour', now() - interval '1 hour', 'microvm',
            ${o.backupS3Key ?? null}, ${o.backupIntervalMin ?? 0},
            ${o.lastBackupAgeMin == null ? null : pg!`now() - (${o.lastBackupAgeMin} || ' minutes')::interval`})`;
  await pg!`INSERT INTO sandbox_billing_watermark
      (sandbox_id, billed_through, storage_billed_through, updated_at)
    VALUES (${id},
            now() - (${o.agedSecs} || ' seconds')::interval,
            now() - (${o.agedSecs} || ' seconds')::interval,
            now())`;
  IDS.push(id);
  return id;
}

// ── readers ─────────────────────────────────────────────────────────────────

type Wm = { billed_through: Date; storage_billed_through: Date | null; finalized_at: Date | null };
async function wmark(id: string): Promise<Wm> {
  const [r] = await pg!`SELECT billed_through, storage_billed_through, finalized_at
                          FROM sandbox_billing_watermark WHERE sandbox_id = ${id}` as any[];
  return r as Wm;
}

type Ev = { cpu: number; ram: number; storage: number; n: number };
async function evsum(id: string): Promise<Ev> {
  const [r] = await pg!`
    SELECT COALESCE(SUM(quantity) FILTER (WHERE size_class = 'cpu'), 0)::float8      AS cpu,
           COALESCE(SUM(quantity) FILTER (WHERE size_class = 'ram_gib'), 0)::float8  AS ram,
           COALESCE(SUM(quantity) FILTER (WHERE size_class = 'storage'), 0)::float8  AS storage,
           count(*)::int AS n
      FROM billing_events WHERE sandbox_id = ${id}` as any[];
  return r as Ev;
}

async function sbxRow(id: string): Promise<any> {
  const [r] = await pg!`SELECT state, stopped_at, cpu, ram_mb, disk_gb, error_message
                          FROM sandboxes WHERE id = ${id}` as any[];
  return r;
}

const ms = (d: any) => new Date(d).getTime();

/**
 * Where the watermark sits RELATIVE TO stopped_at, answered by the database.
 *
 * Compared in SQL on purpose. Both columns hold microseconds in Postgres, and a
 * JS Date truncates to milliseconds — so `ms(watermark) === ms(row.stopped_at)`
 * compares the fix against its own truncation and is blind to a watermark
 * sitting up to 999 us below the transition instant. The production write does
 * round-trip through a JS Date (every one of these paths passes
 * `new Date(<RETURNING>.stopped_at)` as endAt), so the exact value owed is
 * stopped_at truncated to the millisecond, and that is what is asserted here —
 * against the stored values, at full precision, never through JS.
 */
async function wmarkVsStopped(id: string): Promise<{
  compute_exact: boolean; storage_exact: boolean;
  billed_txt: string; storage_txt: string; stopped_txt: string;
}> {
  const [r] = await pg!`
    SELECT (w.billed_through         = date_trunc('milliseconds', s.stopped_at)) AS compute_exact,
           (w.storage_billed_through = date_trunc('milliseconds', s.stopped_at)) AS storage_exact,
           w.billed_through::text         AS billed_txt,
           w.storage_billed_through::text AS storage_txt,
           s.stopped_at::text             AS stopped_txt
      FROM sandbox_billing_watermark w
      JOIN sandboxes s ON s.id = w.sandbox_id
     WHERE w.sandbox_id = ${id}` as any[];
  return r as any;
}

/**
 * The three assertions every hole owes, in one place.
 *
 * `secs` is derived from how far the watermark ACTUALLY moved, not from the
 * fixture's nominal age — the interval also covers however long the trigger took
 * to run, and a hand-written expected number would drift with machine speed.
 *
 * `replay` re-drives the REAL trigger (see the header): the same heartbeat, the
 * same completion, the same reconciler pass. It is required, not optional — the
 * idempotency claim is about the trigger, and there is no honest way to make it
 * without one.
 */
async function assertSettled(
  id: string,
  at: Date,
  shape: { cpu: number; ramMb: number; diskGb: number },
  before: Wm,
  opts: { compute?: boolean; replay: () => Promise<void> },
): Promise<void> {
  const compute = opts.compute ?? true;
  const after = await wmark(id);
  // 1. THE WATERMARK LANDED ON THE TRANSITION INSTANT — not now(), not the old
  //    anchor. Billing to now() from a later cycle is the over-bill the fenced
  //    primitive exists to prevent; leaving the anchor put is the lost residual.
  //    Asked of the database, against the stored stopped_at: see wmarkVsStopped.
  const w = await wmarkVsStopped(id);
  expect(w.storage_exact,
    `storage watermark must reach the transition instant — watermark=${w.storage_txt} stopped_at=${w.stopped_txt}`)
    .toBe(true);
  if (compute) {
    expect(w.compute_exact,
      `compute watermark must reach the transition instant — watermark=${w.billed_txt} stopped_at=${w.stopped_txt}`)
      .toBe(true);
  }

  const secs = Math.floor((at.getTime() - ms(before.billed_through)) / 1000);
  expect(secs, 'the fixture must actually have an unsettled interval').toBeGreaterThan(0);

  // 2. THE ROWS EXIST, and for the whole residual.
  const ev = await evsum(id);
  expect(ev.storage, 'storage GiB-seconds for the residual')
    .toBeCloseTo(secs * shape.diskGb, -0.5);
  if (compute) {
    expect(ev.cpu, 'vCPU-seconds for the residual').toBeCloseTo(secs * shape.cpu, -0.5);
    expect(ev.ram, 'GiB-seconds of RAM for the residual')
      .toBeCloseTo(secs * (shape.ramMb / 1024), -0.5);
  } else {
    expect(ev.cpu, 'a non-compute transition must not bill cpu').toBe(0);
  }

  // 3. RE-DRIVING THE TRIGGER BILLS NOTHING MORE.
  //
  //    Not "call finalizeInterval again with endAt = the watermark": base == end
  //    makes boundedSecs 0, so that answer is billed=false on a never-settled
  //    sandbox too, and the assertion would hold with the compare-and-swap fence
  //    deleted outright. The retried heartbeat / duplicate completion / next
  //    reconciler pass is the thing that has to be safe, so run that, and read
  //    the money: row COUNT and every summed quantity must be unchanged, and the
  //    watermark — which anything billable would have had to move — must not have
  //    moved either.
  await opts.replay();
  const ev2 = await evsum(id);
  expect(ev2.n, 're-driving the trigger must add no billing_events rows').toBe(ev.n);
  expect(ev2.cpu, 're-driving the trigger must add no vCPU-seconds').toBe(ev.cpu);
  expect(ev2.ram, 're-driving the trigger must add no RAM GiB-seconds').toBe(ev.ram);
  expect(ev2.storage, 're-driving the trigger must add no storage GiB-seconds').toBe(ev.storage);
  const after2 = await wmark(id);
  expect(ms(after2.billed_through), 'the compute watermark must not move on the replay')
    .toBe(ms(after.billed_through));
  expect(ms(after2.storage_billed_through), 'the storage watermark must not move on the replay')
    .toBe(ms(after.storage_billed_through));
  // AND THE TRANSITION INSTANT ITSELF MUST NOT MOVE. This one is load-bearing,
  // not decoration. A replay that re-runs the transition writes stopped_at =
  // NOW() again, and quantities alone will not see it: the replay lands
  // milliseconds later, so boundedSecs floors the re-billed interval to 0 s and
  // no row is written — this run. In production the retry is 10 s later and the
  // very same re-stamp bills 10 s a second time, forever, once per cycle. A
  // moved stopped_at is also what makes a later terminal flush settle from the
  // wrong anchor. Compared in SQL against the stored value, at microsecond
  // resolution, for the reason wmarkVsStopped exists.
  const w2 = await wmarkVsStopped(id);
  expect(w2.stopped_txt,
    're-driving the trigger must not re-stamp the transition instant').toBe(w.stopped_txt);
}

// ── 1. phantom reap on the heartbeat ────────────────────────────────────────

dbTest('1. the heartbeat phantom reaper settles the interval it ends', async () => {
  const H = await seedHost('ph', { ip: '203.0.113.11' });
  const S = await seedSbx('phantom', { state: 'running', hostId: H, agedSecs: 40 });
  const before = await wmark(S);

  // The host reports it owns NOTHING. That is the reaper's whole trigger: the
  // DB says 'running', the host says the CH is gone.
  //
  // Since 2026-09-16 absence must be SUSTAINED: one heartbeat without the id
  // no longer reaps (four live VMs on prod node-5 were killed by exactly that).
  // The reaper tracks when each id was last listed and when the host first
  // reported to this process; a never-listed id is a phantom once the host has
  // been reporting for PHANTOM_ABSENCE_MS. Prime that clock 61 s in the past so
  // this test keeps exercising the reap itself, not the grace window.
  _resetPhantomTrackingForTests();
  phantomsAfterSustainedAbsence([], H, [], Date.now() - 61_000);
  const heartbeat = () => app.request(`/h/${H}/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-host-id': H },
    body: JSON.stringify({ ownedSandboxes: [] }),
  });
  const res = await heartbeat();
  expect(res.status).toBe(200);

  const row = await sbxRow(S);
  expect(row.state).toBe('failed-start');
  expect(row.error_message).toContain('ownedSandboxes');
  expect(row.stopped_at, 'the reaper stamps the transition instant').not.toBeNull();

  await assertSettled(S, new Date(row.stopped_at), { cpu: 2, ramMb: 2048, diskGb: 4 }, before, {
    // THE REAL REPLAY: the host's next heartbeat, seconds later, reporting the
    // same empty inventory. Every heartbeat re-runs the reaper, so this is not a
    // hypothetical — it happens once per interval for as long as the row exists.
    // The reap UPDATE is gated on a LIVE state, so it matches nothing the second
    // time and the flush is never reached.
    replay: async () => { expect((await heartbeat()).status).toBe(200); },
  });
});

// ── 2. synthetic CH death on commands/complete ──────────────────────────────

dbTest('2. a synthetic CH-death settles the interval the dead hypervisor ended', async () => {
  const H = await seedHost('ch', { ip: '203.0.113.12' });
  const S = await seedSbx('chdeath', { state: 'running', hostId: H, agedSecs: 35 });
  const before = await wmark(S);

  const reportDeath = () => app.request(`/h/${H}/commands/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-host-id': H },
    body: JSON.stringify({
      commandId: `synthetic-death-${S}`,
      status: 'failed',
      sandboxStateUpdate: { sandboxId: S, state: 'failed-start', errorMessage: 'host-agent: CH process exited' },
    }),
  });
  const res = await reportDeath();
  expect(res.status).toBe(200);
  expect((await res.json() as any).applied).toBe(true);

  const row = await sbxRow(S);
  expect(row.state).toBe('failed-start');
  expect(row.stopped_at).not.toBeNull();

  await assertSettled(S, new Date(row.stopped_at), { cpu: 2, ramMb: 2048, diskGb: 4 }, before, {
    // THE REAL REPLAY: the identical synthetic-death completion arriving twice.
    // The host-agent retries a completion whose response it did not see, and a
    // CH death has no host_commands row to dedupe against — the only fence is
    // the state gate inside the UPDATE. So this must come back applied=false,
    // and it must not bill a second time.
    replay: async () => {
      const dup = await reportDeath();
      expect(dup.status).toBe(200);
      expect((await dup.json() as any).applied,
        'a duplicate synthetic-death must not re-apply the transition').toBe(false);
    },
  });
});

// ── 3. stuck 'stopping' converge ────────────────────────────────────────────

dbTest("3. the stuck-'stopping' converge runs the stop flush nobody else will", async () => {
  const H = await seedHost('stuck', { ip: '203.0.113.13' });
  const S = await seedSbx('stopping', { state: 'stopping', hostId: null, agedSecs: 45 });
  // The driving stop command, terminal and settled (finished > 3 min ago) — that
  // pair is what makes the row 'stuck' rather than merely in flight.
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, finished_at, attempts, max_attempts)
            VALUES (${`cmd_bhole_${RUN}_stop`}, ${H}, ${S}, 'sandbox.stop', ${pg!.json({ sandboxId: S })},
                    'failed', now() - interval '20 minutes', now() - interval '10 minutes', 1, 1)`;
  const before = await wmark(S);

  // The converge only fires on a GUEST-DEAD verdict — 'host-unreachable' is
  // deliberately not enough to converge (it re-drives the stop instead). There
  // is no guest to dial here, so the verdict is injected. Restored immediately:
  // nothing else in this run may inherit it.
  //
  // The stub is module-wide while it is installed, which is precisely why the
  // pass below is given S: unscoped it would converge — and bill — every wedged
  // 'stopping' row in this database on a verdict that was fabricated for one
  // fixture.
  const real = await import('./invmAgent');
  const convergeOnlyOurs = async () => {
    mock.module('./invmAgent', () => ({ ...real, pingInvm: async () => 'guest-dead' }));
    try {
      await reconcileStuckTransitions(S);
    } finally {
      mock.module('./invmAgent', () => ({ ...real }));
    }
  };
  await convergeOnlyOurs();

  const row = await sbxRow(S);
  expect(row.state).toBe('stopped');
  expect(row.stopped_at).not.toBeNull();

  // computeUntil is TRUE here and that is the point: 'stopping' is a compute
  // state, so these are cpu+ram seconds, not storage-only ones.
  await assertSettled(S, new Date(row.stopped_at), { cpu: 2, ramMb: 2048, diskGb: 4 }, before, {
    // THE REAL REPLAY: the next reconciler cycle, 10 s later, over the same row
    // with the same guest-dead verdict. This pass runs continuously in
    // production, so it re-reaches every row it ever converged. The selection
    // query only admits stopping/starting/resuming, so the converged row drops
    // out of it and the flush is never reached a second time.
    replay: convergeOnlyOurs,
  });
});

// ── 4. host loss, no backup ─────────────────────────────────────────────────

dbTest('4. host-loss failover stamps stopped_at and settles instead of billing forever', async () => {
  // 'lost' plus a heartbeat well past HOST_LOST_GRACE_MS (10 min) — the exact
  // condition §1.5 acts on.
  const H = await seedHost('lost', { ip: '203.0.113.14', state: 'lost', heartbeatAgeS: 3600 });
  const S = await seedSbx('hostloss', { state: 'running', hostId: H, agedSecs: 50 });
  const before = await wmark(S);

  // Scoped to this suite's own sandbox: §1.5 SETTLES every row it converges, so
  // an unscoped call from a test bills every lost-host sandbox in the database.
  await reconcileLostHostSandboxes(S);

  const row = await sbxRow(S);
  expect(row.state).toBe('failed-start');
  expect(row.error_message).toContain('no backup configured');
  // THE MISSING STAMP. Without it the terminal flush on a later DELETE computes
  // endAt = new Date(0) and bills nothing at all — not even the storage that
  // rootfs is still occupying on the (possibly recoverable) host.
  expect(row.stopped_at, 'the no-backup branch must stamp the transition instant').not.toBeNull();

  await assertSettled(S, new Date(row.stopped_at), { cpu: 2, ramMb: 2048, diskGb: 4 }, before, {
    // THE REAL REPLAY: the next cycle. The host stays 'lost' — that is the whole
    // scenario — so this pass re-runs against the same dead host every 10 s for
    // as long as it is down. Note the no-backup UPDATE itself carries NO state
    // guard (`WHERE id = ...` and nothing else); the only thing keeping it from
    // re-stamping stopped_at and re-billing is the live-state filter in the
    // selection query above it, so this is the assertion that holds that filter
    // in place.
    replay: () => reconcileLostHostSandboxes(S),
  });
});

// ── 4b. host loss, backup too stale to restore ──────────────────────────────

dbTest('4b. the stale-backup refusal settles too — same transition, different reason', async () => {
  const H = await seedHost('stale', { ip: '203.0.113.15', state: 'lost', heartbeatAgeS: 3600 });
  const S = await seedSbx('stalebk', {
    state: 'running', hostId: H, agedSecs: 30,
    backupS3Key: 'local/backups/bhole/stale.tar', backupIntervalMin: 10, lastBackupAgeMin: 600,
  });
  const before = await wmark(S);

  await reconcileLostHostSandboxes(S);

  const row = await sbxRow(S);
  expect(row.state).toBe('failed-start');
  expect(row.error_message).toContain('backup too stale');
  await assertSettled(S, new Date(row.stopped_at), { cpu: 2, ramMb: 2048, diskGb: 4 }, before, {
    // Same replay, different branch: the backup does not get any fresher, so the
    // next cycle re-derives the identical stale verdict.
    replay: () => reconcileLostHostSandboxes(S),
  });
});

// ── 5. migration claim ──────────────────────────────────────────────────────

dbTest('5. the migrate claim settles compute before "migrating" makes it unbillable', async () => {
  const SRC = await seedHost('msrc', { ip: '203.0.113.21', family: 'skylake-bhole' });
  const TGT = await seedHost('mtgt', { ip: '203.0.113.22', family: 'skylake-bhole' });
  const S = await seedSbx('migrate', { state: 'running', hostId: SRC, agedSecs: 55 });
  const before = await wmark(S);

  // The migration cannot complete: Step 1 waits for a host that will never
  // report the stop, so it throws and rolls the row back to 'running'. That is
  // the case worth asserting — the settlement must survive the rollback, and the
  // rolled-back row must not then be re-billed for the same seconds.
  //
  // Started, not awaited, so the DUPLICATE can be driven while the claim is
  // genuinely held — see below. Step 1's wait is 30 s, so the window is wide.
  const migrating = migrateSandbox(S, { targetHostId: TGT });

  // THE REAL REPLAY, and it has to happen here: a second migration of the same
  // sandbox, arriving while the first still owns the claim. That is the
  // production duplicate (two drains, or an operator retrying a call whose
  // response never came), and re-running finalizeInterval with endAt = the
  // watermark would not be it — base == end makes boundedSecs 0, so that answer
  // is billed=false with or without a fence.
  //
  // Wait until the claim has landed AND its flush has been written, so the
  // comparison is against the settled state and not a race with it.
  let claimSettled = false;
  for (let i = 0; i < 400 && !claimSettled; i++) {
    const [c] = await pg!`SELECT s.state, w.billed_through
                            FROM sandboxes s JOIN sandbox_billing_watermark w ON w.sandbox_id = s.id
                           WHERE s.id = ${S}` as any[];
    claimSettled = c?.state === 'migrating' && ms(c.billed_through) > ms(before.billed_through);
    if (!claimSettled) await new Promise((r) => setTimeout(r, 50));
  }
  expect(claimSettled, 'the claim must flip the row to migrating and settle compute').toBe(true);
  const evClaim = await evsum(S);
  const wmClaim = await wmark(S);
  // The claim is one conditional UPDATE over state IN ('running','stopped'), so
  // the duplicate is refused before it can reach the flush at all.
  await expect(migrateSandbox(S, { targetHostId: TGT })).rejects.toThrow(/can't migrate/);
  const evDup = await evsum(S);
  expect(evDup.n, 'a duplicate migrate must add no billing_events rows').toBe(evClaim.n);
  expect(evDup.cpu, 'a duplicate migrate must add no vCPU-seconds').toBe(evClaim.cpu);
  expect(evDup.ram, 'a duplicate migrate must add no RAM GiB-seconds').toBe(evClaim.ram);
  expect(evDup.storage, 'a duplicate migrate must add no storage GiB-seconds').toBe(evClaim.storage);
  expect(ms((await wmark(S)).billed_through), 'nor may it move the watermark')
    .toBe(ms(wmClaim.billed_through));

  await expect(migrating).rejects.toThrow();

  const after = await wmark(S);
  const at = new Date(ms(after.billed_through));
  expect(at.getTime(), 'the compute watermark must have moved at the claim')
    .toBeGreaterThan(ms(before.billed_through));
  // Bounded by the claim, not by when the migration gave up ~30 s later: the
  // instant is captured by the claiming UPDATE itself.
  expect(at.getTime()).toBeLessThan(ms(before.billed_through) + 55_000 + 20_000);

  const row = await sbxRow(S);
  // The rollback put it back in a resting state (the stop was already enqueued,
  // so 'stopped' is the honest landing place). What matters here is that it is
  // no longer claimed, and that the settlement above outlived the rollback.
  expect(row.state, 'the claim must not survive a failed migration').not.toBe('migrating');

  const secs = Math.floor((at.getTime() - ms(before.billed_through)) / 1000);
  const ev = await evsum(S);
  expect(ev.cpu, 'the compute residual the claim would otherwise forfeit')
    .toBeCloseTo(secs * 2, -0.5);
  expect(ev.ram).toBeCloseTo(secs * 2, -0.5);

  // The rollback is itself a second chance to double-bill: it moves the row out
  // of 'migrating' and re-enqueues a stop. Nothing may have been added since the
  // duplicate ran, and the watermark must still stand where the claim put it.
  expect(ev.n, 'the rollback must not have added billing_events rows').toBe(evClaim.n);
  expect(ev.cpu).toBe(evClaim.cpu);
  expect(ev.ram).toBe(evClaim.ram);
  expect(ev.storage).toBe(evClaim.storage);
  expect(ms(after.billed_through), 'the rollback must not move the watermark either')
    .toBe(ms(wmClaim.billed_through));
});

// ── 6. clone / fork billing anchor ──────────────────────────────────────────

dbTest('6. a clone writes its billing anchor in the SAME transaction as the child row', async () => {
  const H = await seedHost('clone', { ip: '203.0.113.31' });
  const SRC = await seedSbx('clonesrc', { state: 'running', hostId: H, agedSecs: 5 });
  const snapId = `snap_bhole_${RUN}`;
  await pg!`INSERT INTO snapshots (id, sandbox_id, manifest_key, manifest_signature, size_bytes, unique_bytes, created_at)
            VALUES (${snapId}, ${SRC}, ${`local://${SRC}/${snapId}`}, 'unsigned-v1', 0, 0, now())`;

  const res = await app.request(`/v1/sandboxes/${SRC}/clone`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  const txt = await res.text();
  expect(res.status, txt).toBe(201);
  const child = JSON.parse(txt).id as string;
  IDS.push(child);

  // xmin IS the assertion. A watermark written after the commit is a different
  // transaction id, and the gap between the two is the window in which a crash
  // left a RUNNING child billing $0 until the reconciler adopted it at now() —
  // forfeiting everything it ran before that. Same-xmin means the window does
  // not exist.
  const [r] = await pg!`
    SELECT (s.xmin::text = w.xmin::text) AS same_tx
      FROM sandboxes s
      JOIN sandbox_billing_watermark w ON w.sandbox_id = s.id
     WHERE s.id = ${child}` as any[];
  expect(r, 'the clone must have a watermark at all').toBeTruthy();
  expect(r.same_tx, 'sandbox row and billing anchor must be one write').toBe(true);
});

// ── 7. resize re-pricing unsettled storage ──────────────────────────────────

dbTest('7. resize settles the outstanding storage at the OLD disk before growing it', async () => {
  const H = await seedHost('resize', { ip: '203.0.113.41' });
  // 2 GiB now, 8 GiB after (the org tier caps a sandbox at 10). Without the
  // flush the whole 60 s residual prices at 8 — a 4x over-bill on that interval,
  // always in the same direction, because a resize can only grow the disk.
  const S = await seedSbx('resize', { state: 'stopped', hostId: H, agedSecs: 60, diskGb: 2 });
  const before = await wmark(S);

  const resize = () => app.request(`/v1/sandboxes/${S}/resize`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cpu: 2, ram_mb: 2048, disk_gb: 8 }),
  });
  const res = await resize();
  expect(res.status, await res.text()).toBe(200);

  const row = await sbxRow(S);
  expect(row.disk_gb).toBe(8);   // the rewrite really happened

  const after = await wmark(S);
  const secs = Math.floor((ms(after.storage_billed_through) - ms(before.storage_billed_through)) / 1000);
  expect(secs, 'the storage watermark must have moved past the residual').toBeGreaterThanOrEqual(60);

  const ev = await evsum(S);
  // Priced at 2, the shape that actually held the bytes — NOT at 40.
  expect(ev.storage, 'the residual must price at the OLD disk_gb').toBeCloseTo(secs * 2, -0.5);
  expect(ev.storage, 'and must be nowhere near the NEW disk_gb').toBeLessThan(secs * 8 * 0.75);
  // A stopped box owes no compute, and the resize claim moved it to 'starting',
  // which is not a compute state either.
  expect(ev.cpu, 'a resize must not bill compute').toBe(0);

  // THE REAL REPLAY: the identical POST again, which is what a retrying client
  // (or a double-click) actually sends. NOT finalizeInterval with endAt = the
  // watermark this resize just advanced to — base == end makes boundedSecs 0, so
  // that call answers billed=false on a sandbox that has never been settled at
  // all, and would keep answering it with the compare-and-swap fence deleted.
  //
  // The fence at this door is the resize claim: one conditional UPDATE that only
  // matches a stopped|failed-start row, and the first resize left this one
  // 'starting'. So the duplicate is refused before it reaches the flush, and the
  // 409 is asserted by CODE — a 400/402/404 would also "add no billing rows",
  // for reasons that would say nothing about idempotency.
  const dup = await resize();
  const dupBody = await dup.json() as any;
  expect(dup.status, JSON.stringify(dupBody)).toBe(409);
  expect(dupBody.code ?? dupBody.error, 'refused by the resize claim, not by anything else')
    .toBe('sandbox_not_resizable');

  const ev2 = await evsum(S);
  expect(ev2.n, 'a duplicate resize must add no billing_events rows').toBe(ev.n);
  expect(ev2.storage, 'a duplicate resize must add no storage GiB-seconds').toBe(ev.storage);
  expect(ev2.cpu, 'a duplicate resize must add no vCPU-seconds').toBe(ev.cpu);
  expect(ms((await wmark(S)).storage_billed_through), 'nor may it move the storage watermark')
    .toBe(ms(after.storage_billed_through));
});
