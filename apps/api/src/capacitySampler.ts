// The demand side of the capacity plan (capacityPlan.ts), run by this region's
// leader every 5 minutes:
//
//   1. sample   what every org has allocated now, per host pool, into
//               capacity_samples (one row per org × region × pool × 5 minutes);
//   2. backfill the 7 days before the first sample, once, from the billing
//               segments, so the plan has a week of history on its first day;
//   3. plan     compute the region's capacity plan and store it in region_state
//               'capacity.plan', where alert-cron reads it;
//   4. prune    samples older than 35 days;
//   5. usage    what every host has SOLD against what it USES (host_util_samples,
//               one row per host × 5 minutes, kept HOST_UTIL_RETENTION_DAYS).
//
// Everything here reads and writes this region's own database: sandboxes,
// hosts, capacity_samples and region_state are regional (db/ownership.ts).

import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { cfgNumber, K, orgPoolLimits, orgTierName, tierPoolCap } from './config';
import { cpuAllocRatio, ramAllocRatioFor } from './scheduler';
import { publicRegionForDatacenter } from './regions';
import {
  computeCapacityPlan, DEFAULT_PLAN_PARAMS,
  type CapacityPlan, type PlanHost, type PlanOrg, type PlanSample,
} from './capacityPlan';

const SAMPLE_EVERY_MS = 5 * 60_000;
const SAMPLE_RETENTION_DAYS = 35;
// A year and a month: ratio and pricing decisions compare a season with the last.
// One row per host per 5 minutes, ~105k rows per host per year.
export const HOST_UTIL_RETENTION_DAYS = 400;
// A VM's cgroup sample is current for 3 heartbeats plus slack (sandboxes.ts LIVE_STALE_MS).
const RES_FRESH_S = 95;
export const PLAN_STATE_KEY = 'capacity.plan';
const BACKFILL_STATE_KEY = 'capacity.backfilled_at';
const BACKFILL_STEP = '15 minutes';


type Exec = { execute: (q: any) => Promise<any> };
const rows = (r: any): any[] => (Array.isArray(r) ? r : (r?.rows ?? []));
const regionOf = (r: string | null | undefined) => publicRegionForDatacenter(r) ?? r ?? 'unknown';

/** Record this 5-minute bucket's allocation per org × region × pool. Idempotent per bucket. */
export async function sampleCapacity(ex: Exec = db): Promise<number> {
  const r = await ex.execute(sql`
    INSERT INTO capacity_samples (ts, region, pool, org_id, sandboxes, cpu, ram_mb, disk_gb)
    SELECT to_timestamp(floor(extract(epoch FROM now()) / 300) * 300),
           COALESCE(region, 'unknown'), COALESCE(placed_pool, 'general'), org_id,
           count(*)::int, COALESCE(sum(cpu), 0)::int, COALESCE(sum(ram_mb), 0)::bigint, COALESCE(sum(disk_gb), 0)::int
      FROM sandboxes
     -- The allocated set, stated verbatim as the live-disk partial indexes'
     -- predicate (liveDiskIndex.int.test.ts) and as orgPool.ts counts it.
     WHERE deleted_at IS NULL AND state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')
     GROUP BY 2, 3, 4
    ON CONFLICT DO NOTHING
    RETURNING 1
  `);
  return rows(r).length;
}

/**
 * Record this 5-minute bucket's SOLD vs USED per host. Sold: cpu_allocated and
 * ram_allocated_mb, what placement counts. Used: the host's own measurements
 * (mem_used_pct, vm_slice_mem_pct, cpu_used_pct from the heartbeat) and, per
 * running VM with a fresh cgroup sample, memory.current against its declared
 * RAM. Idempotent per bucket.
 *
 * Every metadata read is type-guarded: sandboxes.metadata is caller-supplied on
 * create, so a poisoned res.at or res.memCurrentBytes must read as "no sample",
 * never abort the statement for the whole fleet (the hosts.ts heartbeat writer
 * guards the same keys for the same reason).
 */
export async function sampleHostUtil(ex: Exec = db): Promise<number> {
  const r = await ex.execute(sql`
    -- res.at is written by the heartbeat as Date.toISOString() (hosts.ts): UTC
    -- with a Z, which orders as text once its shape is checked. Neither the
    -- shape test nor the text comparison can throw, so a poisoned value is only
    -- "not fresh" ('garbage' sorts after '2026-…', hence the shape test). A
    -- ::timestamptz cast would throw, and Postgres does not promise to test one
    -- operand of an AND before another.
    WITH cut AS (
      SELECT to_char((now() AT TIME ZONE 'UTC') - make_interval(secs => ${RES_FRESH_S}), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS fresh_after,
             to_char((now() AT TIME ZONE 'UTC') + interval '60 seconds', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS fresh_before
    ), vm AS (
      SELECT s.host_id, s.state, s.ram_mb, s.cpu,
             -- Outer CASE: its WHEN is tested before its THEN, so the cast only
             -- ever sees a JSON number.
             CASE WHEN jsonb_typeof(s.metadata->'res'->'memCurrentBytes') = 'number' THEN
               CASE WHEN s.state = 'running' AND s.ram_mb > 0
                     AND (s.metadata->'res'->>'at') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$'
                     AND (s.metadata->'res'->>'at') BETWEEN (SELECT fresh_after FROM cut) AND (SELECT fresh_before FROM cut)
                    THEN (s.metadata->'res'->>'memCurrentBytes')::float8 END END AS mem_bytes,
             CASE WHEN jsonb_typeof(s.metadata->'res'->'cpuPct') = 'number' THEN
               CASE WHEN s.state = 'running'
                     AND (s.metadata->'res'->>'at') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$'
                     AND (s.metadata->'res'->>'at') BETWEEN (SELECT fresh_after FROM cut) AND (SELECT fresh_before FROM cut)
                    THEN (s.metadata->'res'->>'cpuPct')::float8 / 100 * s.cpu END END AS cores
        FROM sandboxes s
       WHERE s.deleted_at IS NULL AND s.host_id IS NOT NULL AND s.state IN ('running', 'stopped')
    ), per_host AS (
      SELECT host_id,
             count(*) FILTER (WHERE state = 'running')::int AS running,
             count(*) FILTER (WHERE state = 'stopped')::int AS stopped,
             count(mem_bytes)::int AS sampled,
             COALESCE(sum(ram_mb) FILTER (WHERE mem_bytes IS NOT NULL), 0)::bigint AS declared_mb,
             COALESCE(round(sum(mem_bytes) / 1048576), 0)::bigint AS used_mb,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY mem_bytes / 1048576 / ram_mb) AS p50,
             percentile_cont(0.9) WITHIN GROUP (ORDER BY mem_bytes / 1048576 / ram_mb) AS p90,
             max(mem_bytes / 1048576 / ram_mb) AS mx,
             sum(cores) AS cores
        FROM vm GROUP BY host_id
    )
    INSERT INTO host_util_samples (ts, host_id, region, pool, cpu_total, cpu_allocated, cpu_used_pct,
                                   ram_total_mb, ram_allocated_mb, mem_used_pct, vm_slice_mem_pct,
                                   running, stopped, vm_sampled, vm_declared_mb, vm_used_mb,
                                   residency_p50, residency_p90, residency_max, vm_cpu_cores)
    SELECT to_timestamp(floor(extract(epoch FROM now()) / 300) * 300), h.id,
           COALESCE(h.region, 'unknown'), COALESCE(h.pool, 'general'),
           h.cpu_total, h.cpu_allocated,
           CASE WHEN jsonb_typeof(h.metadata->'cpu_used_pct') = 'number' THEN (h.metadata->>'cpu_used_pct')::float8 END,
           h.ram_total_mb, h.ram_allocated_mb,
           CASE WHEN jsonb_typeof(h.metadata->'mem_used_pct') = 'number' THEN (h.metadata->>'mem_used_pct')::float8 END,
           CASE WHEN jsonb_typeof(h.metadata->'vm_slice_mem_pct') = 'number' THEN (h.metadata->>'vm_slice_mem_pct')::float8 END,
           COALESCE(p.running, 0), COALESCE(p.stopped, 0), COALESCE(p.sampled, 0),
           COALESCE(p.declared_mb, 0), COALESCE(p.used_mb, 0), p.p50, p.p90, p.mx, p.cores
      FROM hosts h LEFT JOIN per_host p ON p.host_id = h.id
     -- A host that is not heartbeating has no measurement to record; its
     -- absence from the series is the honest signal.
     WHERE h.state NOT IN ('lost', 'terminated') AND h.last_heartbeat > now() - interval '2 minutes'
    ON CONFLICT DO NOTHING
    RETURNING 1
  `);
  return rows(r).length;
}

/**
 * Reconstruct the 7 days before sampling began from billing_usage_segments
 * (bill_state 'compute': a sandbox holding host allocation), at 15-minute
 * resolution, one day per statement. Runs once per region; the marker in
 * region_state records it. A sandbox with two overlapping segments counts once.
 */
export async function backfillCapacitySamples(ex: Exec = db, days = 7): Promise<number> {
  const done = rows(await ex.execute(sql`SELECT 1 FROM region_state WHERE key = ${BACKFILL_STATE_KEY}`));
  if (done.length) return 0;
  let inserted = 0;
  for (let d = days; d >= 1; d--) {
    // Each compute segment expands into the 15-minute points inside its own
    // interval (started_at <= ts < ended_at), so the cost is linear in segments.
    // The first version joined every point to every segment of the day and hit
    // prod's 30 s statement timeout (2026-11-03): eu-west got no history. This
    // shape reads one day of prod segments in ~0.4 s.
    const r = await ex.execute(sql`
      WITH win AS (
        SELECT date_trunc('hour', now()) - make_interval(days => ${d}) AS lo,
               date_trunc('hour', now()) - make_interval(days => ${d - 1}) AS hi
      ), seg AS (
        SELECT g.org_id, g.sandbox_id, g.cpu, g.ram_mb, g.disk_gb,
               greatest(g.started_at, win.lo) AS a, least(COALESCE(g.ended_at, now()), win.hi) AS b
          FROM billing_usage_segments g, win
         WHERE g.bill_state = 'compute'
           AND g.started_at < win.hi
           AND (g.ended_at > win.lo OR g.ended_at IS NULL)
      ), per_box AS (
        SELECT t.ts, s.org_id, s.sandbox_id, max(s.cpu) AS cpu, max(s.ram_mb) AS ram_mb, max(s.disk_gb) AS disk_gb
          FROM seg s,
               LATERAL generate_series(
                 to_timestamp(ceil(extract(epoch FROM s.a) / 900) * 900),
                 s.b - interval '1 microsecond', interval '${sql.raw(BACKFILL_STEP)}') AS t(ts)
         GROUP BY t.ts, s.org_id, s.sandbox_id
      )
      INSERT INTO capacity_samples (ts, region, pool, org_id, sandboxes, cpu, ram_mb, disk_gb)
      SELECT b.ts, COALESCE(s.region, 'unknown'), COALESCE(s.placed_pool, 'general'), b.org_id,
             count(*)::int, COALESCE(sum(b.cpu), 0)::int, COALESCE(sum(b.ram_mb), 0)::bigint, COALESCE(sum(b.disk_gb), 0)::int
        FROM per_box b JOIN sandboxes s ON s.id = b.sandbox_id
       GROUP BY 1, 2, 3, 4
      ON CONFLICT DO NOTHING
      RETURNING 1
    `);
    inserted += rows(r).length;
  }
  await ex.execute(sql`
    INSERT INTO region_state (key, value, updated_by) VALUES (${BACKFILL_STATE_KEY}, ${JSON.stringify({ at: new Date().toISOString(), rows: inserted })}::jsonb, 'capacity-sampler')
    ON CONFLICT (key) DO NOTHING
  `);
  return inserted;
}

/**
 * A backfill that failed is not tried again: it would run every planner tick,
 * forever, because the marker is only written on success. Prod 2026-11-03: a day
 * of billing_usage_segments (7.9 GB, ~82k segments ending per hour) outlasts the
 * role's 30 s statement_timeout, and neither the started_at nor the ended_at index
 * narrows an overlap with a day a week ago, so each try walked the table until it
 * was cancelled. The samples build up on their own; the plan's window fills in days.
 */
async function recordBackfillGaveUp(ex: Exec, e: any): Promise<void> {
  const error = String(e?.message ?? e).slice(0, 200);
  console.error(`[capacity] backfill failed, not retried: ${error}; samples accumulate from now on`);
  await ex.execute(sql`
    INSERT INTO region_state (key, value, updated_by)
    VALUES (${BACKFILL_STATE_KEY}, ${JSON.stringify({ at: new Date().toISOString(), failed: true, error })}::jsonb, 'capacity-sampler')
    ON CONFLICT (key) DO NOTHING
  `);
}

/** The capacity plan of every region whose hosts or samples live in this database. */
export async function loadCapacityPlans(ex: Exec = db, now = new Date()): Promise<CapacityPlan[]> {
  const days = DEFAULT_PLAN_PARAMS.windowDays;
  const [hostRows, sampleRows, denialRows] = await Promise.all([
    ex.execute(sql`
      SELECT region, COALESCE(pool, 'general') AS pool,
             (state = 'ready' AND COALESCE(metadata->>'cordoned', '') <> 'true'
               AND last_heartbeat > now() - interval '2 minutes') AS ready,
             cpu_total, ram_total_mb, disk_total_gb, cpu_allocated, ram_allocated_mb, disk_allocated_gb
        FROM hosts WHERE state <> 'lost' AND state <> 'terminated'`),
    ex.execute(sql`
      SELECT ts, region, pool, org_id, cpu, ram_mb, disk_gb FROM capacity_samples
       WHERE ts > now() - make_interval(days => ${days})`),
    ex.execute(sql`
      SELECT org_id, sum(1 + COALESCE((metadata->>'suppressed')::int, 0))::int AS n FROM audit_events
       WHERE action = 'sandbox.create.pool_exceeded' AND created_at > now() - interval '1 hour' AND org_id IS NOT NULL
       GROUP BY org_id`),
  ]);
  const hosts: PlanHost[] = rows(hostRows).map((h) => ({
    region: regionOf(h.region), pool: String(h.pool), ready: Boolean(h.ready),
    cpuTotal: Number(h.cpu_total), ramTotalMb: Number(h.ram_total_mb), diskTotalGb: Number(h.disk_total_gb),
    cpuAllocated: Number(h.cpu_allocated), ramAllocatedMb: Number(h.ram_allocated_mb), diskAllocatedGb: Number(h.disk_allocated_gb),
  }));
  const samples: PlanSample[] = rows(sampleRows).map((s) => ({
    ts: new Date(s.ts).toISOString(), region: regionOf(s.region), pool: String(s.pool), orgId: String(s.org_id),
    cpu: Number(s.cpu), ramMb: Number(s.ram_mb), diskGb: Number(s.disk_gb),
  }));
  const denials = new Map<string, number>(rows(denialRows).map((r) => [String(r.org_id), Number(r.n)]));
  const orgIds = [...new Set([...samples.map((s) => s.orgId), ...denials.keys()])];
  const names = new Map<string, string>();
  const archived = new Set<string>();
  if (orgIds.length) {
    const ids = sql`ARRAY[${sql.join(orgIds.map((id) => sql`${id}`), sql`, `)}]::text[]`;
    const nameRows = rows(await ex.execute(sql`
      SELECT o.id, o.name, EXISTS (SELECT 1 FROM org_tombstones t WHERE t.org_id = o.id) AS archived
        FROM bauth_organization o WHERE o.id = ANY(${ids})`));
    for (const r of nameRows) {
      names.set(String(r.id), String(r.name));
      if (r.archived === true) archived.add(String(r.id));
    }
  }
  const orgs: PlanOrg[] = orgIds.map((id) => {
    const p = orgPoolLimits(id);
    return {
      orgId: id, name: names.get(id) ?? null, tier: orgTierName(id),
      cap: { cpu: p.maxTotalCpu, ramMb: p.maxTotalRamMb, diskGb: p.maxTotalDiskGb },
      denials1h: denials.get(id) ?? 0,
      archived: archived.has(id),
    };
  });
  const params = { ...DEFAULT_PLAN_PARAMS, fleetSharePct: cfgNumber(K.ORG_MAX_FLEET_SHARE_PCT), ramRatioFor: ramAllocRatioFor, cpuRatio: cpuAllocRatio() };
  // A region is one we run hosts in, or one whose samples name it. 'unknown' (a
  // sandbox with no region: the warm pool, once, 2026-11-04 04:45) is neither,
  // and planned on its own it read "critical, no hosts to buy" on every admin tab.
  const regions = [...new Set([...hosts.map((h) => h.region), ...samples.map((s) => s.region).filter((r) => r !== 'unknown')])].sort();
  const signupPool = { cpu: tierPoolCap(null, 'maxTotalCpu'), ramMb: tierPoolCap(null, 'maxTotalRamMb'), diskGb: tierPoolCap(null, 'maxTotalDiskGb') };
  return regions.map((region) => computeCapacityPlan({
    region, now, signupPool,
    hosts: hosts.filter((h) => h.region === region),
    samples: samples.filter((s) => s.region === region),
    orgs, params,
  }));
}

/**
 * One planner tick: sample, backfill once, plan, store, prune. Never throws.
 *
 * On the control pool. The tick runs every 5 minutes outside any request; on
 * the request pool its statements held up the user queries postgres.js
 * pipelines behind them. Prod 2026-11-04/05: its audit_events pool_exceeded
 * count logged [db.background.slow] "on the request pool" 15 times in 24 h,
 * p50 2.1 s, max 5.7 s. Same move as the re-push pass (#2805).
 */
export async function capacityPlannerTick(ex?: Exec): Promise<CapacityPlan[] | null> {
  try {
    // Resolved here, not imported at the top: route suites mock db/client with
    // a stub that has only `db`, and they load this module through admin.ts.
    const run: Exec = ex ?? (await import('./db/client')).dbControl;
    await sampleCapacity(run);
    // Its own catch: a failure here must not cost the capacity plan its tick.
    await sampleHostUtil(run).catch((e) => console.error(`[capacity] host usage sample failed: ${e?.message ?? e}`));
    await backfillCapacitySamples(run).catch((e) => recordBackfillGaveUp(run, e));
    const plans = await loadCapacityPlans(run);
    await run.execute(sql`
      INSERT INTO region_state (key, value, updated_by, updated_at)
      VALUES (${PLAN_STATE_KEY}, ${JSON.stringify(plans)}::jsonb, 'capacity-sampler', now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()
    `);
    await run.execute(sql`DELETE FROM capacity_samples WHERE ts < now() - make_interval(days => ${SAMPLE_RETENTION_DAYS})`);
    await run.execute(sql`DELETE FROM host_util_samples WHERE ts < now() - make_interval(days => ${HOST_UTIL_RETENTION_DAYS})`);
    return plans;
  } catch (e: any) {
    console.error(`[capacity] planner tick failed: ${e?.message ?? e}`);
    return null;
  }
}

/** Run the planner on this region's leader every 5 minutes (first tick after 30 s). */
export function startCapacityPlanner(isLeader: () => boolean): void {
  const tick = () => { if (isLeader()) void capacityPlannerTick(); };
  setTimeout(tick, 30_000).unref?.();
  setInterval(tick, SAMPLE_EVERY_MS).unref?.();
}
