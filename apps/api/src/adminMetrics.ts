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
// Days are UTC: date_trunc on a timestamptz truncates in the SESSION timezone,
// so the timestamp is converted first.
import { sql } from 'drizzle-orm';
import { db } from './db/client';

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
};

export type OpSeries = { op: string; points: DayPoint[] };

const num = (v: unknown) => (v == null ? null : Math.round(Number(v)));

export async function opLatencySeries(days: number): Promise<OpSeries[]> {
  const rows = await db.execute(sql`
    WITH c AS (
      SELECT op, status,
             to_char(date_trunc('day', created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
             extract(epoch FROM finished_at - created_at) * 1000 AS total_ms,
             extract(epoch FROM picked_at   - created_at) * 1000 AS queue_ms,
             extract(epoch FROM finished_at - picked_at)  * 1000 AS run_ms
        FROM host_commands
       WHERE created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
                           - make_interval(days => ${days - 1})
         AND status IN ('done', 'failed')
         AND finished_at IS NOT NULL
    )
    SELECT op, day,
           count(*) FILTER (WHERE status = 'done')   AS n,
           count(*) FILTER (WHERE status = 'failed') AS failed,
           avg(total_ms) FILTER (WHERE status = 'done') AS avg_ms,
           percentile_cont(0.99) WITHIN GROUP (ORDER BY total_ms) FILTER (WHERE status = 'done') AS p99_ms,
           avg(queue_ms) FILTER (WHERE status = 'done') AS queue_avg_ms,
           percentile_cont(0.99) WITHIN GROUP (ORDER BY queue_ms) FILTER (WHERE status = 'done') AS queue_p99_ms,
           avg(run_ms) FILTER (WHERE status = 'done') AS run_avg_ms,
           percentile_cont(0.99) WITHIN GROUP (ORDER BY run_ms) FILTER (WHERE status = 'done') AS run_p99_ms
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
    });
    byOp.set(r.op, points);
  }
  return [...byOp].map(([op, points]) => ({ op, points }));
}

// The tab is opened by a handful of operators, but each open is a 30-day range
// scan over host_commands. A minute of staleness is invisible on a daily chart.
const cache = new Map<number, { at: number; ops: OpSeries[] }>();
export async function cachedOpLatencySeries(days: number): Promise<OpSeries[]> {
  const hit = cache.get(days);
  if (hit && Date.now() - hit.at < 60_000) return hit.ops;
  const ops = await opLatencySeries(days);
  cache.set(days, { at: Date.now(), ops });
  return ops;
}
