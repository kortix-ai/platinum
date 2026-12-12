// The sampler-computed /metrics billing gauges must say exactly what the old
// per-scrape SQL said. The reference below is that SQL as it stood in server.ts
// and billingHealth.ts; both sides run in ONE transaction, so they share now(),
// and the comparison is redone as each fixture is added. Every fixture that the
// old filters exclude is seeded OLDER than everything before it, so a dropped
// filter would make it the new MIN and fail the comparison at that step.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { db } from './db/client';
import { ARCHIVED_SETTLE_SECS } from './billingMeter';
import { usageMicros, usageWindow } from './usageSource';
import { billingCycleGauges, refreshBillingCycleGauges, __resetBillingCycleGauges } from './billingCycleGauges';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '';
let TPL = '';
const SBX: string[] = [];
const EVENTS: string[] = [];

/** The pre-change statements, verbatim. */
const oldSql = (nowMs: number) => sql`
  SELECT
    (SELECT COALESCE(SUM(${usageMicros()}), 0)::bigint
       FROM ${usageWindow(nowMs - 3600_000)} usage_events) AS billing_micros_last_hour,
    (SELECT COALESCE(GREATEST(EXTRACT(EPOCH FROM (now() - MIN(GREATEST(COALESCE(w.storage_billed_through, w.billed_through),
                                                               COALESCE(s.billable_since, w.storage_billed_through, w.billed_through))
                                                      + CASE WHEN s.state = 'archived'
                                                             THEN ${sql.raw(`interval '${ARCHIVED_SETTLE_SECS} seconds'`)}
                                                             ELSE interval '0' END))), 0)::int, 0)
       FROM sandbox_billing_watermark w
       JOIN sandboxes s ON s.id = w.sandbox_id
      WHERE w.finalized_at IS NULL AND s.deleted_at IS NULL
        AND s.state IN ('running', 'stopping', 'stopped', 'archived')
        AND COALESCE(s.disk_gb, 0) > 0
        AND (s.metadata->>'pool')::text IS DISTINCT FROM 'true') AS oldest_unsettled_storage_s`;

/** Old and new, same transaction, same now(), same window end. */
async function compare(label: string) {
  const nowMs = Date.now();
  await db.transaction(async (tx) => {
    const old = ((await tx.execute(oldSql(nowMs))) as any[])[0];
    __resetBillingCycleGauges({ samplerHere: true });
    await refreshBillingCycleGauges(tx, () => nowMs);
    const got = billingCycleGauges(() => nowMs)!;
    expect(got.microsLastHour, `${label}: micros`).toBe(String(old.billing_micros_last_hour));
    expect(got.oldestUnsettledStorageS, `${label}: storage age`).toBe(Number(old.oldest_unsettled_storage_s));
  });
}

async function box(opts: { state: string; hoursAgo: number; diskGb?: number }) {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL }, { state: opts.state, diskGb: opts.diskGb ?? 2 });
  SBX.push(id);
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = now() - (${opts.hoursAgo * 3600} || ' seconds')::interval,
                   storage_billed_through = now() - (${opts.hoursAgo * 3600} || ' seconds')::interval
             WHERE sandbox_id = ${id}`;
  return id;
}

async function event(cls: string, qty: number, price: number, minutesAgo: number) {
  const id = `be_cyc_${Math.random().toString(36).slice(2)}`;
  EVENTS.push(id);
  await pg!`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
            VALUES (${id}, ${ORG}, NULL, 'sandbox.uptime', ${cls}, ${qty}, ${price},
                    now() - (${minutesAgo * 60} || ' seconds')::interval)`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
});

afterAll(async () => {
  __resetBillingCycleGauges();
  if (!pg) return;
  if (EVENTS.length) await pg`DELETE FROM billing_events WHERE id IN ${pg(EVENTS)}`;
  for (const id of SBX) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('the last-hour usage sum matches the old query, storage divisor and window included', async () => {
  await compare('empty');
  await event('cpu', 600, 9, 10);
  await compare('one compute row');
  // GiB-seconds against a per-GiB-hour price: the /3600 must apply.
  await event('storage', 7200, 90, 20);
  await compare('plus a storage row');
  // Outside the hour: must not count.
  await event('cpu', 600, 9, 120);
  await compare('plus a row from two hours ago');
});

dbTest('the oldest unsettled storage age matches the old query across every filter', async () => {
  await compare('baseline');
  await box({ state: 'stopped', hoursAgo: 2 });
  await compare('a stopped box 2h behind');
  await box({ state: 'running', hoursAgo: 3 });
  await compare('a running box 3h behind');

  // Excluded by the old filters, each older than everything before it.
  await box({ state: 'stopped', hoursAgo: 4, diskGb: 0 });
  await compare('no disk');
  const pool = await box({ state: 'running', hoursAgo: 5 });
  await pg!`UPDATE sandboxes SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"pool":"true"}'::jsonb WHERE id = ${pool}`;
  await compare('warm pool');
  const fin = await box({ state: 'stopped', hoursAgo: 6 });
  await pg!`UPDATE sandbox_billing_watermark SET finalized_at = now() WHERE sandbox_id = ${fin}`;
  await compare('finalized');
  const del = await box({ state: 'stopped', hoursAgo: 7 });
  await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${del}`;
  await compare('deleted');
  await box({ state: 'failed-start', hoursAgo: 8 });
  await compare('a state storage does not accrue in');

  // Included, but adjusted. billable_since floors the watermark...
  const parked = await box({ state: 'stopped', hoursAgo: 9 });
  await pg!`UPDATE sandboxes SET billable_since = now() - interval '30 minutes' WHERE id = ${parked}`;
  await compare('billable_since floor');
  // ...and an archived box is credited its settle cadence: 3.5h behind reads 2.5h.
  await box({ state: 'archived', hoursAgo: 3.5 });
  await compare('archived credit');
  // Old enough that it IS the minimum even after the credit.
  await box({ state: 'archived', hoursAgo: 10 });
  await compare('archived minimum');
  // And the value the gauge then shows is the one an operator expects.
  const nowMs = Date.now();
  await refreshBillingCycleGauges(db, () => nowMs);
  expect(billingCycleGauges(() => nowMs)!.oldestUnsettledStorageS).toBeGreaterThanOrEqual(9 * 3600 - 5);
});
