// Volumes in the bill, against real rows: a root volume's disk is billed once
// (by the volume meter), volume spend counts wherever spend is read, the
// reconciler accounts for volume debits on their own, and billed bytes follow
// commits between sweeps.
//
// Run:
//   DATABASE_URL=... bun test src/volumeBilling.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeCreditAccount, cleanupOrg } from './test/factories';
import { K, loadConfig, setConfig, __setPolicyForTest, __resetPolicyForTest } from './config';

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
async function meteredVolume(): Promise<{ vol: string; micros: number }> {
  const { sampleVolumeBilling } = await import('./volumeMetering');
  await billVolumes();
  const vol = `vol_vb_${RUN}_${VOLS.length}`;
  VOLS.push(vol);
  await pg!`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, unique_bytes)
            VALUES (${vol}, ${ORG}, ${'data-' + vol.slice(-12)}, 10, 'available', 'vol', 'vold', ${2 * GIB})`;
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
  // A refresh counts commits up to its own millisecond.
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

dbTest('bytes a commit uploads after the last sweep are billed from when it landed, by the hourly refresh', async () => {
  const { refreshAllBilledBytes } = await import('./vol/gc');
  const vol = await sweptVolume(0, new Date(Date.now() - HOUR));
  const landed = await commit(vol, TIB);
  await Bun.sleep(1000);
  await refreshAllBilledBytes();
  expect(await billedBytes(vol)).toBe(TIB);
  // The catch-up: the new bytes from the commit to the refresh.
  const [catchUp] = await closed(vol);
  expect(catchUp.bytes).toBe(TIB);
  expect(new Date(catchUp.started_at).getTime()).toBe(landed);
  const settledAt = Date.now();
  await settle(settledAt);
  expect(Math.abs(await receipts(vol) - micros(TIB, settledAt - landed))).toBeLessThan(1_000);
  // Nothing new: the next refresh leaves the bill alone.
  const n = await intervals(vol);
  await refreshAllBilledBytes();
  expect(await intervals(vol)).toBe(n);
}, 60_000);

dbTest('a volume created and deleted between sweeps is billed for its life', async () => {
  const { deleteVolume } = await import('./vol/service');
  const vol = await sweptVolume();
  const landed = await commit(vol, TIB);
  await Bun.sleep(1000);
  const [rec] = await pg!`SELECT * FROM volumes WHERE id = ${vol}` as any[];
  expect(await deleteVolume({ ...rec, id: vol } as any)).toEqual({ ok: true });
  expect((await pg!`SELECT 1 FROM volume_billing_intervals WHERE resource_id = ${vol} AND ended_at IS NULL` as any[]).length).toBe(0);
  const [catchUp] = await closed(vol);
  expect(catchUp.bytes).toBe(TIB);
  const life = new Date(catchUp.ended_at).getTime() - landed;
  expect(life).toBeGreaterThanOrEqual(1000);
  await settle(Date.now());
  expect(Math.abs(await receipts(vol) - micros(TIB, life))).toBeLessThan(1_000);
}, 60_000);

dbTest('the sweep corrects the estimate down and up, and uploads before it are not counted again', async () => {
  const { recordSweptBytes, refreshBilledBytes, storedBytesEstimate } = await import('./vol/service');
  const vol = await sweptVolume();
  await commit(vol, TIB);
  await refreshBilledBytes(vol);
  expect(await billedBytes(vol)).toBe(TIB);

  // Dedup: the sweep finds 600 GiB. The bill drops, nothing is refunded.
  await recordSweptBytes(vol, 600 * GIB, new Date());
  expect(await billedBytes(vol)).toBe(600 * GIB);
  // A later upload adds to the sweep's figure, not to the old estimate.
  await commit(vol, 100 * GIB);
  await refreshBilledBytes(vol);
  expect(await billedBytes(vol)).toBe(700 * GIB);
  const [rec] = await pg!`SELECT * FROM volumes WHERE id = ${vol}` as any[];
  expect(await storedBytesEstimate({ ...rec, id: vol, orgId: ORG } as any)).toBe(700 * GIB);

  // The sweep finds more than the estimate (an under-reported upload): billed
  // from the sweep on, with no catch-up for commits it already measured.
  const before = await intervals(vol);
  await recordSweptBytes(vol, 900 * GIB, new Date());
  expect(await billedBytes(vol)).toBe(900 * GIB);
  // One new interval at 900 GiB (the 700 GiB one closed), no catch-up.
  expect(await intervals(vol)).toBe(before + 1);
  await refreshBilledBytes(vol);
  expect(await billedBytes(vol)).toBe(900 * GIB);
}, 60_000);
