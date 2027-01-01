// ADMIN ROLLUPS: the hourly aggregates the admin panel's analytics read instead
// of raw rows.
//
// WHY. Prod 2026-11-08, one call each on the EU control plane:
//   inference.json      24 h 4.8 s, 7 days timed out, 30 days 503
//                       (nine scans of up to 911k inference_requests rows)
//   profitability.json  24 h 55.6 s, 7 and 30 days 503
//                       (five scans of ~254k raw billing_events rows a day)
//   metrics.json        7 days 12.7 s, 30 days 14.5 s (all 893k host_commands)
//   billing.json        24 h 9.7 s (the same raw usage scan)
// Every one re-read raw rows per page load. A finished hour never changes, so
// it is aggregated once, here, and a page reads at most 720 small rows a group.
//
// WHAT IS KEPT (db/schema.ts, migration 0181):
//   admin_usage_hourly               usageSeries(…, 'hour') summed per org, event type and size class:
//                                    the SAME apportioned reader every billing surface uses, so a
//                                    window's total equals the raw read up to one partial hour at
//                                    each edge (the panel already labelled these figures approximate).
//   admin_inference_hourly           inference_requests per hour, org, upstream, model, status and
//                                    error: counts and sums exact, TTFT/total as histograms.
//   admin_inference_upstream_hourly  per upstream: the busiest minute, TTFT phase histograms, and the
//                                    attempts that did not serve.
//   admin_op_latency_daily           host_commands latency per UTC day and op, exact.
//
// PERCENTILES come from log-scale histograms (HIST: 112 buckets, each 2^(1/4) wide from 0.01 ms),
// so a p50 or p95 is within about ±10% of percentile_cont over the same rows. Sums and counts are
// exact. Daily op latency is computed with percentile_cont over the closed day: exact.
//
// HOW IT STAYS CURRENT. The region leader runs adminRollupTick every 5 minutes (server.ts):
//   forward   rebuild from the last covered hour up to now, at most 24 hours a tick, so a leader
//             that was down catches up without one huge statement; every 30 minutes the rebuild
//             starts 2 hours further back instead (late settlements and in-flight requests land
//             in hours already written);
//   backward  extend the covered range back toward RETAIN_DAYS a chunk at a time (the first
//             deploy fills 30 days in the background; nothing reads raw rows meanwhile);
//   prune     drop rows older than KEEP_DAYS.
// Each rebuild is DELETE + INSERT of whole buckets in one transaction, so a reader never sees a
// half-written hour. Progress lives in region_state 'admin.rollups'.

import { sql } from 'drizzle-orm';
import { usageMicros, usageSeries } from './usageSource';

type Exec = { execute: (q: any) => Promise<any>; transaction?: <T>(fn: (tx: any) => Promise<T>) => Promise<T> };
const rows = (r: any): any[] => (Array.isArray(r) ? r : (r?.rows ?? []));
const num = (v: unknown) => Number(v ?? 0) || 0;

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
/** How far back the panel offers (its longest window), filled in the background. */
const RETAIN_DAYS = 30;
/** Rows older than this are pruned. */
const KEEP_DAYS = 90;
export const STATE_KEY = 'admin.rollups';
/**
 * Bumped when the inference rows change meaning, so the leader rebuilds the
 * history it already covered. 2: skipped_open trail entries of served first
 * attempts are counted (v1 dropped them).
 */
export const INFERENCE_V = 2;

// ── Histograms ────────────────────────────────────────────────────────────────

export const HIST = { buckets: 112, minMs: 0.01, perOctave: 4 } as const;

/** The histogram bucket of a duration in ms; -1 for none. Bucket i covers [0.01·2^(i/4), 0.01·2^((i+1)/4)). */
export function histIndex(ms: number | null | undefined): number {
  if (ms == null || !Number.isFinite(ms)) return -1;
  if (ms <= HIST.minMs) return 0;
  return Math.min(HIST.buckets - 1, Math.max(0, Math.floor(HIST.perOctave * Math.log2(ms / HIST.minMs))));
}

export const emptyHist = (): number[] => new Array(HIST.buckets).fill(0);

/**
 * The p-th quantile (0..1) of a histogram, interpolated geometrically inside the
 * bucket that holds it; null when empty. Same rank convention as percentile_cont.
 */
export function histQuantile(hist: ArrayLike<number>, p: number): number | null {
  let total = 0;
  for (let i = 0; i < hist.length; i++) total += hist[i] || 0;
  if (total <= 0) return null;
  const rank = p * (total - 1);
  let seen = 0;
  for (let i = 0; i < hist.length; i++) {
    const c = hist[i] || 0;
    if (c <= 0) continue;
    if (seen + c > rank) {
      const lo = HIST.minMs * 2 ** (i / HIST.perOctave);
      const hi = HIST.minMs * 2 ** ((i + 1) / HIST.perOctave);
      const frac = c === 1 ? 0.5 : (rank - seen) / (c - 1 || 1);
      return lo * (hi / lo) ** Math.min(1, Math.max(0, frac));
    }
    seen += c;
  }
  return HIST.minMs * 2 ** (hist.length / HIST.perOctave);
}

export function addHist(into: number[], from: ArrayLike<number> | null | undefined): number[] {
  if (!from) return into;
  for (let i = 0; i < into.length && i < from.length; i++) into[i] += Number(from[i]) || 0;
  return into;
}

// ── Inference: raw rows → hourly rows (pure, unit-tested) ────────────────────

export const PHASE_KEYS = ['middleware', 'parse', 'gate', 'prep', 'upstreamHeaders', 'peek', 'ttft'] as const;

export type InfRaw = {
  ts: string | Date; org_id: string; upstream: string | null; model: string; status: string;
  error_class: string | null; http_status: number | null; attempts: number;
  input_tokens: number; cached_input_tokens: number; output_tokens: number;
  charge_micros: number; upstream_cost_micros: number;
  ttft_ms: number | null; total_ms: number | null;
  phases: Record<string, unknown> | null; trail: unknown;
};
type InfGroup = {
  bucket: string; org_id: string; upstream: string; model: string; status: string; error_class: string; http_status: number;
  requests: number; failed_over: number; input_tokens: number; cached_input_tokens: number; output_tokens: number;
  charge_micros: number; upstream_cost_micros: number; busy_ms: number; ttft_hist: number[]; total_hist: number[];
};
type InfUpstream = {
  bucket: string; upstream: string; peak_minute_busy_ms: number; phases_n: number; phases_hist: number[];
  failovers: Record<string, number>;
};

export const hourOf = (t: string | Date | number): string => {
  const ms = typeof t === 'number' ? t : new Date(t).getTime();
  return new Date(Math.floor(ms / HOUR_MS) * HOUR_MS).toISOString();
};

export function aggregateInference(raw: InfRaw[]): { groups: InfGroup[]; upstreams: InfUpstream[] } {
  const groups = new Map<string, InfGroup>();
  const ups = new Map<string, InfUpstream>();
  const minuteBusy = new Map<string, number>(); // `${bucket}|${upstream}|${minute}` → Σ total_ms
  const upOf = (bucket: string, upstream: string) => {
    const k = `${bucket}|${upstream}`;
    let u = ups.get(k);
    if (!u) {
      u = { bucket, upstream, peak_minute_busy_ms: 0, phases_n: 0, phases_hist: new Array(HIST.buckets * PHASE_KEYS.length).fill(0), failovers: {} };
      ups.set(k, u);
    }
    return u;
  };
  for (const r of raw) {
    const tsMs = new Date(r.ts).getTime();
    const bucket = hourOf(tsMs);
    const served = r.status === 'served';
    const key = [bucket, r.org_id, r.upstream ?? '', r.model, r.status, r.error_class ?? '', r.http_status ?? 0].join('\u0000');
    let g = groups.get(key);
    if (!g) {
      g = { bucket, org_id: r.org_id, upstream: r.upstream ?? '', model: r.model, status: r.status, error_class: r.error_class ?? '',
        http_status: Number(r.http_status ?? 0), requests: 0, failed_over: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0,
        charge_micros: 0, upstream_cost_micros: 0, busy_ms: 0, ttft_hist: emptyHist(), total_hist: emptyHist() };
      groups.set(key, g);
    }
    g.requests++;
    if (served && num(r.attempts) > 1) g.failed_over++;
    g.input_tokens += num(r.input_tokens); g.cached_input_tokens += num(r.cached_input_tokens); g.output_tokens += num(r.output_tokens);
    g.charge_micros += num(r.charge_micros); g.upstream_cost_micros += num(r.upstream_cost_micros);
    if (served) {
      const ti = histIndex(r.ttft_ms); if (ti >= 0) g.ttft_hist[ti]++;
      const oi = histIndex(r.total_ms); if (oi >= 0) g.total_hist[oi]++;
      if (r.upstream) {
        g.busy_ms += num(r.total_ms);
        const mk = `${bucket}|${r.upstream}|${Math.floor(tsMs / 60_000)}`;
        minuteBusy.set(mk, (minuteBusy.get(mk) ?? 0) + num(r.total_ms));
        const u = upOf(bucket, r.upstream);
        if (r.phases && typeof r.phases === 'object') {
          u.phases_n++;
          PHASE_KEYS.forEach((k, j) => {
            const v = Number((r.phases as any)[k]);
            const i = Number.isFinite(v) ? histIndex(v) : -1;
            if (i >= 0) u.phases_hist[j * HIST.buckets + i]++;
          });
        }
      }
    }
    // Every attempt that did not serve, on the upstream that took it.
    if (Array.isArray(r.trail)) {
      for (const a of r.trail as any[]) {
        if (!a || a.outcome === 'served' || !a.upstream) continue;
        const st = a.status == null || a.status === '' ? '' : String(Number(a.status));
        const fk = `${a.outcome}|${st}`;
        const u = upOf(bucket, String(a.upstream));
        u.failovers[fk] = (u.failovers[fk] ?? 0) + 1;
      }
    }
  }
  for (const [mk, busy] of minuteBusy) {
    const [bucket, upstream] = mk.split('|');
    const u = upOf(bucket, upstream);
    if (busy > u.peak_minute_busy_ms) u.peak_minute_busy_ms = busy;
  }
  return { groups: [...groups.values()], upstreams: [...ups.values()] };
}

// ── Rebuilds: one range of whole hours, DELETE + INSERT in one transaction ───

const ts = (ms: number) => new Date(ms).toISOString();
const inTx = async <T>(ex: Exec, fn: (tx: Exec) => Promise<T>): Promise<T> =>
  (ex.transaction ? ex.transaction((tx) => fn(tx)) : fn(ex));

/** Usage per hour for [fromMs, toMs), both on hour boundaries (toMs may be now). */
export async function rebuildUsage(ex: Exec, fromMs: number, toMs: number): Promise<number> {
  return inTx(ex, async (tx) => {
    await tx.execute(sql`DELETE FROM admin_usage_hourly WHERE bucket >= ${ts(fromMs)}::timestamptz AND bucket < ${ts(toMs)}::timestamptz`);
    const r = await tx.execute(sql`
      INSERT INTO admin_usage_hourly (bucket, org_id, event_type, size_class, quantity, micros, qty_price, gpu_seconds)
      SELECT date_trunc('hour', ts AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',
             COALESCE(org_id, ''), COALESCE(event_type, ''), COALESCE(size_class, ''),
             COALESCE(sum(quantity), 0)::float8, COALESCE(sum(${usageMicros()}), 0)::float8,
             COALESCE(sum(quantity * unit_price_micros), 0)::float8, COALESCE(sum(gpu_secs), 0)::float8
        FROM ${usageSeries(fromMs, toMs, 'hour')} usage_events
       GROUP BY 1, 2, 3, 4
      RETURNING 1`);
    return rows(r).length;
  });
}

const intArray = (a: number[]) => sql`${`{${a.join(',')}}`}::int[]`;

/** Inference per hour for [fromMs, toMs). Reads only the columns the rollup needs. */
export async function rebuildInference(ex: Exec, fromMs: number, toMs: number): Promise<number> {
  const raw = rows(await ex.execute(sql`
    SELECT ts, org_id, upstream, model, status, error_class, http_status, attempts,
           input_tokens, cached_input_tokens, output_tokens, charge_micros, upstream_cost_micros,
           ttft_ms, total_ms,
           CASE WHEN status = 'served' THEN phases END AS phases,
           -- A served request whose trail is that one serving attempt has nothing to
           -- count. Every other trail may: a single failed attempt, and the breaker's
           -- skipped_open entries, which ride along a served FIRST attempt without
           -- counting as attempts (prod 2026-11-09: 208 of 374 in a day were those).
           CASE WHEN status <> 'served'
                  OR (jsonb_typeof(trail) = 'array' AND jsonb_array_length(trail) > 1) THEN trail END AS trail
      FROM inference_requests
     WHERE ts >= ${ts(fromMs)}::timestamptz AND ts < ${ts(toMs)}::timestamptz`)) as InfRaw[];
  const { groups, upstreams } = aggregateInference(raw);
  return inTx(ex, async (tx) => {
    await tx.execute(sql`DELETE FROM admin_inference_hourly WHERE bucket >= ${ts(fromMs)}::timestamptz AND bucket < ${ts(toMs)}::timestamptz`);
    await tx.execute(sql`DELETE FROM admin_inference_upstream_hourly WHERE bucket >= ${ts(fromMs)}::timestamptz AND bucket < ${ts(toMs)}::timestamptz`);
    for (let i = 0; i < groups.length; i += 200) {
      const part = groups.slice(i, i + 200);
      await tx.execute(sql`
        INSERT INTO admin_inference_hourly (bucket, org_id, upstream, model, status, error_class, http_status, requests, failed_over,
          input_tokens, cached_input_tokens, output_tokens, charge_micros, upstream_cost_micros, busy_ms, ttft_hist, total_hist)
        VALUES ${sql.join(part.map((g) => sql`(${g.bucket}::timestamptz, ${g.org_id}, ${g.upstream}, ${g.model}, ${g.status}, ${g.error_class},
          ${g.http_status}, ${g.requests}, ${g.failed_over}, ${g.input_tokens}, ${g.cached_input_tokens}, ${g.output_tokens},
          ${g.charge_micros}, ${g.upstream_cost_micros}, ${g.busy_ms}, ${intArray(g.ttft_hist)}, ${intArray(g.total_hist)})`), sql`, `)}`);
    }
    for (let i = 0; i < upstreams.length; i += 100) {
      const part = upstreams.slice(i, i + 100);
      await tx.execute(sql`
        INSERT INTO admin_inference_upstream_hourly (bucket, upstream, peak_minute_busy_ms, phases_n, phases_hist, failovers)
        VALUES ${sql.join(part.map((u) => sql`(${u.bucket}::timestamptz, ${u.upstream}, ${u.peak_minute_busy_ms}, ${u.phases_n},
          ${intArray(u.phases_hist)}, ${JSON.stringify(u.failovers)}::jsonb)`), sql`, `)}`);
    }
    return groups.length;
  });
}

/** The op latency of one UTC day (YYYY-MM-DD), exact. Same rules as the live read it replaces. */
export async function rebuildOpDay(ex: Exec, day: string, generalPool: string, timeoutMs?: number): Promise<number> {
  return inTx(ex, async (tx) => {
    // A frozen day's one rebuild may outlast the role's 30 s (see OP_FROZEN_TIMEOUT_MS); the raise is this
    // transaction's only.
    if (timeoutMs) await tx.execute(sql`SET LOCAL statement_timeout = ${sql.raw(String(Math.floor(timeoutMs)))}`);
    await tx.execute(sql`DELETE FROM admin_op_latency_daily WHERE day = ${day}`);
    // The dedicated set is built from the day's own sandboxes, not the whole
    // table. `SELECT id FROM sandboxes WHERE pool <> general` was 112,974 rows
    // on prod 2026-11-09 (39% of the table, the CI runners' fast pool), a sequential
    // scan reading 51k pages (~400 MB) from disk, 4.0 s, on every rebuild of
    // today (every 15 min). Restricted to the day's ~9k distinct sandboxes it
    // is primary-key lookups; still hashed once, not joined per command (the
    // per-row join is what made the 30-day live read 7x slower). Same output:
    // identical md5 for 2026-11-08 on prod, 16.8k pages read instead of ~68k.
    const r = await tx.execute(sql`
      WITH day_cmds AS MATERIALIZED (
        SELECT hc.op, hc.status, hc.sandbox_id, hc.host_id,
               extract(epoch FROM hc.finished_at - hc.created_at) * 1000 AS total_ms,
               extract(epoch FROM hc.picked_at   - hc.created_at) * 1000 AS queue_ms,
               extract(epoch FROM hc.finished_at - hc.picked_at)  * 1000 AS run_ms
          FROM host_commands hc
         WHERE hc.created_at >= (${day}::date)::timestamp AT TIME ZONE 'UTC'
           AND hc.created_at <  (${day}::date + 1)::timestamp AT TIME ZONE 'UTC'
           AND hc.status IN ('done', 'failed')
           AND hc.finished_at IS NOT NULL
      ),
      ded_sbx AS MATERIALIZED (
        SELECT id FROM sandboxes
         WHERE pool <> ${generalPool} AND id IN (SELECT sandbox_id FROM day_cmds)
      ),
      ded_host AS MATERIALIZED (SELECT id FROM hosts WHERE pool <> ${generalPool}),
      c AS (
        SELECT d.op, d.status, d.total_ms, d.queue_ms, d.run_ms,
               (ds.id IS NOT NULL OR dh.id IS NOT NULL) AS dedicated
          FROM day_cmds d
          LEFT JOIN ded_sbx ds ON ds.id = d.sandbox_id
          LEFT JOIN ded_host dh ON dh.id = d.host_id
      )
      INSERT INTO admin_op_latency_daily (day, op, n, failed, excluded, avg_ms, p99_ms, queue_avg_ms, queue_p99_ms, run_avg_ms, run_p99_ms)
      SELECT ${day}, op,
             count(*) FILTER (WHERE status = 'done'   AND NOT dedicated),
             count(*) FILTER (WHERE status = 'failed' AND NOT dedicated),
             count(*) FILTER (WHERE dedicated),
             avg(total_ms) FILTER (WHERE status = 'done' AND NOT dedicated),
             percentile_cont(0.99) WITHIN GROUP (ORDER BY total_ms) FILTER (WHERE status = 'done' AND NOT dedicated),
             avg(queue_ms) FILTER (WHERE status = 'done' AND NOT dedicated),
             percentile_cont(0.99) WITHIN GROUP (ORDER BY queue_ms) FILTER (WHERE status = 'done' AND NOT dedicated),
             avg(run_ms) FILTER (WHERE status = 'done' AND NOT dedicated),
             percentile_cont(0.99) WITHIN GROUP (ORDER BY run_ms) FILTER (WHERE status = 'done' AND NOT dedicated)
        FROM c GROUP BY op
      RETURNING 1`);
    return rows(r).length;
  });
}

// ── The tick ─────────────────────────────────────────────────────────────────

export type RollupState = {
  usage?: { from: string; to: string };
  inference?: { from: string; to: string };
  /** Backward chunk per kind (ms): halved after a chunk fails, doubled back after one succeeds. */
  back_ms?: { usage?: number; inference?: number };
  /** Where a kind's backfill stopped for good (ISO, an hour boundary): the hour before it failed on its own.
   *  The backfill never goes below it, so <kind>.from is always the oldest covered instant. */
  back_stop?: { usage?: string; inference?: string };
  /** Version of the inference rows; a bump rebuilds the covered history (INFERENCE_V). */
  inference_v?: number;
  /** Closed days already stored exactly (YYYY-MM-DD), newest first, capped. */
  op_days?: string[];
  /** When today's op latency row was last rebuilt. */
  op_today_at?: string;
  /** When an op day's rebuild last failed (YYYY-MM-DD → ISO); the day waits (OP_FAIL_WAIT_MS, today
   *  OP_TODAY_EVERY_MS), a success clears it. */
  op_failed?: Record<string, string>;
  /** Failures in a row per op day in op_failed: its wait doubles with each (opFailWait). */
  op_fail_n?: Record<string, number>;
  /** When a kind's forward rebuild last reached FORWARD_REDO_MS back (ISO). */
  redo_at?: { usage?: string; inference?: string };
  ticked_at?: string;
};

const FORWARD_REDO_MS = 2 * HOUR_MS;   // late settlements and in-flight requests
// How often the forward rebuild reaches FORWARD_REDO_MS back; the ticks between rebuild the current
// hour only. Every tick used to redo the 2 closed hours too: prod 2026-11-16 12:00-18:10, the usage
// step took 10-17 s per tick (every logged tick from 17:23 on), its INSERT … SELECT was the top
// statement a backend was caught waiting on IO in (32 of 70 [db.silent] lines), and user requests
// that ran while it did were slower than those in the 2 minutes around it: GET /v1/sandboxes/:id
// p50 39 vs 31 ms, p90 93 vs 61 (n=1,166 vs 17,715), create p50 271 vs 164 ms (n=24 vs 460).
// Each closed hour still gets its passes for 2 hours after it closes, 30 minutes apart.
const FORWARD_REDO_EVERY_MS = 30 * 60_000;
const FORWARD_MAX_MS = DAY_MS;         // one tick's catch-up, at most
const BACK_CHUNK_MS = { usage: 6 * HOUR_MS, inference: 6 * HOUR_MS } as const;
/** Background time per kind and tick; the backward fill stops when it is spent. */
const BUDGET_MS = { inference: 20_000, usage: 30_000, ops: 30_000 } as const;
/** Today's op latency row is rebuilt at most this often (15 min until 2026-11-12, then 60 min).
 *  A today-rebuild that fails waits at least this long too: the day only grows, so a scan that hit the
 *  statement timeout hits it again 30 minutes later. Prod 2026-11-16: today's scan took 18 s at
 *  16:19, then was cancelled at 30 s at 17:23 and 17:53, and the sandbox list requests that ran
 *  during those scans had p50 531 ms against 152 ms in the 2 minutes around them (n=69 vs 746). */
const OP_TODAY_EVERY_MS = 3 * HOUR_MS;
/** An op day whose rebuild failed is not tried again for this long (six ticks), doubling with each failure in a
 *  row up to a day: prod 2026-11-16, 2026-11-15's rebuild timed out at 00:38 and 01:47 and, never `done`, would
 *  have scanned a day of host_commands for ~30 s every 30 minutes until it left RETAIN_DAYS. */
const OP_FAIL_WAIT_MS = 30 * 60_000;
export const opFailWait = (n: number) => Math.min(DAY_MS, OP_FAIL_WAIT_MS * 2 ** Math.max(0, n - 1));
/** A frozen op day (yesterday after 02:00 UTC, or older) is rebuilt once and then kept, so its one scan may take
 *  up to this long. 2026-11-15 (~87k commands) did not fit the role's 30 s on two tries while 11-14 (~76k) had:
 *  the scan waits on cold pages (DataFileRead), so a day's size alone does not tell whether it fits. Today's
 *  rebuild keeps the 30 s. */
const OP_FROZEN_TIMEOUT_MS = 90_000;
const floorHour = (ms: number) => Math.floor(ms / HOUR_MS) * HOUR_MS;
export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Advance one range kind: forward to now, then backward toward RETAIN_DAYS while time allows. */
async function advance(kind: 'usage' | 'inference', st: RollupState, ex: Exec, now: number,
                       rebuild: (ex: Exec, from: number, to: number) => Promise<number>): Promise<void> {
  const deadline = Date.now() + BUDGET_MS[kind];
  const cur = floorHour(now);
  const cov = st[kind];
  let from = cov ? new Date(cov.from).getTime() : cur - FORWARD_REDO_MS;
  let to = cov ? new Date(cov.to).getTime() : cur - FORWARD_REDO_MS;
  // The hour holding `to` is always rebuilt (the current one, or the one that closed since the
  // last tick, which gets its first full pass). The 2 hours before it only on a redo tick.
  const redoAt = st.redo_at?.[kind] ? Date.parse(st.redo_at[kind]!) : -Infinity;
  const redo = !cov || now - redoAt >= FORWARD_REDO_EVERY_MS;
  const fwdFrom = Math.max(floorHour(Math.min(to, now)) - (redo ? FORWARD_REDO_MS : 0), now - RETAIN_DAYS * DAY_MS - HOUR_MS, from);
  const fwdFromH = floorHour(fwdFrom);
  const fwdTo = Math.min(fwdFromH + FORWARD_MAX_MS, now);
  await rebuild(ex, fwdFromH, fwdTo);
  to = fwdTo; from = Math.min(from, fwdFromH);
  st[kind] = { from: ts(from), to: ts(to) };
  if (redo) st.redo_at = { ...st.redo_at, [kind]: ts(now) };
  // A backward chunk that fails is not tried again as it was. Prod 2026-11-09 04:06-13:00: the usage chunk
  // 10-28 12:00..18:00 hit the statement timeout on every tick, 109 times, so the backfill never moved and
  // each tick spent its ~30 s of reads on a chunk that could not finish. A failed chunk halves for the next
  // tick (6 -> 3 -> 1 h); a single hour that still fails is where the backfill stops for good. One failure
  // per tick at most; a success doubles the chunk back toward its size.
  const stop = st.back_stop?.[kind] ? Date.parse(st.back_stop[kind]!) : -Infinity;
  const floor = Math.max(floorHour(now - RETAIN_DAYS * DAY_MS), stop);
  let chunk = Math.min(BACK_CHUNK_MS[kind], Math.max(HOUR_MS, st.back_ms?.[kind] ?? BACK_CHUNK_MS[kind]));
  while (from > floor && Date.now() < deadline) {
    const f = Math.max(floor, from - chunk);
    try {
      await rebuild(ex, f, from);
    } catch (e: any) {
      const why = String(e?.message ?? e).slice(0, 120);
      if (chunk > HOUR_MS) {
        chunk = Math.max(HOUR_MS, floorHour(chunk / 2));
        console.error(`[admin-rollups] ${kind} backfill ${ts(f)}..${ts(from)} failed (${why}); the next tick tries ${chunk / HOUR_MS} h`);
      } else {
        st.back_stop = { ...st.back_stop, [kind]: ts(from) };
        console.error(`[admin-rollups] ${kind} backfill stops at ${ts(from)}: the hour before it fails on its own (${why})`);
      }
      break;
    }
    from = f;
    st[kind] = { from: ts(from), to: ts(to) };
    chunk = Math.min(BACK_CHUNK_MS[kind], chunk * 2);
  }
  st.back_ms = { ...st.back_ms, [kind]: chunk };
}

/**
 * One rollup tick: inference, usage, op days, prune, save state. Never throws.
 * `ex` defaults to the control pool (background work stays off the request pool).
 */
export async function adminRollupTick(ex?: Exec, now = Date.now(), opts: { generalPool?: string } = {}): Promise<RollupState | null> {
  const started = Date.now();
  let run: Exec;
  try { run = ex ?? (await import('./db/client')).dbControl; } catch { return null; }
  let st: RollupState = {};
  try {
    const [row] = rows(await run.execute(sql`SELECT value FROM region_state WHERE key = ${STATE_KEY}`));
    st = (row?.value ?? {}) as RollupState;
  } catch (e: any) {
    console.error(`[admin-rollups] state read failed: ${e?.message ?? e}`);
    return null;
  }
  const save = () => run.execute(sql`
    INSERT INTO region_state (key, value, updated_by, updated_at)
    VALUES (${STATE_KEY}, ${JSON.stringify({ ...st, ticked_at: new Date().toISOString() })}::jsonb, 'admin-rollups', now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`)
    .catch((e: any) => console.error(`[admin-rollups] state save failed: ${e?.message ?? e}`));
  // Each step's own time, for the slow-tick line (its save is not part of it).
  const took: string[] = [];
  let stepsMs = 0;
  const step = async (name: string, fn: () => Promise<void>) => {
    const t0 = Date.now();
    try { await fn(); } catch (e: any) { console.error(`[admin-rollups] ${name} failed: ${e?.message ?? e}`); }
    const t = Date.now() - t0;
    stepsMs += t;
    took.push(`${name} ${t}`);
    await save();
  };
  // A hand-written stop (prod 2026-11-09 12:57: usage.from set to the 30-day floor to end the stuck backfill,
  // the true start kept as usage_floor) becomes back_stop, and <kind>.from is the oldest covered instant again:
  // readers need nothing else.
  const legacy = (st as RollupState & { usage_floor?: string }).usage_floor;
  if (legacy) {
    st.back_stop = { ...st.back_stop, usage: legacy };
    if (st.usage && Date.parse(st.usage.from) < Date.parse(legacy)) st.usage = { ...st.usage, from: legacy };
    delete (st as RollupState & { usage_floor?: string }).usage_floor;
  }
  if ((st.inference_v ?? 1) !== INFERENCE_V) {
    // Rebuild from scratch: the covered range is dropped, the backfill walks it again.
    delete st.inference;
    if (st.back_ms) delete st.back_ms.inference;
    if (st.back_stop) delete st.back_stop.inference;
    st.inference_v = INFERENCE_V;
  }
  await step('inference', () => advance('inference', st, run, now, rebuildInference));
  await step('usage', () => advance('usage', st, run, now, rebuildUsage));
  await step('op days', async () => {
    const deadline = Date.now() + BUDGET_MS.ops;
    const pool = opts.generalPool ?? (await import('./hostPools')).GENERAL_POOL;
    // Today every 3 hours (OP_TODAY_EVERY_MS): one day of host_commands is ~5 s
    // of reads on prod (2026-11-09), 18 s by 16:00 and over the 30 s timeout by
    // 17:00 on 2026-11-16. Yesterday once, at or after 02:00 UTC (commands created
    // before midnight finish after it); until then it shows its last today-rebuild.
    // It was rebuilt on every tick from midnight to 02:00, a full-day scan every 5
    // minutes. Every older day once.
    //
    // A day that fails waits 30 minutes, doubling with each failure in a row up to a
    // day (opFailWait); today waits at least OP_TODAY_EVERY_MS. Prod 2026-11-12, CP journal over ~6 h:
    // 41 ticks over 10 s (p50 19.8 s, max 53.9 s), and 11 op-day rebuilds
    // cancelled by the role's 30 s statement timeout, their day_cmds scan of
    // host_commands waiting 5 s at a time on IO/DataFileRead while the database
    // had short stalls. A failed today kept its old op_today_at and a failed older
    // day never reached `done`, so the very next tick ran the same ~30 s scan
    // again, every 5 minutes. Now the failure is kept in op_failed, the day is
    // skipped until OP_FAIL_WAIT_MS has passed, and one failure ends the step for
    // this tick, as in advance(). Today was rebuilt every 15 minutes until then;
    // the daily op-latency chart does not need that.
    const done = new Set(st.op_days ?? []);
    const oldest = utcDay(now - RETAIN_DAYS * DAY_MS);
    const failed: Record<string, string> = {};
    const failN: Record<string, number> = {};
    for (const [day, at] of Object.entries(st.op_failed ?? {})) {
      if (day < oldest) continue; // older: never tried again
      failed[day] = at;
      failN[day] = st.op_fail_n?.[day] ?? 1;
    }
    let failedNow = false;
    /** Rebuild one day unless it failed within its wait (opFailWait, and at least `minWait`) or a day already
     *  failed this tick; true when rebuilt. */
    const waitOf = (day: string, minWait: number) => Math.max(minWait, opFailWait(failN[day] ?? 1));
    const tryDay = async (day: string, timeoutMs?: number, minWait = 0): Promise<boolean> => {
      if (failedNow || (failed[day] && now - Date.parse(failed[day]) < waitOf(day, minWait))) return false;
      try {
        await rebuildOpDay(run, day, pool, timeoutMs);
      } catch (e: any) {
        failedNow = true;
        failed[day] = new Date(now).toISOString();
        failN[day] = (failN[day] ?? 0) + 1;
        console.error(`[admin-rollups] op day ${day} failed (${String(e?.message ?? e).slice(0, 120)}); not tried again for ${waitOf(day, minWait) / 60_000} min`);
        return false;
      }
      delete failed[day];
      delete failN[day];
      return true;
    };
    if (!st.op_today_at || now - Date.parse(st.op_today_at) >= OP_TODAY_EVERY_MS || utcDay(Date.parse(st.op_today_at)) !== utcDay(now)) {
      if (await tryDay(utcDay(now), undefined, OP_TODAY_EVERY_MS)) st.op_today_at = new Date(now).toISOString();
    }
    const yesterday = utcDay(now - DAY_MS);
    if (!done.has(yesterday) && now % DAY_MS >= 2 * HOUR_MS && (await tryDay(yesterday, OP_FROZEN_TIMEOUT_MS))) done.add(yesterday);
    for (let d = 2; d <= RETAIN_DAYS && !failedNow && Date.now() < deadline; d++) {
      const day = utcDay(now - d * DAY_MS);
      if (!done.has(day) && (await tryDay(day, OP_FROZEN_TIMEOUT_MS))) done.add(day);
    }
    st.op_days = [...done].sort().reverse().slice(0, KEEP_DAYS);
    if (Object.keys(failed).length) { st.op_failed = failed; st.op_fail_n = failN; }
    else { delete st.op_failed; delete st.op_fail_n; }
  });
  await step('prune', async () => {
    const cut = ts(now - KEEP_DAYS * DAY_MS);
    await run.execute(sql`DELETE FROM admin_usage_hourly WHERE bucket < ${cut}::timestamptz`);
    await run.execute(sql`DELETE FROM admin_inference_hourly WHERE bucket < ${cut}::timestamptz`);
    await run.execute(sql`DELETE FROM admin_inference_upstream_hourly WHERE bucket < ${cut}::timestamptz`);
    await run.execute(sql`DELETE FROM admin_op_latency_daily WHERE day < ${utcDay(now - KEEP_DAYS * DAY_MS)}`);
  });
  // The slow line says which step spent the time. Prod 2026-11-12 logged 41 of them (p50 19.8 s, max 53.9 s)
  // and none could tell op days from usage or the backfill. `state` is the rest: the state read and the saves.
  const ms = Date.now() - started;
  if (ms > 10_000) {
    console.log(`[admin-rollups] tick ${ms} ms (${took.join(', ')}, state ${ms - stepsMs} ms): usage ${st.usage?.from}..${st.usage?.to}, inference ${st.inference?.from}..${st.inference?.to}`);
  }
  return st;
}

/** Run the rollups on this region's leader every 5 minutes (first tick after 45 s). */
export function startAdminRollups(isLeader: () => boolean): void {
  let running = false;
  const tick = () => {
    if (!isLeader() || running) return;
    running = true;
    void adminRollupTick().finally(() => { running = false; });
  };
  setTimeout(tick, 45_000).unref?.();
  setInterval(tick, 5 * 60_000).unref?.();
}

/**
 * What the readers need to know about coverage: the oldest and newest covered
 * instants of a kind, or null before the first tick. A page whose window starts
 * before `from` must say so: the missing hours are absent rows, and a sum over
 * them reads as $0, not as "unknown".
 *
 * `<kind>_floor` (usage_floor, written by hand on prod 2026-11-09 12:57 to stop
 * a backfill that timed out every tick) is honoured until the tick folds it
 * into `<kind>.from` (#3171); after that `from` alone is the answer.
 */
export async function rollupCoverage(ex: Exec, kind: 'usage' | 'inference'): Promise<{ from: number; to: number } | null> {
  const [row] = rows(await ex.execute(sql`SELECT value FROM region_state WHERE key = ${STATE_KEY}`));
  const st = row?.value as (RollupState & Record<string, unknown>) | undefined;
  const c = st?.[kind];
  if (!c) return null;
  const floor = typeof st?.[`${kind}_floor`] === 'string' ? Date.parse(st[`${kind}_floor`] as string) : NaN;
  const from = new Date(c.from).getTime();
  return { from: Number.isFinite(floor) ? Math.max(from, floor) : from, to: new Date(c.to).getTime() };
}
