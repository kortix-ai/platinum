// Per-op latency history for the admin Metrics tab, read straight off
// host_commands. Every command already carries created_at → picked_at →
// finished_at, so there is no sampler and no new table: a day bucket's avg and
// p99 are computed at read time.
//
//   total = finished − created   (what the caller waited for)
//   queue = picked   − created   (waiting for a host to claim it)
//   run   = finished − picked    (the host doing the work)
//
// Latency is over 'done' rows only; a failure's duration measures something
// else (a timeout, an early refusal), so failures are counted, not averaged.
//
// Dedicated-pool traffic is left out: a command on a non-general host, or for a
// sandbox that asked for a dedicated pool (and may have spilled onto general).
// VULCAN's CI runners are that traffic: 65% of prod creates on 2026-10-27,
// ~2x slower to clone, so the mix alone took create avg 1.9 -> 2.4 s and p99
// 3.6 -> 12.0 s while every other org stayed flat. The chart is the fleet as
// customers see it; `excluded` says how much was left out.
// Days are UTC: date_trunc on a timestamptz truncates in the SESSION timezone,
// so the timestamp is converted first.
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { GENERAL_POOL } from './hostPools';

export type DayPoint = {
  day: string;
  n: number;
  failed: number;
  avgMs: number | null;
  p99Ms: number | null;
  queueAvgMs: number | null;
  queueP99Ms: number | null;
  runAvgMs: number | null;
  runP99Ms: number | null;
  excluded: number;
};

export type OpSeries = { op: string; points: DayPoint[] };

const num = (v: unknown) => (v == null ? null : Math.round(Number(v)));

export async function opLatencySeries(days: number): Promise<OpSeries[]> {
  const rows = await db.execute(sql`
    -- Two small id sets, hashed once. A per-row join to sandboxes made the
    -- 30-day read 7x slower (2.3 -> 16.9 s on prod).
    WITH ded_sbx AS MATERIALIZED (SELECT id FROM sandboxes WHERE pool <> ${GENERAL_POOL}),
         ded_host AS MATERIALIZED (SELECT id FROM hosts WHERE pool <> ${GENERAL_POOL}),
    c AS (
      SELECT hc.op, hc.status,
             to_char(date_trunc('day', hc.created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
             extract(epoch FROM hc.finished_at - hc.created_at) * 1000 AS total_ms,
             extract(epoch FROM hc.picked_at   - hc.created_at) * 1000 AS queue_ms,
             extract(epoch FROM hc.finished_at - hc.picked_at)  * 1000 AS run_ms,
             (ds.id IS NOT NULL OR dh.id IS NOT NULL) AS dedicated
        FROM host_commands hc
        LEFT JOIN ded_sbx ds ON ds.id = hc.sandbox_id
        LEFT JOIN ded_host dh ON dh.id = hc.host_id
       WHERE hc.created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
                              - make_interval(days => ${days - 1})
         AND hc.status IN ('done', 'failed')
         AND hc.finished_at IS NOT NULL
    )
    SELECT op, day,
           count(*) FILTER (WHERE status = 'done'   AND NOT dedicated) AS n,
           count(*) FILTER (WHERE status = 'failed' AND NOT dedicated) AS failed,
           count(*) FILTER (WHERE dedicated) AS excluded,
           avg(total_ms) FILTER (WHERE status = 'done' AND NOT dedicated) AS avg_ms,
           percentile_cont(0.99) WITHIN GROUP (ORDER BY total_ms) FILTER (WHERE status = 'done' AND NOT dedicated) AS p99_ms,
           avg(queue_ms) FILTER (WHERE status = 'done' AND NOT dedicated) AS queue_avg_ms,
           percentile_cont(0.99) WITHIN GROUP (ORDER BY queue_ms) FILTER (WHERE status = 'done' AND NOT dedicated) AS queue_p99_ms,
           avg(run_ms) FILTER (WHERE status = 'done' AND NOT dedicated) AS run_avg_ms,
           percentile_cont(0.99) WITHIN GROUP (ORDER BY run_ms) FILTER (WHERE status = 'done' AND NOT dedicated) AS run_p99_ms
      FROM c
     GROUP BY op, day
     ORDER BY op, day
  `);
  const byOp = new Map<string, DayPoint[]>();
  for (const r of rows as any[]) {
    const points = byOp.get(r.op) ?? [];
    points.push({
      day: r.day,
      n: Number(r.n),
      failed: Number(r.failed),
      avgMs: num(r.avg_ms),
      p99Ms: num(r.p99_ms),
      queueAvgMs: num(r.queue_avg_ms),
      queueP99Ms: num(r.queue_p99_ms),
      runAvgMs: num(r.run_avg_ms),
      runP99Ms: num(r.run_p99_ms),
      excluded: Number(r.excluded),
    });
    byOp.set(r.op, points);
  }
  return [...byOp].map(([op, points]) => ({ op, points }));
}

// Read from admin_op_latency_daily (adminRollups.ts): the region leader stores
// every closed day once, exactly, and rebuilds today every 5 minutes. The live
// read above took 12.7 s for 7 days and 14.5 s for 30 on prod (2026-11-08); it
// stays as the definition the rollup mirrors and for tests.
export async function storedOpLatencySeries(days: number, ex: { execute: (q: any) => Promise<any> } = db): Promise<OpSeries[]> {
  const from = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  const rows = await ex.execute(sql`
    SELECT day, op, n, failed, excluded, avg_ms, p99_ms, queue_avg_ms, queue_p99_ms, run_avg_ms, run_p99_ms
      FROM admin_op_latency_daily WHERE day >= ${from} ORDER BY op, day`);
  const byOp = new Map<string, DayPoint[]>();
  for (const r of (Array.isArray(rows) ? rows : (rows as any)?.rows ?? []) as any[]) {
    const points = byOp.get(r.op) ?? [];
    points.push({
      day: r.day, n: Number(r.n), failed: Number(r.failed),
      avgMs: num(r.avg_ms), p99Ms: num(r.p99_ms), queueAvgMs: num(r.queue_avg_ms), queueP99Ms: num(r.queue_p99_ms),
      runAvgMs: num(r.run_avg_ms), runP99Ms: num(r.run_p99_ms), excluded: Number(r.excluded),
    });
    byOp.set(r.op, points);
  }
  return [...byOp].map(([op, points]) => ({ op, points }));
}

const cache = new Map<number, { at: number; ops: OpSeries[] }>();
export async function cachedOpLatencySeries(days: number): Promise<OpSeries[]> {
  const hit = cache.get(days);
  if (hit && Date.now() - hit.at < 60_000) return hit.ops;
  const ops = await storedOpLatencySeries(days);
  cache.set(days, { at: Date.now(), ops });
  return ops;
}
