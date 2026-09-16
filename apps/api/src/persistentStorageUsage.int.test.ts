import { afterAll, expect } from 'bun:test';
import { sql } from 'drizzle-orm';
import { dbTest, intPg } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';
import { db } from './db/client';
import { K, loadConfig } from './config';
import { usagePeriod, usageSeries, usageWindow } from './usageSource';
import { getOrgPeriodUsage, getOrgUsage, getOrgUsageBySandbox } from './billing';

const pg = intPg(2);
const FROM = Date.parse('2026-05-02T10:00:00Z');
const TO = Date.parse('2026-05-02T14:00:00Z');

afterAll(async () => { await pg.end(); });

// Period totals must preserve the actual rounded charge (7/3 is a repeating
// decimal), even after sandbox usage moves entirely to compact segments.
dbTest('retained storage has exact period costs, every category, no sandbox mount duplication', async () => {
  const orgId = await makeOrg(pg);
  const prior = await pg`SELECT value FROM app_config WHERE key = ${K.COMPACT_READ_FROM}`;
  try {
    for (const kind of ['local_volume', 'shared_volume', 'snapshot_retention', 'backup_retention']) {
      await pg`INSERT INTO persistent_storage_usage
        (org_id, resource_id, resource_kind, usage_day, gib_hours, amount_micros, started_at, settled_through)
        VALUES (${orgId}, ${'test_' + kind}, ${kind}, '2026-05-02', 3, 7,
                ${new Date(FROM)}, ${new Date(TO)})`;
    }
    for (const cutoff of ['', '2026-05-01T00:00:00.000Z']) {
      await pg`INSERT INTO app_config (key, value, updated_by)
        VALUES (${K.COMPACT_READ_FROM}, to_jsonb(${cutoff}::text), 'cutover:persistent-storage-reader-test')
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by`;
      await loadConfig();
      const result = await getOrgPeriodUsage(orgId, Date.parse('2026-05-01T00:00:00Z'));
      expect(result.total_micros).toBe(28);
      for (const kind of ['local_volume', 'shared_volume', 'snapshot_retention', 'backup_retention']) {
        expect(result.by_event[`storage.retention/${kind}`]).toMatchObject({ units: 3, micros: 7 });
      }
      const window = await getOrgUsage(orgId, FROM);
      expect(window.total_micros).toBe(28);
      const previousMonth = await getOrgPeriodUsage(orgId, Date.parse('2026-04-01T00:00:00Z'));
      expect(previousMonth.total_micros).toBe(0);
      const sandboxUsage = await getOrgUsageBySandbox(orgId, FROM);
      expect(sandboxUsage.by_sandbox).toEqual([]);
    }
  } finally {
    if (prior.length) await pg`UPDATE app_config SET value = ${pg.json(prior[0].value)} WHERE key = ${K.COMPACT_READ_FROM}`;
    else await pg`DELETE FROM app_config WHERE key = ${K.COMPACT_READ_FROM}`;
    await loadConfig();
    await cleanupOrg(pg, orgId);
  }
});

dbTest('retained-storage chart clips both window edges, fills each UTC bucket, and freezes at settlement', async () => {
  const orgId = await makeOrg(pg);
  try {
    await pg`INSERT INTO persistent_storage_usage
      (org_id, resource_id, resource_kind, usage_day, gib_hours, amount_micros, started_at, settled_through)
      VALUES (${orgId}, 'window_resource', 'shared_volume', '2026-05-02', 3, 28,
              ${new Date(FROM)}, ${new Date(TO)})`;
    const sum = async (source: ReturnType<typeof usagePeriod>) => {
      const [row] = await db.execute(sql`SELECT SUM(cost_micros) AS cost, SUM(quantity) AS quantity
        FROM ${source} u WHERE org_id = ${orgId}`) as any[];
      return { cost: Number(row.cost), quantity: Number(row.quantity) };
    };
    const lo = FROM + 30 * 60_000;
    const hi = TO - 30 * 60_000;
    expect(await sum(usageWindow(lo, hi))).toEqual({ cost: 21, quantity: 2.25 });
    expect(await sum(usageSeries(lo, hi, 'hour'))).toEqual({ cost: 21, quantity: 2.25 });
    expect(await sum(usageSeries(lo, hi, 'day'))).toEqual({ cost: 21, quantity: 2.25 });
    expect(await sum(usageWindow(TO, TO + 86400_000))).toEqual({ cost: 0, quantity: 0 });
    const rows = await db.execute(sql`SELECT ts, cost_micros FROM ${usageSeries(FROM, TO, 'hour')} u
      WHERE org_id = ${orgId} ORDER BY ts`) as any[];
    expect(rows).toHaveLength(4);
    expect(rows.map(row => Number(row.cost_micros))).toEqual([7, 7, 7, 7]);
    expect(rows.map(row => new Date(row.ts).getUTCHours())).toEqual([10, 11, 12, 13]);
  } finally { await cleanupOrg(pg, orgId); }
});

dbTest('nonuniform storage receipts do not invent charges inside a disabled gap', async () => {
  const orgId = await makeOrg(pg);
  try {
    // Two charged hours separated by a two-hour metering gap. A daily receipt
    // cannot reconstruct their separate rates, so attribute at its final billed
    // instant instead of spreading the charge across the disabled gap.
    await pg`INSERT INTO persistent_storage_usage
      (org_id, resource_id, resource_kind, usage_day, gib_hours, amount_micros, started_at, settled_through, uniform)
      VALUES (${orgId}, 'gapped_resource', 'local_volume', '2026-05-02', 2, 28,
              ${new Date(FROM)}, ${new Date(TO)}, false)`;
    const cost = async (source: ReturnType<typeof usagePeriod>) => {
      const [row] = await db.execute(sql`SELECT COALESCE(SUM(cost_micros),0) AS cost
        FROM ${source} u WHERE org_id = ${orgId}`) as any[];
      return Number(row.cost);
    };
    const gapFrom = FROM + 3600_000;
    const gapTo = TO - 3600_000;
    expect(await cost(usageWindow(gapFrom, gapTo))).toBe(0);
    expect(await cost(usageSeries(gapFrom, gapTo, 'hour'))).toBe(0);
    expect(await cost(usageWindow(FROM, TO))).toBe(28);
    expect(await cost(usageSeries(FROM, TO, 'hour'))).toBe(28);
    expect(await cost(usagePeriod('2026-05-01'))).toBe(28);
    expect(await cost(usageWindow(TO, TO + 3600_000))).toBe(0);
  } finally { await cleanupOrg(pg, orgId); }
});
