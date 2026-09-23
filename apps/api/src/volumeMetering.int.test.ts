import { beforeAll, afterAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { dbTest, DB_READY, intPg, isDisposableTestDatabaseUrl } from './test/integration';
import { url } from './db/client';
import { db } from './db/client';
import { makeOrg, makeHost, cleanupOrg } from './test/factories';
import { setConfig } from './config';
import { sampleVolumeBilling } from './volumeMetering';
import { getVolumeUsage } from './volumeMeteringUsage';

// amount_micros is div(cost_numerator, GIB_HOUR_DIVISOR) — Postgres `div` is
// TRUNCATING integer division, so a receipt is a FLOOR and can only ever be <=
// the ideal figure. It lands exactly on it only when the billed span is at least
// the full interval, and the span is clock-derived: `started_at` is written by
// one statement and measured by sampleVolumeBilling() on a later read. A
// sub-millisecond shortfall floors one micro low and reds the BLOCKING suite —
// which it did on all three runs of #1214, while main happened to land the other
// way. `gib_hours` is already asserted with toBeCloseTo for the same reason.
//
// The regression these guard is a wrong capacity or rate: off by thousands, not
// by one. A single micro of truncation cannot hide it.
const MICROS_TRUNCATION_SLOP = 1;

const GIB = 1073741824;
let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', hostId = '';

/** Set a price and flip the meter on. Writing app_config is what fires the
 *  epoch trigger, so this is also the coverage for "a config change becomes a
 *  new epoch" without asserting on the trigger directly. */
async function setRates(entries: Record<string, unknown>) {
  // Deliberately the real admin setter: it validates against the registry and
  // audits the change, and it is what fires the epoch trigger. A raw INSERT
  // would store jsonb strings and silently disable the meter.
  for (const [k, v] of Object.entries(entries)) await setConfig(k, v, 'volume-metering-test');
}

beforeAll(async () => {
  if (!DB_READY) return;
  if (!isDisposableTestDatabaseUrl(url)) throw new Error('volume metering tests require a disposable database');
  pg = intPg();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM volume_billing_usage WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg`DELETE FROM app_config WHERE key IN ('flags.bill_volumes','billing.volume_gib_hour_micros','billing.volume_snapshot_gib_hour_micros')`;
  await pg.end();
});

const mkVolume = async (id: string, sizeGb: number, state = 'available') => {
  await pg!`INSERT INTO volumes(id,org_id,name,type,driver,kind,host_id,size_gb,state,created_at)
            VALUES(${id},${orgId},${id},'local','local','volume',${hostId},${sizeGb},${state},now())`;
};

dbTest('the meter stays silent until it is switched on', async () => {
  await setRates({ 'flags.bill_volumes': false, 'billing.volume_gib_hour_micros': 1000 });
  await mkVolume('vol_off_1', 5);
  const open = await pg!`SELECT count(*)::int AS n FROM volume_billing_intervals WHERE org_id=${orgId} AND resource_id='vol_off_1'`;
  // No interval at all — not an interval that bills zero.
  expect(open[0]!.n).toBe(0);
});

dbTest('switching the meter on enrolls existing volumes without back-billing', async () => {
  await setRates({ 'flags.bill_volumes': true, 'billing.volume_gib_hour_micros': 1000 });
  await sampleVolumeBilling();
  const [row] = await pg!`SELECT billable_bytes::text AS b, started_at, settled_through
                            FROM volume_billing_intervals WHERE org_id=${orgId} AND resource_id='vol_off_1'`;
  expect(row).toBeTruthy();
  expect(row!.b).toBe(String(5 * GIB));
  // Enrollment starts at opt-in, not at the volume's creation date, so the
  // life it had before the meter existed is not owed. The volume was inserted
  // moments ago here, so assert the invariant that actually matters: the
  // settled span is a blink, not the resource's whole history.
  const spanMs = new Date(row!.settled_through).getTime() - new Date(row!.started_at).getTime();
  expect(spanMs).toBeGreaterThanOrEqual(0);
  expect(spanMs).toBeLessThan(60_000);
  const [charged] = await pg!`SELECT COALESCE(SUM(amount_micros),0)::bigint AS m
                                FROM volume_billing_usage WHERE org_id=${orgId} AND resource_id='vol_off_1'`;
  expect(Number(charged!.m)).toBe(0);
});

dbTest('provisioned capacity is billed, and a resize opens a new interval', async () => {
  await setRates({ 'flags.bill_volumes': true, 'billing.volume_gib_hour_micros': 1000 });
  await mkVolume('vol_resize', 2);
  await pg!`UPDATE volumes SET size_gb = 8 WHERE id='vol_resize'`;
  const rows = await pg!`SELECT billable_bytes::text AS b, ended_at FROM volume_billing_intervals
                          WHERE org_id=${orgId} AND resource_id='vol_resize' ORDER BY id`;
  expect(rows.map((r: any) => r.b)).toEqual([String(2 * GIB), String(8 * GIB)]);
  expect(rows[0]!.ended_at).not.toBeNull();   // the old size is closed, not rewritten
  expect(rows[1]!.ended_at).toBeNull();
});

dbTest('a column that does not move the bill does not fragment the interval', async () => {
  await setRates({ 'flags.bill_volumes': true, 'billing.volume_gib_hour_micros': 1000 });
  await mkVolume('vol_quiet', 3);
  const before = await pg!`SELECT count(*)::int AS n FROM volume_billing_intervals WHERE resource_id='vol_quiet'`;
  // usage_bytes is exactly the field a used-bytes model would react to. Under
  // provisioned billing it must change nothing at all.
  await pg!`UPDATE volumes SET usage_bytes = 999999 WHERE id='vol_quiet'`;
  await pg!`UPDATE volumes SET mount_path = '/mnt/elsewhere' WHERE id='vol_quiet'`;
  const after = await pg!`SELECT count(*)::int AS n FROM volume_billing_intervals WHERE resource_id='vol_quiet'`;
  expect(after[0]!.n).toBe(before[0]!.n);
});

dbTest('deleting a volume closes its interval and stops the charge', async () => {
  await setRates({ 'flags.bill_volumes': true, 'billing.volume_gib_hour_micros': 1000 });
  await mkVolume('vol_del', 4);
  await pg!`UPDATE volumes SET deleted_at = now(), state='deleted' WHERE id='vol_del'`;
  const [row] = await pg!`SELECT ended_at FROM volume_billing_intervals WHERE resource_id='vol_del' ORDER BY id DESC LIMIT 1`;
  expect(row!.ended_at).not.toBeNull();
  const open = await pg!`SELECT count(*)::int AS n FROM volume_billing_intervals WHERE resource_id='vol_del' AND ended_at IS NULL`;
  expect(open[0]!.n).toBe(0);
});

dbTest('a settled day produces an exact receipt, and re-running does not double it', async () => {
  await setRates({ 'flags.bill_volumes': true, 'billing.volume_gib_hour_micros': 1000 });
  await mkVolume('vol_bill', 10);
  await sampleVolumeBilling();
  // Rewind the watermark by exactly 3 hours so the next pass settles a known
  // span. The enabled epoch must move back with it: the planner deliberately
  // refuses to bill time that predates the price that was authorized, so
  // rewinding only the interval would correctly yield nothing.
  await pg!`UPDATE volume_billing_intervals
              SET started_at = now() - interval '3 hours', settled_through = now() - interval '3 hours'
            WHERE resource_id='vol_bill' AND ended_at IS NULL`;
  // Shift the WHOLE config history, not just the newest row: moving one epoch
  // reorders it against the others and leaves a sliver of time priced by an
  // older epoch, which is a property of the fixture rather than of the meter.
  await pg!`UPDATE volume_billing_config_epochs SET effective_at = effective_at - interval '4 hours'`;
  await sampleVolumeBilling();

  const [receipt] = await pg!`SELECT gib_hours::float8 AS gib_hours, amount_micros::bigint AS micros, uniform
                                FROM volume_billing_usage WHERE org_id=${orgId} AND resource_id='vol_bill'
                                ORDER BY usage_day DESC LIMIT 1`;
  // 10 GiB × 3 h = 30 GiB-hours at 1000 µ$ = 30_000 µ$. Day boundaries can
  // split this across two receipts, so allow the last one to be a part of it.
  expect(Number(receipt!.gib_hours)).toBeGreaterThan(0);
  const total = await pg!`SELECT SUM(gib_hours)::float8 AS h, SUM(amount_micros)::bigint AS m
                            FROM volume_billing_usage WHERE org_id=${orgId} AND resource_id='vol_bill'`;
  expect(Number(total[0]!.h)).toBeCloseTo(30, 3);
  expect(Math.abs(Number(total[0]!.m) - 30_000)).toBeLessThanOrEqual(MICROS_TRUNCATION_SLOP);

  // Replay: the watermark has advanced, so a second pass adds nothing.
  await sampleVolumeBilling();
  const again = await pg!`SELECT SUM(amount_micros)::bigint AS m FROM volume_billing_usage
                            WHERE org_id=${orgId} AND resource_id='vol_bill'`;
  expect(Math.abs(Number(again[0]!.m) - 30_000)).toBeLessThanOrEqual(MICROS_TRUNCATION_SLOP);
});

dbTest('metered and debited stay separate while enforcement is off', async () => {
  const usage = await getVolumeUsage(orgId, { sinceMs: Date.now() - 3 * 86_400_000 });
  const billed = usage.resources.find((r) => r.resource_id === 'vol_bill');
  expect(billed).toBeTruthy();
  expect(Math.abs(billed!.metered_micros - 30_000)).toBeLessThanOrEqual(MICROS_TRUNCATION_SLOP);
  // flags.billing_enforced is off in this database, so nothing was taken from
  // a wallet. Collapsing these two into one number would hide a dry run.
  expect(billed!.debited_micros).toBe(0);
  expect(usage.total_metered_micros).toBeGreaterThanOrEqual(30_000 - MICROS_TRUNCATION_SLOP);
  expect(usage.by_kind.some((k) => k.resource_kind === 'volume')).toBe(true);
});

dbTest('every engine and legacy row meters as one product kind', async () => {
  await setRates({ 'flags.bill_volumes': true, 'billing.volume_gib_hour_micros': 1000 });
  // juicefs + a NULL kind is exactly the legacy shape 0104 describes.
  await pg!`INSERT INTO volumes(id,org_id,name,type,driver,kind,host_id,size_gb,state,created_at)
            VALUES('vol_legacy',${orgId},'vol_legacy','shared','juicefs',NULL,${hostId},6,'available',now())`;
  const [row] = await pg!`SELECT resource_kind FROM volume_billing_intervals WHERE resource_id='vol_legacy'`;
  expect(row!.resource_kind).toBe('volume');
  const kinds = await pg!`SELECT DISTINCT resource_kind FROM volume_billing_intervals WHERE org_id=${orgId}`;
  expect(kinds.map((k: any) => k.resource_kind).sort()).toEqual(['volume']);
});

dbTest('turning the meter off stops new intervals without erasing receipts', async () => {
  await setRates({ 'flags.bill_volumes': false });
  await mkVolume('vol_after_off', 5);
  const open = await pg!`SELECT count(*)::int AS n FROM volume_billing_intervals WHERE resource_id='vol_after_off'`;
  expect(open[0]!.n).toBe(0);
  const kept = await pg!`SELECT SUM(amount_micros)::bigint AS m FROM volume_billing_usage
                           WHERE org_id=${orgId} AND resource_id='vol_bill'`;
  expect(Math.abs(Number(kept[0]!.m) - 30_000)).toBeLessThanOrEqual(MICROS_TRUNCATION_SLOP);   // history survives the switch
});
