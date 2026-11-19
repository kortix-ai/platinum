// Volumes in the bill, against real rows: a root volume's disk is billed once
// (by the volume meter), volume spend counts wherever spend is read, the
// reconciler accounts for volume debits on their own, and only measured bytes
// are billed, back to when their commits landed.
//
// Run:
//   DATABASE_URL=... bun test src/volumeBilling.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeCreditAccount, cleanupOrg } from './test/factories';
import { K, loadConfig, setConfig, __setPolicyForTest, __resetPolicyForTest } from './config';
import { gather, readConfig } from '../scripts/alert-cron';
import { objectStorageForFile } from './test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

const ACTOR = 'volumeBilling.int';
let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
const SBX: string[] = [];
const VOLS: string[] = [];
const RUN = `${process.pid}_${Date.now().toString(36)}`;
let configSnapshot: Array<{ key: string; value: unknown; updated_by: string; updated_at: string }> = [];
const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_RESUME_AT, K.COMPACT_READ_FROM, K.STORAGE_PRICE,
                  K.BILL_STORAGE, K.BILLING_ENFORCED, 'billing.max_arrears_secs',
                  K.BILL_VOLUMES, K.VOLUME_PRICE, K.ENFORCE_ORG_ALLOWLIST] as const;
const GIB = 1024 ** 3;
const HOUR = 3_600_000;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  configSnapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at
                              FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  await pg`DELETE FROM app_config WHERE key IN (${K.BILLING_RESUME_AT}, ${K.COMPACT_READ_FROM})`;
  __resetPolicyForTest();
  await setConfig(K.BILLING_WRITE_MODE, 'events', ACTOR);
  await setConfig(K.BILLING_ENFORCED, false, ACTOR);
  await setConfig(K.BILL_STORAGE, true, ACTOR);
  __setPolicyForTest(K.STORAGE_PRICE, 72);
  __setPolicyForTest(K.MAX_ARREARS_SECS, 86_400);
  await loadConfig();
  ORG = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, 100_000_000);
  TPL = await makeTemplate(pg);
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM volume_mounts WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volume_billing_usage WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volumes WHERE org_id = ${ORG}`;
  for (const id of SBX) {
    await pg`DELETE FROM billing_events WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}`;
  __resetPolicyForTest();
  for (const row of configSnapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
}, 60_000);

/** A stopped sandbox with a 10 GiB disk whose storage watermark is `behindSecs` old. */
async function stoppedSandbox(behindSecs: number): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL }, { state: 'stopped', diskGb: 10 });
  SBX.push(id);
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = now() - (${behindSecs} || ' seconds')::interval,
                   storage_billed_through = now() - (${behindSecs} || ' seconds')::interval
             WHERE sandbox_id = ${id}`;
  return id;
}

/** A v1 volume mounted at / by `sandboxId`: the sandbox boots from it. */
async function rootMount(sandboxId: string, opts: { ended?: boolean } = {}): Promise<string> {
  const vol = `vol_vb_${RUN}_${VOLS.length}`;
  VOLS.push(vol);
  await pg!`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, mount_path, attached_to)
            VALUES (${vol}, ${ORG}, ${'root-' + vol.slice(-12)}, 10, 'available', 'vol', 'vold', '/', ${sandboxId})`;
  await pg!`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, mount_path, state, unmounted_at)
            VALUES (${'vm_' + vol}, ${vol}, ${ORG}, ${sandboxId}, '/', ${opts.ended ? 'unmounted' : 'parked'},
                    ${opts.ended ? new Date().toISOString() : null}::timestamptz)`;
  return vol;
}

const storageRows = async (id: string) => Number((await pg!`
  SELECT count(*)::int AS n FROM billing_events
   WHERE sandbox_id = ${id} AND event_type = 'sandbox.uptime' AND size_class = 'storage'` as any[])[0].n);

dbTest('a root-volume sandbox is not billed for disk_gb: the volume meter owns its bytes', async () => {
  const { sampleUptime } = await import('./billing');
  const { finalizeInterval } = await import('./billingFinalize');
  const plain = await stoppedSandbox(600);
  const root = await stoppedSandbox(600);
  await rootMount(root);
  await sampleUptime(undefined, { orgId: ORG });
  expect(await storageRows(plain)).toBeGreaterThan(0);
  expect(await storageRows(root)).toBe(0);

  // The delete flush, after the delete already ended the mount: still the
  // volume's disk, so still not billed here.
  const gone = await stoppedSandbox(600);
  await rootMount(gone, { ended: true });
  const res = await finalizeInterval({
    spec: { sandboxId: gone, orgId: ORG, userId: null, cpu: 1, ramMb: 512, diskGb: 10 },
    endAt: new Date(), computeUntil: false, terminal: true,
  });
  expect(res.storageSecs).toBeGreaterThan(0);
  expect(await storageRows(gone)).toBe(0);
}, 60_000);

dbTest('a root-volume sandbox still settles its storage, at zero, so the unsettled alert stays quiet', async () => {
  const { sampleUptime } = await import('./billing');
  // Storage watermarks a week behind; compute current. Both sandboxes boot from
  // a root volume, so nothing is owed for their disk, but it must be settled.
  const behindSecs = 7 * 86_400;
  const running = await makeSandbox(pg!, { orgId: ORG, templateId: TPL }, { state: 'running', diskGb: 10 });
  const stopped = await makeSandbox(pg!, { orgId: ORG, templateId: TPL }, { state: 'stopped', diskGb: 10 });
  SBX.push(running, stopped);
  for (const id of [running, stopped]) {
    await rootMount(id);
    await pg!`UPDATE sandbox_billing_watermark
                 SET billed_through = now() - interval '30 seconds',
                     storage_billed_through = now() - (${behindSecs} || ' seconds')::interval
               WHERE sandbox_id = ${id}`;
  }
  const storageAge = async (id: string) => Number((await pg!`
    SELECT EXTRACT(EPOCH FROM now() - storage_billed_through)::float8 AS age
      FROM sandbox_billing_watermark WHERE sandbox_id = ${id}` as any[])[0].age);
  const storageWm = async (id: string) => String((await pg!`
    SELECT storage_billed_through::text AS t FROM sandbox_billing_watermark WHERE sandbox_id = ${id}` as any[])[0].t);

  await sampleUptime(undefined, { orgId: ORG });
  const first = { running: await storageWm(running), stopped: await storageWm(stopped) };
  expect(await storageAge(running)).toBeLessThan(60);
  expect(await storageAge(stopped)).toBeLessThan(60);

  await Bun.sleep(1100);
  await sampleUptime(undefined, { orgId: ORG });
  expect(Date.parse(await storageWm(running))).toBeGreaterThan(Date.parse(first.running));
  expect(Date.parse(await storageWm(stopped))).toBeGreaterThan(Date.parse(first.stopped));

  // Compute is still billed; disk storage is not, by the sandbox meter.
  expect(await storageRows(running)).toBe(0);
  expect(await storageRows(stopped)).toBe(0);
  const [c] = await pg!`SELECT count(*)::int AS n FROM billing_events
                         WHERE sandbox_id = ${running} AND size_class IN ('cpu', 'ram_gib')` as any[];
  expect(c.n).toBeGreaterThan(0);

  // The alert's own query: neither sandbox is the oldest unsettled watermark.
  const { metrics } = await gather(pg!, readConfig({}));
  expect(Number(metrics.billingUnsettledSec)).toBeLessThan(behindSecs);
}, 60_000);

/** The volume meter on, debiting, at $1 per GiB-hour. */
async function billVolumes(): Promise<void> {
  await setConfig(K.BILL_VOLUMES, true, ACTOR);
  await setConfig(K.VOLUME_PRICE, 1_000_000, ACTOR);
  await setConfig(K.ENFORCE_ORG_ALLOWLIST, [], ACTOR);
  await setConfig(K.BILLING_ENFORCED, true, ACTOR);
  await loadConfig();
}

/**
 * Meter and DEBIT a 2 GiB volume for two hours at $1 per GiB-hour, through the
 * real settlement. Returns the volume id and what its receipts metered.
 */
async function meteredVolume(createdBy: string | null = null): Promise<{ vol: string; micros: number }> {
  const { sampleVolumeBilling } = await import('./volumeMetering');
  await billVolumes();
  const vol = `vol_vb_${RUN}_${VOLS.length}`;
  VOLS.push(vol);
  await pg!`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, unique_bytes, created_by)
            VALUES (${vol}, ${ORG}, ${'data-' + vol.slice(-12)}, 10, 'available', 'vol', 'vold', ${2 * GIB}, ${createdBy})`;
  // Settle two hours ahead rather than backdating: the meter never bills
  // before the epoch that turned it on.
  for (let i = 0; i < 3; i++) await sampleVolumeBilling({ now: new Date(Date.now() + 2 * HOUR) });
  const [r] = await pg!`SELECT COALESCE(SUM(amount_micros), 0)::bigint AS m FROM volume_billing_usage WHERE resource_id = ${vol}` as any[];
  return { vol, micros: Number(r.m) };
}

dbTest('volume spend counts in the org usage readers, the org spend limit and the activity list', async () => {
  const { getOrgUsage, getOrgPeriodUsage, getOrgUsageSeries } = await import('./billing');
  const { getUsageLimits } = await import('./spendLimits');
  const { getLedger } = await import('./credits');
  const { getVolumeUsage } = await import('./volumeMeteringUsage');
  const { micros } = await meteredVolume();
  // 2 GiB x 2 h x $1, give or take the settlement's millisecond edges.
  expect(Math.abs(micros - 4_000_000)).toBeLessThan(10_000);

  const monthStart = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1);
  const [inMonth] = await pg!`SELECT COALESCE(SUM(amount_micros), 0)::bigint AS m FROM volume_billing_usage
                               WHERE org_id = ${ORG} AND usage_day >= ${new Date(monthStart).toISOString().slice(0, 10)}` as any[];
  const period = await getOrgPeriodUsage(ORG, monthStart);
  expect(period.by_event['volume.storage/volume'].micros).toBe(Number(inMonth.m));
  // The first test's stopped sandbox metered some disk in this org too.
  const sandboxMicros = Object.entries(period.by_event)
    .filter(([k]) => k.startsWith('sandbox.')).reduce((a, [, v]: any) => a + v.micros, 0);
  expect(period.total_micros).toBeCloseTo(sandboxMicros + Number(inMonth.m), 6);
  // The org cap reads the same number.
  expect((await getUsageLimits(ORG)).periodSpendMicros).toBe(Math.round(period.total_micros));

  const window = await getOrgUsage(ORG, Date.now() - 30 * 86_400_000);
  expect(window.by_event['volume.storage/volume'].micros).toBeCloseTo(micros, 3);
  expect(window.by_event['volume.storage/volume'].units).toBeCloseTo(4, 2);
  const series = await getOrgUsageSeries(ORG, Date.now() - 86_400_000, 'hour');
  const charted = series.points.reduce((a: number, p: any) => a + p.cost_usd, 0);
  expect(Math.abs(charted * 1e6 - (micros + sandboxMicros))).toBeLessThan(10);

  // A second, smaller resource and a page of one: totals still cover both.
  const vols = await getVolumeUsage(ORG, { limit: 1, untilMs: Date.now() + 2 * 86_400_000 });
  expect(vols.resources.length).toBe(1);
  expect(vols.total_metered_micros).toBe(micros);

  const ledger = await getLedger(ORG, 10, { types: ['usage'] });
  expect(ledger.length).toBeGreaterThan(0);
  expect(ledger.every((r) => r.meter === 'volume_storage')).toBe(true);
}, 60_000);

dbTest('a volume\'s spend counts toward the member who created it, and trips that member\'s cap alone', async () => {
  const { getUserLimit, getUserLimitsBulk, refreshUserOverLimit, isUserOverLimit, __resetUserSpendGate } = await import('./userSpendLimits');
  const owner = `usr_vb_owner_${RUN}`, other = `usr_vb_other_${RUN}`;
  const { vol } = await meteredVolume(owner);
  const monthStart = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1);
  const [inMonth] = await pg!`SELECT COALESCE(SUM(amount_micros), 0)::bigint AS m FROM volume_billing_usage
                               WHERE resource_id = ${vol} AND usage_day >= ${new Date(monthStart).toISOString().slice(0, 10)}` as any[];
  const owed = Number(inMonth.m);
  expect(owed).toBeGreaterThan(0);
  // Shipped to the member's period row too, on its own column.
  const [g] = await pg!`SELECT accrued_micros::float8 AS a, volume_accrued_micros AS v FROM billing_usage_period_user
                         WHERE org_id = ${ORG} AND user_id = ${owner}` as any[];
  expect(Number(g.v)).toBe(owed);
  expect(Number(g.a)).toBe(0);

  expect((await getUserLimit(ORG, owner)).periodSpendMicros).toBe(owed);
  expect((await getUserLimit(ORG, other)).periodSpendMicros).toBe(0);
  const { byUser } = await getUserLimitsBulk(ORG);
  expect(byUser.get(owner)?.periodSpendMicros).toBe(owed);
  expect(byUser.has(other)).toBe(false);

  __resetUserSpendGate();
  for (const u of [owner, other]) {
    await pg!`INSERT INTO user_spend_limits (org_id, user_id, usage_limit_micros, period_start, alerted_mask, updated_at)
              VALUES (${ORG}, ${u}, ${owed}, ${new Date(monthStart).toISOString()}::timestamptz, 0, now())`;
    await refreshUserOverLimit(ORG, u);
  }
  expect(isUserOverLimit(ORG, owner)).toBe(true);
  expect(isUserOverLimit(ORG, other)).toBe(false);
  __resetUserSpendGate();
  await pg!`DELETE FROM user_spend_limits WHERE org_id = ${ORG}`;
}, 60_000);

dbTest('the reconciler matches volume debits to volume receipts, not to the sandbox period counter', async () => {
  const { reconcileAccruals } = await import('./billingReconcile');
  const { db } = await import('./db/client');
  const { vol } = await meteredVolume();
  // The org's sandbox counter for the month: metered, nothing debited. The
  // volume debits in the ledger must not be read as debits against it.
  const period = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
  await pg!`INSERT INTO billing_usage_period_org (org_id, period_start, accrued_micros, debited_micros, settle_count)
            VALUES (${ORG}, ${period}::timestamptz, 1000, 0, 1) ON CONFLICT DO NOTHING`;
  const clean = await reconcileAccruals(db, { limit: 1000 });
  expect(clean.findings.filter((f) => f.orgId === ORG)).toEqual([]);

  // A receipt that claims a debit the ledger never took is caught, on the volume side.
  const [day] = await pg!`SELECT max(usage_day) AS d FROM volume_billing_usage WHERE resource_id = ${vol}` as any[];
  await pg!`UPDATE volume_billing_usage SET debited_micros = debited_micros + 7 WHERE resource_id = ${vol} AND usage_day = ${day.d}`;
  const drift = (await reconcileAccruals(db, { limit: 1000 })).findings.filter((f) => f.orgId === ORG);
  expect(drift.length).toBe(1);
  expect(drift[0]).toMatchObject({ meter: 'volume', kind: 'ledger_mismatch' });
  expect(drift[0].debitedMicros - drift[0].ledgerUsageMicros).toBe(7);
}, 60_000);

// ── billed bytes between sweeps ───────────────────────────────────────────

const TIB = 1024 * GIB;
/** $1 per GiB-hour: byte-ms to micros. */
const micros = (bytes: number, ms: number) => (bytes / GIB) * (ms / HOUR) * 1_000_000;

/** A billed v1 volume last swept `sweptBytes` at `sweptAt` (none: never swept). */
async function sweptVolume(sweptBytes = 0, sweptAt: Date | null = null): Promise<string> {
  await billVolumes();
  const vol = `vol_vb_${RUN}_${VOLS.length}`;
  VOLS.push(vol);
  await pg!`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, unique_bytes, swept_bytes, swept_at)
            VALUES (${vol}, ${ORG}, ${'data-' + vol.slice(-12)}, 10, 'available', 'vol', 'vold', ${sweptBytes}, ${sweptBytes},
                    ${sweptAt?.toISOString() ?? null}::timestamptz)`;
  return vol;
}

/** A commit that uploaded `bytes`, landing now. Returns when it landed (ms). */
async function commit(vol: string, bytes: number): Promise<number> {
  const id = `c_${vol}_${Math.random().toString(36).slice(2, 10)}`;
  const [r] = await pg!`INSERT INTO volume_commits (id, volume_id, org_id, kind, author_kind, image_sha, index_sha, size_bytes, stats)
            VALUES (${id}, ${vol}, ${ORG}, 'fast', 'mount', 'x', 'x', ${bytes}, ${pg!.json({ uploadedBytes: bytes })})
            RETURNING created_at` as any[];
  await Bun.sleep(2);
  return new Date(r.created_at).getTime();
}

const billedBytes = async (vol: string) => Number((await pg!`SELECT unique_bytes FROM volumes WHERE id = ${vol}` as any[])[0].unique_bytes);
const receipts = async (vol: string) => Number((await pg!`
  SELECT COALESCE(SUM(exact_micros), 0)::float8 AS m FROM volume_billing_usage WHERE resource_id = ${vol}` as any[])[0].m);
const closed = (vol: string) => pg!`SELECT billable_bytes::float8 AS bytes, started_at, ended_at FROM volume_billing_intervals
                                    WHERE resource_id = ${vol} AND ended_at IS NOT NULL AND billable_bytes > 0` as any;
const intervals = async (vol: string) => Number((await pg!`
  SELECT count(*)::int AS n FROM volume_billing_intervals WHERE resource_id = ${vol}` as any[])[0].n);
const settle = async (at: number) => {
  const { sampleVolumeBilling } = await import('./volumeMetering');
  for (let i = 0; i < 3; i++) await sampleVolumeBilling({ now: new Date(at) });
};

const recordSweep = async (vol: string, bytes: number, sweptAt = new Date()) =>
  (await import('./vol/service')).recordSweep([{ id: vol, bytes }], sweptAt);

dbTest('growth a sweep measures is billed from when its commits landed, once; estimates are not billed', async () => {
  const { storedBytesEstimate } = await import('./vol/service');
  const vol = await sweptVolume(0, new Date(Date.now() - HOUR));
  const landed = await commit(vol, TIB);
  // Between sweeps the upload is only an estimate: shown, not billed.
  const [rec] = await pg!`SELECT * FROM volumes WHERE id = ${vol}` as any[];
  expect(await storedBytesEstimate({ ...rec, id: vol, orgId: ORG } as any)).toBe(TIB);
  expect(await billedBytes(vol)).toBe(0);

  await Bun.sleep(1000);
  const sweptAt = new Date();
  await recordSweep(vol, TIB, sweptAt);
  expect(await billedBytes(vol)).toBe(TIB);
  const [catchUp] = await closed(vol);
  expect(catchUp.bytes).toBe(TIB);
  // From the commit, its microseconds rounded up to the millisecond.
  expect(new Date(catchUp.started_at).getTime() - landed).toBeOneOf([0, 1]);
  const settledAt = Date.now();
  await settle(settledAt);
  expect(Math.abs(await receipts(vol) - micros(TIB, settledAt - landed))).toBeLessThan(1_000);
  // The same run recorded again (a resumed sweep) bills nothing more.
  const n = await intervals(vol);
  await recordSweep(vol, TIB, sweptAt);
  expect(await intervals(vol)).toBe(n);
}, 60_000);

dbTest('a volume deleted between sweeps is billed for its life by the next sweep', async () => {
  const { deleteVolume } = await import('./vol/service');
  const vol = await sweptVolume();
  const landed = await commit(vol, TIB);
  await Bun.sleep(1000);
  const [rec] = await pg!`SELECT * FROM volumes WHERE id = ${vol}` as any[];
  expect(await deleteVolume({ ...rec, id: vol } as any)).toEqual({ ok: true });
  expect((await pg!`SELECT 1 FROM volume_billing_intervals WHERE resource_id = ${vol} AND ended_at IS NULL` as any[]).length).toBe(0);
  // The sweep still measures it (deleted within the trash window): 512 GiB.
  await recordSweep(vol, 512 * GIB);
  const [catchUp] = await closed(vol);
  expect(catchUp.bytes).toBe(512 * GIB);
  const [{ deleted_at }] = await pg!`SELECT deleted_at FROM volumes WHERE id = ${vol}` as any[];
  expect(new Date(catchUp.ended_at).getTime()).toBe(new Date(deleted_at).getTime());
  const life = new Date(deleted_at).getTime() - landed;
  expect(life).toBeGreaterThanOrEqual(1000);
  await settle(Date.now());
  expect(Math.abs(await receipts(vol) - micros(512 * GIB, life))).toBeLessThan(1_000);
}, 60_000);

dbTest('a fall bills nothing back; a rise with no commits since bills from the sweep on', async () => {
  const vol = await sweptVolume(TIB, new Date(Date.now() - HOUR));
  await recordSweep(vol, 600 * GIB);
  expect(await billedBytes(vol)).toBe(600 * GIB);
  await recordSweep(vol, 900 * GIB);
  expect(await billedBytes(vol)).toBe(900 * GIB);
  // Only the level changes: 1 TiB, then 600 GiB, then 900 GiB open. No catch-up.
  expect((await closed(vol)).map((i: any) => i.bytes / GIB).sort()).toEqual([1024, 600]);
  expect(await intervals(vol)).toBe(3);
}, 60_000);

/** A never-swept fork of `parent` (null: no parent row), made `agoMs` ago, inheriting 1 GiB. */
async function forkVolume(parent: string | null, agoMs: number): Promise<{ vol: string; forkedAt: number }> {
  await billVolumes();
  const vol = `vol_vb_${RUN}_${VOLS.length}`;
  VOLS.push(vol);
  const at = new Date(Date.now() - agoMs).toISOString();
  await pg!`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, unique_bytes, swept_bytes, forked_from_volume_id, created_at)
            VALUES (${vol}, ${ORG}, ${'fork-' + vol.slice(-12)}, 10, 'available', 'vol', 'vold', 0, 0, ${parent}, ${at}::timestamptz)`;
  const [c] = await pg!`INSERT INTO volume_commits (id, volume_id, org_id, kind, author_kind, image_sha, index_sha, size_bytes, stats, created_at)
            VALUES (${'c_' + vol}, ${vol}, ${ORG}, 'fork', 'user', 'x', 'x', ${GIB}, ${pg!.json({})}, ${at}::timestamptz)
            RETURNING created_at` as any[];
  return { vol, forkedAt: new Date(c.created_at).getTime() };
}

dbTest('a fork pays for inherited bytes from when its parent stopped paying, never alongside it', async () => {
  // Parent live: the sweep bills shared blocks to it, so a fork's first
  // measurement opens from the sweep on and nothing is billed back.
  const parent = await sweptVolume(GIB, new Date(Date.now() - 2 * HOUR));
  const live = await forkVolume(parent, HOUR);
  await recordSweep(live.vol, GIB);
  expect(await closed(live.vol)).toEqual([]);

  // Parent deleted half an hour ago: its bill ended there, the fork's starts there.
  const gone = await sweptVolume(GIB, new Date(Date.now() - 2 * HOUR));
  const fork = await forkVolume(gone, HOUR);
  await pg!`UPDATE volumes SET deleted_at = now() - interval '30 minutes' WHERE id = ${gone}`;
  const [{ deleted_at }] = await pg!`SELECT deleted_at FROM volumes WHERE id = ${gone}` as any[];
  await recordSweep(fork.vol, GIB);
  const [back] = await closed(fork.vol);
  expect(back.bytes).toBe(GIB);
  expect(Math.abs(new Date(back.started_at).getTime() - new Date(deleted_at).getTime())).toBeLessThanOrEqual(1);

  // No parent row: nobody else was paying, so from the fork itself.
  const orphan = await forkVolume(null, HOUR);
  await recordSweep(orphan.vol, GIB);
  const [own] = await closed(orphan.vol);
  expect(own.bytes).toBe(GIB);
  expect(Math.abs(new Date(own.started_at).getTime() - orphan.forkedAt)).toBeLessThanOrEqual(1);
}, 60_000);

// ── estimates never become charges ────────────────────────────────────────

/** Every interval of `vol` (open ones up to `endMs`), priced by the real planner. */
async function plannedSlices(vol: string, endMs: number) {
  const { planVolumeBillingSlices } = await import('./volumeMetering');
  const rows = await pg!`SELECT id::text, org_id, resource_id, resource_kind, billable_bytes::text, started_at, ended_at, settled_through
                           FROM volume_billing_intervals WHERE resource_id = ${vol}` as any[];
  // One epoch, on since long before any of these, so a backdated interval is
  // priced rather than dropped as predating the meter.
  const epochs = [{ id: '1', effective_at: '2026-01-01T00:00:00Z', settings: { [K.BILL_VOLUMES]: true, [K.VOLUME_PRICE]: 1_000_000 } }];
  return rows.flatMap((r) => planVolumeBillingSlices(r, epochs, r.ended_at ? new Date(r.ended_at).getTime() : endMs));
}
const gibHours = (slices: Array<{ from: number; to: number; bytes: string }>) =>
  slices.reduce((a, s) => a + (Number(s.bytes) / GIB) * ((s.to - s.from) / HOUR), 0);

/** A commit that uploaded `bytes` and landed at `at`. */
async function commitAt(vol: string, bytes: number, at: Date): Promise<void> {
  const id = `c_${vol}_${Math.random().toString(36).slice(2, 10)}`;
  await pg!`INSERT INTO volume_commits (id, volume_id, org_id, kind, author_kind, image_sha, index_sha, size_bytes, stats, created_at)
            VALUES (${id}, ${vol}, ${ORG}, 'fast', 'mount', 'x', 'x', ${bytes}, ${pg!.json({ uploadedBytes: bytes })}, ${at.toISOString()}::timestamptz)`;
}

dbTest('uploads either side of a month boundary bill each month its own hours', async () => {
  const vol = await sweptVolume(0, new Date('2026-09-30T23:00:00Z'));
  await commitAt(vol, GIB, new Date('2026-09-30T23:30:00Z'));
  await commitAt(vol, GIB, new Date('2026-10-01T00:30:00Z'));
  await recordSweep(vol, 2 * GIB, new Date('2026-10-01T01:00:00Z'));
  const slices = await plannedSlices(vol, Date.now());
  // 1 GiB for the last half hour of September.
  expect(gibHours(slices.filter((s) => s.day.startsWith('2026-09')))).toBeCloseTo(0.5, 6);
}, 60_000);

dbTest('a compressible upload is billed at what the sweep measured, from when it landed, never above', async () => {
  const t0 = Date.now() - 3 * HOUR;
  const vol = await sweptVolume(0, new Date(t0));
  const landed = t0 + HOUR;
  await commitAt(vol, TIB, new Date(landed));
  // The 1 TiB of raw blocks compress to 256 GiB.
  await recordSweep(vol, 256 * GIB, new Date(t0 + 2 * HOUR));
  const end = Date.now() + HOUR;
  const billed = gibHours(await plannedSlices(vol, end));
  expect(billed).toBeLessThanOrEqual(256 * ((end - landed) / HOUR) + 1e-6);
  expect(billed).toBeCloseTo(256 * ((end - landed) / HOUR), 3);
}, 60_000);

// ── a catch-up read in windows (recordSweep windowed) ─────────────────────
// A volume whose catch-up is too long to read in one statement is read six
// hours of commits a statement (prod 2026-11-18: 13 days of commits, past
// statement_timeout on every try). It must bill exactly what the whole read bills.

/** A commit that uploaded `bytes` and landed at `at` (text: exact to the microsecond). */
async function commitAtText(vol: string, bytes: number, at: string, kind = 'fast'): Promise<void> {
  const id = `c_${vol}_${Math.random().toString(36).slice(2, 10)}`;
  await pg!`INSERT INTO volume_commits (id, volume_id, org_id, kind, author_kind, image_sha, index_sha, size_bytes, stats, created_at)
            VALUES (${id}, ${vol}, ${ORG}, ${kind}, 'mount', 'x', 'x', ${bytes},
                    ${pg!.json(kind === 'fork' ? {} : { uploadedBytes: bytes })}, ${at}::text::timestamptz)`;
}

/** What a sweep billed back for `vol`, exact: each catch-up slice's bytes, start and end. */
const catchUps = async (vol: string) => (await pg!`
  SELECT billable_bytes::text AS bytes, started_at::text AS from_at, ended_at::text AS to_at FROM volume_billing_intervals
   WHERE resource_id = ${vol} AND ended_at IS NOT NULL AND billable_bytes > 0 ORDER BY started_at, billable_bytes` as any[])
  .map((r) => ({ bytes: r.bytes as string, from_at: r.from_at as string, to_at: r.to_at as string }));
const starts = (xs: Array<{ bytes: string; from_at: string }>) => xs.map(({ bytes, from_at }) => ({ bytes, from_at }));

/** `setup` applied to two new volumes; one recorded whole, one in windows, at `sweptAt` measuring `bytes`. */
async function bothWays(make: () => Promise<string>, setup: (vol: string) => Promise<void>, bytes: number, sweptAt: Date) {
  const { recordSweep } = await import('./vol/service');
  const whole = await make();
  const windowed = await make();
  for (const v of [whole, windowed]) await setup(v);
  expect(await recordSweep([{ id: whole, bytes }], sweptAt)).toEqual([]);
  expect(await recordSweep([{ id: windowed, bytes }], sweptAt, { windowed: true })).toEqual([]);
  return { whole, windowed, w: await catchUps(whole), d: await catchUps(windowed) };
}

dbTest('a catch-up read in windows bills exactly what the whole read bills', async () => {
  const { recordSweep } = await import('./vol/service');
  const sweptAt = new Date('2026-10-03T06:00:00Z');
  const commits: Array<[number, string]> = [
    [7 * GIB, '2026-10-01 09:00:00+00'],              // before the last sweep: not this catch-up
    [3 * GIB, '2026-10-01 12:00:00.123456+00'],
    [GIB, '2026-10-01 23:59:59.999999+00'],           // a day's last microsecond
    [2 * GIB, '2026-10-02 00:00:00+00'],              // the next day's first
    [GIB, '2026-10-02 06:00:00+00'],                  // on a window's edge: read once
    [0, '2026-10-02 08:00:00+00'],                    // uploaded nothing: no weight
    [5 * GIB + 7, '2026-10-03 05:00:00.5+00'],
    [9 * GIB, '2026-10-03 07:00:00+00'],              // after the sweep's clock
  ];
  // 12 GiB + 7 uploaded, 6 GiB measured: the rise is shared out and rounded down.
  const { windowed, w, d } = await bothWays(() => sweptVolume(0, new Date('2026-10-01T10:00:00Z')),
    async (v) => { for (const [b, at] of commits) await commitAtText(v, b, at); }, 6 * GIB, sweptAt);
  expect(w.length).toBeGreaterThanOrEqual(3);   // a slice a UTC day at least
  expect(starts(d)).toEqual(starts(w));
  expect(w.reduce((a, x) => a + Number(x.bytes), 0)).toBeLessThanOrEqual(6 * GIB);
  expect(await billedBytes(windowed)).toBe(6 * GIB);
  // Recorded at this clock: the same run again bills nothing more.
  const n = await intervals(windowed);
  expect(await recordSweep([{ id: windowed, bytes: 6 * GIB }], sweptAt, { windowed: true })).toEqual([]);
  expect(await intervals(windowed)).toBe(n);
}, 60_000);

dbTest('in windows: a never-swept fork lands its inherited bytes where the whole read does', async () => {
  const sweptAt = new Date('2026-10-06T00:30:00Z');
  const gone = await sweptVolume(GIB, new Date('2026-10-01T00:00:00Z'));
  await pg!`UPDATE volumes SET deleted_at = '2026-10-03 13:14:15.161718+00'::text::timestamptz WHERE id = ${gone}`;
  for (const parent of [gone, null]) {
    const fork = async () => {
      await billVolumes();
      const vol = `vol_vb_${RUN}_${VOLS.length}`;
      VOLS.push(vol);
      await pg!`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, unique_bytes, swept_bytes, forked_from_volume_id, created_at)
                VALUES (${vol}, ${ORG}, ${'fork-' + vol.slice(-12)}, 10, 'available', 'vol', 'vold', 0, 0, ${parent}, '2026-10-02 10:00:00+00')`;
      return vol;
    };
    const { w, d } = await bothWays(fork, async (v) => {
      await commitAtText(v, GIB, '2026-10-02 10:00:00+00', 'fork');
      await commitAtText(v, GIB, '2026-10-04 01:00:00+00');
      await commitAtText(v, GIB / 2, '2026-10-05 22:00:00.000001+00');
    }, 2 * GIB, sweptAt);
    expect(w.length).toBeGreaterThanOrEqual(3);
    expect(starts(d)).toEqual(starts(w));
    // From the parent's delete when it had one, else from the fork itself.
    expect(w.some((x) => x.from_at.startsWith(parent ? '2026-10-03' : '2026-10-02'))).toBe(true);
  }
}, 60_000);

dbTest('in windows: a volume deleted between sweeps is billed to its delete, as by the whole read', async () => {
  const { w, d } = await bothWays(() => sweptVolume(0, new Date('2026-10-01T00:00:00Z')), async (v) => {
    await commitAtText(v, GIB, '2026-10-01 06:00:00+00');
    await commitAtText(v, 2 * GIB, '2026-10-02 06:00:00+00');
    await commitAtText(v, 4 * GIB, '2026-10-03 06:00:00+00');   // after its delete: not billed
    await pg!`UPDATE volumes SET deleted_at = '2026-10-02 15:00:00.25+00'::text::timestamptz WHERE id = ${v}`;
  }, 2 * GIB, new Date('2026-10-04T00:00:00Z'));
  expect(w.length).toBe(2);
  expect(w.every((x) => x.to_at.startsWith('2026-10-02 15:00:00.25'))).toBe(true);
  expect(d).toEqual(w);
}, 60_000);

// ── through the real sweep ────────────────────────────────────────────────

/** An in-process S3 holding `store`, enough for the block sweep. */
function fakeS3(store: Map<string, { body: Uint8Array; mtime: number }>) {
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const key = u.pathname.split('/').slice(2).map(decodeURIComponent).join('/');
      const nf = () => new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
      if (req.method === 'GET' && !key) {
        const prefix = u.searchParams.get('prefix') ?? '';
        const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
        const items = keys.map((k) => `<Contents><Key>${k}</Key><LastModified>${new Date(store.get(k)!.mtime).toISOString()}</LastModified><ETag>"e"</ETag><Size>${store.get(k)!.body.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join('');
        return new Response(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>b</Name><Prefix>${prefix}</Prefix><KeyCount>${keys.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`);
      }
      const o = store.get(key);
      if (req.method === 'GET') return o ? new Response(o.body, { headers: { 'last-modified': new Date(o.mtime).toUTCString() } }) : nf();
      if (req.method === 'HEAD') return o ? new Response(null, { headers: { 'last-modified': new Date(o.mtime).toUTCString(), 'content-length': String(o.body.length) } }) : new Response(null, { status: 404 });
      if (req.method === 'DELETE') { store.delete(key); return new Response(null, { status: 204 }); }
      if (req.method === 'PUT') {
        const src = req.headers.get('x-amz-copy-source');
        const s = src ? store.get(decodeURIComponent(src.replace(/^\/[^/]+\//, ''))) : null;
        if (src && !s) return nf();
        store.set(key, { body: s ? s.body : new Uint8Array(await req.arrayBuffer()), mtime: Date.now() });
        return new Response(src ? '<CopyObjectResult></CopyObjectResult>' : null);
      }
      return new Response(null, { status: 400 });
    },
  });
  const keys = ['PT_S3_BUCKET', 'PT_S3_ENDPOINT', 'PT_S3_REGION', 'PT_S3_PREFIX', 'PT_S3_ACCESS_KEY', 'PT_S3_SECRET_KEY'] as const;
  const saved = keys.map((k) => process.env[k]);
  Object.assign(process.env, { PT_S3_BUCKET: `vb-${RUN}`, PT_S3_ENDPOINT: `http://127.0.0.1:${server.port}`, PT_S3_REGION: 'test',
                               PT_S3_PREFIX: 'it', PT_S3_ACCESS_KEY: 'test', PT_S3_SECRET_KEY: 'test' });
  return () => {
    server.stop(true);
    keys.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
  };
}

dbTest('create, upload, delete, sweep: the real sweep bills the deleted volume up to its delete', async () => {
  const { createHash } = await import('node:crypto');
  const { sweepOrg } = await import('./vol/gc');
  const { deleteVolume } = await import('./vol/service');
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  const store = new Map<string, { body: Uint8Array; mtime: number }>();
  const stop = fakeS3(store);
  const org = await makeOrg(pg!);
  try {
    await billVolumes();
    const vol = `vol_vb_${RUN}_sweep`;
    const old = Date.now() - 3 * HOUR;
    await pg!`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, swept_at, created_at)
              VALUES (${vol}, ${org}, 'swept', 10, 'available', 'vol', 'vold', ${new Date(old).toISOString()}::timestamptz, ${new Date(old).toISOString()}::timestamptz)`;
    // One commit: two 1 MiB blocks, its map segment and an index page. It
    // reported 4 MiB of raw uploads; the store holds less.
    const P = `it/vol/${org}/`;
    const at = (kind: string, s: string) => `${P}${kind}/${s.slice(0, 2)}/${s}`;
    const blocks = [sha(`${vol}-b0`), sha(`${vol}-b1`)];
    const map = Buffer.alloc(12 + 64);
    map.write('PTVM', 0, 'latin1'); map.writeUInt16LE(1, 4); map.writeUInt32LE(2, 8);
    blocks.forEach((b, i) => map.write(b, 12 + i * 32, 32, 'hex'));
    const page = sha(`${vol}-page`);
    const idx = Buffer.alloc(63);
    idx.write('PTVI', 0, 'latin1'); idx.writeUInt16LE(1, 4); idx.writeUInt32LE(1, 16);
    idx.writeUInt16LE(1, 20); idx.write('k', 22); idx.write(page, 23, 32, 'hex');
    const mapSha = sha(`${vol}-map`), commitId = `vc_${vol}`;
    const dir = `${P}${vol}/commits/${commitId}/`;
    const put = (k: string, body: Uint8Array) => store.set(k, { body, mtime: old });
    put(`${dir}image.json`, new TextEncoder().encode(JSON.stringify({ v: 1, blockSize: 1048576, sizeBytes: 1073741824, segmentBlocks: 4096, segments: [mapSha] })));
    put(`${dir}index.bin`, new Uint8Array(idx));
    put(at('maps', mapSha), new Uint8Array(map));
    put(at('idx', page), new Uint8Array(10));
    for (const b of blocks) put(at('blocks', b), new Uint8Array(1 << 20));
    // Landed after the epoch that turned the meter on (billVolumes), so all of it is priced.
    const landed = Date.now();
    await pg!`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, stats, created_at)
              VALUES (${commitId}, ${vol}, ${org}, 1, true, 'fast', 'mount', ${sha('i')}, ${sha('x')}, 1073741824, true,
                      ${pg!.json({ uploadedBytes: 4 << 20 })}, ${new Date(landed).toISOString()}::timestamptz)`;

    await Bun.sleep(1000);
    const [rec] = await pg!`SELECT * FROM volumes WHERE id = ${vol}` as any[];
    expect(await deleteVolume({ ...rec, id: vol, orgId: org } as any)).toEqual({ ok: true });
    const r = await sweepOrg(org);
    expect(r.reason).toBeUndefined();

    // What the store holds for it: both blocks, the map, the index page.
    const stored = 2 * (1 << 20) + map.length + 10;
    const [{ deleted_at, swept_bytes }] = await pg!`SELECT deleted_at, swept_bytes::float8 FROM volumes WHERE id = ${vol}` as any[];
    expect(swept_bytes).toBe(stored);
    const catchUp = await closed(vol);
    expect(catchUp.length).toBe(1);
    expect(catchUp[0].bytes).toBe(stored);
    expect(new Date(catchUp[0].started_at).getTime() - landed).toBeOneOf([0, 1]);
    expect(new Date(catchUp[0].ended_at).getTime()).toBe(new Date(deleted_at).getTime());
    await settle(Date.now());
    expect(await receipts(vol)).toBeCloseTo(micros(stored, new Date(deleted_at).getTime() - landed), 3);
  } finally {
    stop();
    await pg!`DELETE FROM volume_billing_usage WHERE org_id = ${org}`;
    await pg!`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
    await pg!`DELETE FROM volume_commits WHERE org_id = ${org}`;
    await pg!`DELETE FROM volumes WHERE org_id = ${org}`;
    await pg!`DELETE FROM region_state WHERE key = ${'vol.gc.block_sweep.org.' + org}`;
    await cleanupOrg(pg!, org);
  }
}, 60_000);

dbTest('an empty wallet adds no volume bytes once billing is live; reads and deletes stay open', async () => {
  const { Hono } = await import('hono');
  const { volumesRoute } = await import('./api/volumes');
  const org = await makeOrg(pg!);
  await makeCreditAccount(pg!, org, 0);
  const vol = `gate-${RUN.slice(-8)}`;
  await pg!`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, kind)
            VALUES (${'vol_vb_gate_' + RUN}, ${org}, ${vol}, 10, 'available', 'vol', 'vold', 'volume')`;
  const app = new Hono();
  app.use('*', async (c: any, next: any) => { c.set('auth', { orgId: org, apiKeyId: null, userId: 'usr_gate', role: 'org' }); await next(); });
  app.route('/v1/volumes', volumesRoute);
  const json = (method: string, body: unknown) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    await setConfig(K.BILLING_ENFORCED, true, ACTOR);
    await loadConfig();
    const refused = [
      await app.request('/v1/volumes', json('POST', { name: 'gated' })),
      await app.request('/v1/volumes/gated-open', json('PUT', {})),
      await app.request(`/v1/volumes/${vol}/fork`, json('POST', { name: 'gated-fork' })),
      await app.request(`/v1/volumes/${vol}/files/content?path=/a.txt`, { method: 'PUT', body: 'x' }),
      await app.request(`/v1/volumes/${vol}/files/upload`, json('POST', { files: [{ path: '/b', size: 1, blocks: [] }] })),
      await app.request(`/v1/volumes/${vol}/files/copy`, json('POST', { src: '/a.txt', dst: '/c.txt' })),
    ];
    for (const r of refused) {
      expect(r.status).toBe(402);
      expect((await r.json() as any).code).toBe('insufficient_credits');
    }
    expect((await app.request('/v1/volumes')).status).toBe(200);
    expect((await app.request('/v1/volumes/missing?missing_ok=1', { method: 'DELETE' })).status).toBe(204);
  } finally {
    await setConfig(K.BILLING_ENFORCED, false, ACTOR);
    await loadConfig();
    await pg!`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
    await pg!`DELETE FROM volumes WHERE org_id = ${org}`;
    await cleanupOrg(pg!, org);
  }
}, 60_000);

// A volume debit is money only once it ships. Two ways the reporting read it
// as money before (or twice after): the reconciler counted a debit both in the
// ledger and as still pending when the outbox lost its acknowledgement, and the
// meter and the usage read reported the receipt's charge as debited while the
// wallet row was locked and nothing had been taken.
dbTest('a volume debit counts once after a lost ack, and is pending, not debited, until it ships', async () => {
  const { sampleVolumeBilling } = await import('./volumeMetering');
  const { getVolumeUsage } = await import('./volumeMeteringUsage');
  const { reconcileAccruals } = await import('./billingReconcile');
  const { shipPendingSettlements } = await import('./billingSettlementShip');
  const { db } = await import('./db/client');
  const org = await makeOrg(pg!);
  await makeCreditAccount(pg!, org, 100_000_000);
  const vol = `vol_vb_ack_${RUN}`;
  const balance = async () => Number((await pg!`SELECT balance_micros FROM credit_accounts WHERE org_id = ${org}` as any[])[0].balance_micros);
  const findings = async () => (await reconcileAccruals(db, { limit: 1000 })).findings.filter((f) => f.orgId === org);
  // The samples bill up to two hours ahead, so late in a UTC day their receipts
  // fall on tomorrow; read through it, or the reader's today-only window drops them.
  const usage = () => getVolumeUsage(org, { untilMs: Date.now() + 3 * HOUR });
  let unlock = () => {};
  try {
    await billVolumes();
    await pg!`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, unique_bytes, swept_bytes, swept_at)
              VALUES (${vol}, ${org}, ${'ack-' + RUN.slice(-8)}, 10, 'available', 'vol', 'vold', ${GIB}, ${GIB}, now())`;
    const start = await balance();
    await sampleVolumeBilling({ now: new Date(Date.now() + HOUR) });
    const charged = start - await balance();
    expect(charged).toBeGreaterThan(0);

    // The global commit landed, the outbox stamp did not.
    const [debit] = await pg!`SELECT key FROM billing_settlement_outbox WHERE org_id = ${org} AND target = 'debit'` as any[];
    await pg!`UPDATE billing_settlement_outbox SET shipped_at = NULL WHERE key = ${debit.key}`;
    expect(await findings()).toEqual([]);
    expect((await usage()).total_pending_micros).toBe(0);
    await pg!`UPDATE billing_settlement_outbox SET shipped_at = now() WHERE key = ${debit.key}`;

    // The wallet row is held past the settle lock timeout: the debit stays in the outbox.
    let locked = () => {};
    const ready = new Promise<void>((r) => { locked = r; });
    const hold = new Promise<void>((r) => { unlock = r; });
    const holder = pg!.begin(async (t) => {
      await t`SELECT 1 FROM credit_accounts WHERE org_id = ${org} FOR UPDATE`;
      locked();
      await hold;
    });
    await ready;
    const [mark] = await pg!`SELECT clock_timestamp() AS at` as any[];
    const second = await sampleVolumeBilling({ now: new Date(Date.now() + 2 * HOUR) });
    unlock();
    await holder;
    // The call settles every org's due intervals; what it reports debited is what the ledger took, ours excluded.
    const [taken] = await pg!`SELECT COALESCE(-SUM(amount_micros), 0)::bigint AS m FROM credit_ledger
                               WHERE type = 'usage' AND metadata->>'meter' = 'volume_storage' AND created_at >= ${mark.at}` as any[];
    expect(second.debitedMicros).toBe(Number(taken.m));
    expect(start - await balance()).toBe(charged);
    const held = await usage();
    expect(held.total_pending_micros).toBeGreaterThan(0);
    expect(held.total_debited_micros).toBe(charged);
    expect(await findings()).toEqual([]);

    await shipPendingSettlements(500, { ignoreBackoff: true });
    const shipped = await usage();
    expect(shipped.total_pending_micros).toBe(0);
    expect(shipped.total_debited_micros).toBe(start - await balance());
    expect(shipped.total_debited_micros).toBe(charged + held.total_pending_micros);
    expect(await findings()).toEqual([]);
  } finally {
    unlock();
    await pg!`DELETE FROM volume_billing_usage WHERE org_id = ${org}`;
    await pg!`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
    await pg!`DELETE FROM volumes WHERE org_id = ${org}`;
    await cleanupOrg(pg!, org);
  }
}, 60_000);

// A head move must not wait for the meter. Every UPDATE of a volumes row fires
// volume_billing_record, and a settlement pass holds its intervals FOR UPDATE
// until it commits. Prod 2026-10-29: commits waited 26 s behind a 34 s pass and
// hit the 30 s statement_timeout. A row whose billing inputs did not change has
// nothing to record, so it must not take the interval lock at all.
dbTest('a head move does not wait on a settlement pass holding the volume interval', async () => {
  const { sampleVolumeBilling } = await import('./volumeMetering');
  const org = await makeOrg(pg!);
  await makeCreditAccount(pg!, org, 100_000_000);
  const vol = `vol_vb_head_${RUN}`;
  let blocker: any = null;
  let pass: Promise<unknown> = Promise.resolve();
  const release = async () => {
    if (!blocker) return;
    const b = blocker; blocker = null;
    await b`ROLLBACK`; b.release();
  };
  try {
    await billVolumes();
    await pg!`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, unique_bytes, swept_bytes, swept_at)
              VALUES (${vol}, ${org}, ${'head-' + RUN.slice(-8)}, 10, 'available', 'vol', 'vold', ${GIB}, ${GIB}, now())`;
    const [open] = await pg!`SELECT id::text, settled_through FROM volume_billing_intervals
                              WHERE resource_id = ${vol} AND ended_at IS NULL` as any[];
    expect(open).toBeTruthy();

    // Stall the pass mid-way: it has locked the interval and waits on our
    // uncommitted receipt for the same day, as a slow pass sits in prod.
    blocker = await pg!.reserve();
    await blocker`BEGIN`;
    await blocker`INSERT INTO volume_billing_usage (org_id, resource_kind, resource_id, usage_day, started_at, settled_through)
                  VALUES (${org}, 'volume', ${vol}, ${new Date(open.settled_through).toISOString().slice(0, 10)}, now(), now())`;
    // An hour ahead, but never past this UTC day: a pass that crosses midnight
    // settles two days and writes two receipts (CI ran this at 23:09 UTC).
    const dayEnd = new Date(new Date().toISOString().slice(0, 10) + 'T23:59:00Z').getTime();
    pass = sampleVolumeBilling({ now: new Date(Math.min(Date.now() + HOUR, dayEnd)) });
    const deadline = Date.now() + 20_000;
    for (;;) {
      const [w] = await pg!`SELECT count(*)::int AS n FROM pg_stat_activity
                             WHERE wait_event_type = 'Lock' AND query LIKE '%INSERT INTO volume_billing_usage%'` as any[];
      if (w.n > 0) break;
      if (Date.now() > deadline) throw new Error('the settlement pass never reached the receipt');
      await new Promise((r) => setTimeout(r, 50));
    }

    // A commit's head move, bounded so main's behaviour fails fast instead of hanging.
    const t0 = Date.now();
    await pg!.begin(async (t) => {
      await t`SET LOCAL lock_timeout = '5s'`;
      await t`UPDATE volumes SET commit_seq = commit_seq + 1, durable_seq = commit_seq + 1 WHERE id = ${vol}`;
    });
    expect(Date.now() - t0).toBeLessThan(2_000);

    // The pass then settles as it always did: one receipt, the interval still open.
    await release();
    await pass;
    const [u] = await pg!`SELECT count(*)::int AS n, COALESCE(SUM(amount_micros), 0)::bigint AS m
                            FROM volume_billing_usage WHERE resource_id = ${vol}` as any[];
    expect(u.n).toBe(1);
    expect(Number(u.m)).toBeGreaterThan(0);
    const intervals = await pg!`SELECT ended_at FROM volume_billing_intervals WHERE resource_id = ${vol}` as any[];
    expect(intervals.length).toBe(1);
    expect(intervals[0].ended_at).toBeNull();

    // A change that does move the bill still records under the lock.
    await pg!`UPDATE volumes SET unique_bytes = ${2 * GIB} WHERE id = ${vol}`;
    const after = await pg!`SELECT billable_bytes::text AS b, ended_at FROM volume_billing_intervals
                             WHERE resource_id = ${vol} ORDER BY id` as any[];
    expect(after.length).toBe(2);
    expect(after[0].ended_at).not.toBeNull();
    expect(after[1]).toMatchObject({ b: String(2 * GIB), ended_at: null });
  } finally {
    await release();
    await pass.catch(() => {});
    await pg!`DELETE FROM volume_billing_usage WHERE org_id = ${org}`;
    await pg!`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
    await pg!`DELETE FROM volumes WHERE org_id = ${org}`;
    await cleanupOrg(pg!, org);
  }
}, 60_000);
