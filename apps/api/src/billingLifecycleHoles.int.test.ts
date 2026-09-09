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
// (not now(), not the old anchor), billing rows exist for the residual, and a
// second settlement of the same interval bills nothing more.
//
// Run:
//   DATABASE_URL=... bun test src/billingLifecycleHoles.int.test.ts

import { expect, beforeAll, afterAll, mock, setDefaultTimeout } from 'bun:test';
import { Hono } from 'hono';
import postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeCreditAccount, cleanupOrg } from './test/factories';
import { setConfig, loadConfig, cfgBool, K } from './config';
import { finalizeInterval, type Spec } from './billingFinalize';
import { hostsRoute } from './api/hosts';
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
const specOf = (id: string, cpu: number, ramMb: number, diskGb: number): Spec =>
  ({ sandboxId: id, orgId: ORG, userId: USER, cpu, ramMb, diskGb });

/**
 * The three assertions every hole owes, in one place.
 *
 * `secs` is derived from how far the watermark ACTUALLY moved, not from the
 * fixture's nominal age — the interval also covers however long the trigger took
 * to run, and a hand-written expected number would drift with machine speed.
 */
async function assertSettled(
  id: string,
  at: Date,
  shape: { cpu: number; ramMb: number; diskGb: number },
  before: Wm,
  opts: { compute: boolean } = { compute: true },
): Promise<void> {
  const after = await wmark(id);
  // 1. THE WATERMARK LANDED ON THE TRANSITION INSTANT — not now(), not the old
  //    anchor. Billing to now() from a later cycle is the over-bill the fenced
  //    primitive exists to prevent; leaving the anchor put is the lost residual.
  expect(ms(after.storage_billed_through), 'storage watermark must reach the transition instant')
    .toBe(at.getTime());
  if (opts.compute) {
    expect(ms(after.billed_through), 'compute watermark must reach the transition instant')
      .toBe(at.getTime());
  }

  const secs = Math.floor((at.getTime() - ms(before.billed_through)) / 1000);
  expect(secs, 'the fixture must actually have an unsettled interval').toBeGreaterThan(0);

  // 2. THE ROWS EXIST, and for the whole residual.
  const ev = await evsum(id);
  expect(ev.storage, 'storage GiB-seconds for the residual')
    .toBeCloseTo(secs * shape.diskGb, -0.5);
  if (opts.compute) {
    expect(ev.cpu, 'vCPU-seconds for the residual').toBeCloseTo(secs * shape.cpu, -0.5);
    expect(ev.ram, 'GiB-seconds of RAM for the residual')
      .toBeCloseTo(secs * (shape.ramMb / 1024), -0.5);
  } else {
    expect(ev.cpu, 'a non-compute transition must not bill cpu').toBe(0);
  }

  // 3. A SECOND SETTLEMENT OF THE SAME INTERVAL BILLS NOTHING. The watermark is
  //    claimed by compare-and-swap, so the loser writes nothing at all — this is
  //    what makes it safe for a retried heartbeat, a duplicate completion or the
  //    reconciler arriving behind the same transition.
  const again = await finalizeInterval({
    spec: specOf(id, shape.cpu, shape.ramMb, shape.diskGb),
    endAt: at, computeUntil: opts.compute, terminal: false,
  });
  expect(again.billed, 'the same interval must not be billable twice').toBe(false);
  const ev2 = await evsum(id);
  expect(ev2.n, 'no extra billing_events rows from the replay').toBe(ev.n);
}

// ── 1. phantom reap on the heartbeat ────────────────────────────────────────

dbTest('1. the heartbeat phantom reaper settles the interval it ends', async () => {
  const H = await seedHost('ph', { ip: '203.0.113.11' });
  const S = await seedSbx('phantom', { state: 'running', hostId: H, agedSecs: 40 });
  const before = await wmark(S);

  // The host reports it owns NOTHING. That is the reaper's whole trigger: the
  // DB says 'running', the host says the CH is gone.
  const res = await app.request(`/h/${H}/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-host-id': H },
    body: JSON.stringify({ ownedSandboxes: [] }),
  });
  expect(res.status).toBe(200);

  const row = await sbxRow(S);
  expect(row.state).toBe('failed-start');
  expect(row.error_message).toContain('ownedSandboxes');
  expect(row.stopped_at, 'the reaper stamps the transition instant').not.toBeNull();

  await assertSettled(S, new Date(row.stopped_at), { cpu: 2, ramMb: 2048, diskGb: 4 }, before);
});

// ── 2. synthetic CH death on commands/complete ──────────────────────────────

dbTest('2. a synthetic CH-death settles the interval the dead hypervisor ended', async () => {
  const H = await seedHost('ch', { ip: '203.0.113.12' });
  const S = await seedSbx('chdeath', { state: 'running', hostId: H, agedSecs: 35 });
  const before = await wmark(S);

  const res = await app.request(`/h/${H}/commands/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-host-id': H },
    body: JSON.stringify({
      commandId: `synthetic-death-${S}`,
      status: 'failed',
      sandboxStateUpdate: { sandboxId: S, state: 'failed-start', errorMessage: 'host-agent: CH process exited' },
    }),
  });
  expect(res.status).toBe(200);
  expect((await res.json() as any).applied).toBe(true);

  const row = await sbxRow(S);
  expect(row.state).toBe('failed-start');
  expect(row.stopped_at).not.toBeNull();

  await assertSettled(S, new Date(row.stopped_at), { cpu: 2, ramMb: 2048, diskGb: 4 }, before);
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
  const real = await import('./invmAgent');
  mock.module('./invmAgent', () => ({ ...real, pingInvm: async () => 'guest-dead' }));
  try {
    await reconcileStuckTransitions();
  } finally {
    mock.module('./invmAgent', () => ({ ...real }));
  }

  const row = await sbxRow(S);
  expect(row.state).toBe('stopped');
  expect(row.stopped_at).not.toBeNull();

  // computeUntil is TRUE here and that is the point: 'stopping' is a compute
  // state, so these are cpu+ram seconds, not storage-only ones.
  await assertSettled(S, new Date(row.stopped_at), { cpu: 2, ramMb: 2048, diskGb: 4 }, before);
});

// ── 4. host loss, no backup ─────────────────────────────────────────────────

dbTest('4. host-loss failover stamps stopped_at and settles instead of billing forever', async () => {
  // 'lost' plus a heartbeat well past HOST_LOST_GRACE_MS (10 min) — the exact
  // condition §1.5 acts on.
  const H = await seedHost('lost', { ip: '203.0.113.14', state: 'lost', heartbeatAgeS: 3600 });
  const S = await seedSbx('hostloss', { state: 'running', hostId: H, agedSecs: 50 });
  const before = await wmark(S);

  await reconcileLostHostSandboxes();

  const row = await sbxRow(S);
  expect(row.state).toBe('failed-start');
  expect(row.error_message).toContain('no backup configured');
  // THE MISSING STAMP. Without it the terminal flush on a later DELETE computes
  // endAt = new Date(0) and bills nothing at all — not even the storage that
  // rootfs is still occupying on the (possibly recoverable) host.
  expect(row.stopped_at, 'the no-backup branch must stamp the transition instant').not.toBeNull();

  await assertSettled(S, new Date(row.stopped_at), { cpu: 2, ramMb: 2048, diskGb: 4 }, before);
});

// ── 4b. host loss, backup too stale to restore ──────────────────────────────

dbTest('4b. the stale-backup refusal settles too — same transition, different reason', async () => {
  const H = await seedHost('stale', { ip: '203.0.113.15', state: 'lost', heartbeatAgeS: 3600 });
  const S = await seedSbx('stalebk', {
    state: 'running', hostId: H, agedSecs: 30,
    backupS3Key: 'local/backups/bhole/stale.tar', backupIntervalMin: 10, lastBackupAgeMin: 600,
  });
  const before = await wmark(S);

  await reconcileLostHostSandboxes();

  const row = await sbxRow(S);
  expect(row.state).toBe('failed-start');
  expect(row.error_message).toContain('backup too stale');
  await assertSettled(S, new Date(row.stopped_at), { cpu: 2, ramMb: 2048, diskGb: 4 }, before);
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
  await expect(migrateSandbox(S, { targetHostId: TGT })).rejects.toThrow();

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

  const again = await finalizeInterval({
    spec: specOf(S, 2, 2048, 4), endAt: at, computeUntil: true, terminal: false,
  });
  expect(again.billed, 'the claim interval must not be billable twice').toBe(false);
  expect((await evsum(S)).n).toBe(ev.n);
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

  const res = await app.request(`/v1/sandboxes/${S}/resize`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cpu: 2, ram_mb: 2048, disk_gb: 8 }),
  });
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

  const again = await finalizeInterval({
    spec: specOf(S, 2, 2048, 2), endAt: new Date(ms(after.storage_billed_through)),
    computeUntil: false, terminal: false,
  });
  expect(again.billed, 'the settled storage interval must not be billable twice').toBe(false);
  expect((await evsum(S)).n).toBe(ev.n);
});
