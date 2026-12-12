// GET /internal/admin/inference.json — the operator's view of named-model
// inference, from inference_requests (one row per request, inferenceRequests.ts)
// plus this node's live in-flight counts. Admin-only (makeAdminGate on
// /internal/admin/*). Upstream identity appears here and nowhere a caller sees.
import { hostname } from 'node:os';
import { Hono } from 'hono';
import { breakerSnapshot } from '../inferenceBreaker';
import { sql } from 'drizzle-orm';
import type { AuthCtx } from '../auth';
import { adminReadDb } from '../adminReadDb';
import { cachedAnalytics } from '../analyticsCache';
import { capacitySnapshot, selfUpstreams } from '../inferenceModels';
import { HIST, HOUR_MS, PHASE_KEYS, emptyHist, histQuantile, rollupCoverage } from '../adminRollups';

// Internal orgs (bauth_organization.metadata.internal) and the warm pool: the
// same split the admin P&L (profitability.json) makes — their usage is load,
// not revenue.
const internalOrg = (col: ReturnType<typeof sql.raw>) => sql`(${col} = 'org_pool_warm_internal' OR ${col} IN (
  SELECT id FROM bauth_organization WHERE COALESCE((metadata->>'internal')::boolean, false)))`;

/**
 * Inference's line in the P&L since `fromMs`: revenue from the metered usage
 * every billing reader sums (external orgs), upstream cost from
 * inference_requests (what each serving upstream cost us, external orgs), and
 * the internal orgs' upstream cost beside it. The admin P&L and the /admin
 * Inference panel both read this one function, so their margins agree.
 *
 * Both sides come from the hourly rollups (adminRollups.ts), whole hours from
 * the hour that holds `fromMs`: 24 hours read 24 rows a group, not 250k raw rows.
 */
export async function inferencePnl(fromMs: number) {
  const F = sql`bucket >= ${new Date(floorHour(fromMs)).toISOString()}::timestamptz`;
  const [rev] = (await adminReadDb().execute(sql`
    SELECT COALESCE(SUM(micros), 0)::float8 AS micros FROM admin_usage_hourly
     WHERE ${F} AND event_type = 'inference.tokens' AND NOT ${internalOrg(sql.raw('org_id'))}`)) as unknown as Array<{ micros: number }>;
  const [cost] = (await adminReadDb().execute(sql`
    SELECT COALESCE(SUM(upstream_cost_micros) FILTER (WHERE NOT ${internalOrg(sql.raw('org_id'))}), 0)::float8 AS external,
           COALESCE(SUM(upstream_cost_micros) FILTER (WHERE ${internalOrg(sql.raw('org_id'))}), 0)::float8 AS internal
      FROM admin_inference_hourly WHERE ${F}`)) as unknown as Array<{ external: number; internal: number }>;
  const revenue = num(rev?.micros) / 1e6, upstreamCost = num(cost?.external) / 1e6;
  return {
    revenue_usd: revenue, upstream_cost_usd: upstreamCost, margin_usd: revenue - upstreamCost,
    margin_pct: revenue > 0 ? ((revenue - upstreamCost) / revenue) * 100 : 0,
    internal_upstream_cost_usd: num(cost?.internal) / 1e6,
  };
}

const num = (v: unknown) => Number(v ?? 0) || 0;
const floorHour = (ms: number) => Math.floor(ms / HOUR_MS) * HOUR_MS;
const sliceHist = (pairs: Array<{ i: number; n: number }>, offset = 0, len = HIST.buckets): number[] => {
  const h = emptyHist();
  for (const p of pairs) { const j = num(p.i) - 1 - offset; if (j >= 0 && j < len) h[j] += num(p.n); }
  return h;
};
const q50 = (h: number[]) => histQuantile(h, 0.5);

/**
 * The Inference panel for the last `hours` hours (the current hour included),
 * from the hourly rollups. Sums and counts are exact; percentiles come from the
 * rollup histograms (within about ±10%). Live breaker and in-flight state are
 * this node's own.
 */
export async function inferenceMetrics(hours: number) {
  const now = Date.now();
  const fromMs = floorHour(now) - (hours - 1) * HOUR_MS;
  const windowMs = Math.max(1, now - fromMs);
  const bucket: 'hour' | 'day' = hours <= 48 ? 'hour' : 'day';
  const read = adminReadDb();
  const q = async <T = any>(query: ReturnType<typeof sql>) => (await read.execute(query)) as unknown as T[];
  const F = sql`bucket >= ${new Date(fromMs).toISOString()}::timestamptz`;

  const [groups, hists, upRows, phaseRows, failRows, seriesRows, coverage] = await Promise.all([
    q(sql`
      SELECT org_id, upstream, model, status, error_class, http_status,
             sum(requests)::int AS requests, sum(failed_over)::int AS failed_over,
             sum(input_tokens)::float8 AS input_tokens, sum(cached_input_tokens)::float8 AS cached_input_tokens,
             sum(output_tokens)::float8 AS output_tokens, sum(charge_micros)::float8 AS charge_micros,
             sum(upstream_cost_micros)::float8 AS upstream_cost_micros, sum(busy_ms)::float8 AS busy_ms
        FROM admin_inference_hourly WHERE ${F}
       GROUP BY 1, 2, 3, 4, 5, 6`),
    // Histograms merged in the database: only the non-empty buckets travel.
    q(sql`
      SELECT 'ttft' AS kind, upstream, model, u.i::int AS i, sum(u.v)::int AS n
        FROM admin_inference_hourly, unnest(ttft_hist) WITH ORDINALITY AS u(v, i)
       WHERE ${F} AND status = 'served' AND u.v > 0 GROUP BY 2, 3, 4
      UNION ALL
      SELECT 'total', upstream, model, u.i::int, sum(u.v)::int
        FROM admin_inference_hourly, unnest(total_hist) WITH ORDINALITY AS u(v, i)
       WHERE ${F} AND status = 'served' AND u.v > 0 GROUP BY 2, 3, 4`),
    q(sql`SELECT upstream, max(peak_minute_busy_ms)::float8 AS peak, sum(phases_n)::int AS phases_n
            FROM admin_inference_upstream_hourly WHERE ${F} GROUP BY 1`),
    q(sql`SELECT upstream, u.i::int AS i, sum(u.v)::int AS n
            FROM admin_inference_upstream_hourly, unnest(phases_hist) WITH ORDINALITY AS u(v, i)
           WHERE ${F} AND u.v > 0 GROUP BY 1, 2`),
    q(sql`SELECT upstream, f.key AS k, sum(f.value::int)::int AS n
            FROM admin_inference_upstream_hourly, jsonb_each_text(failovers) AS f
           WHERE ${F} GROUP BY 1, 2`),
    q(sql`SELECT date_trunc(${bucket}, bucket AT TIME ZONE 'UTC') AS b, upstream,
                 sum(requests)::int AS requests, sum(requests) FILTER (WHERE status <> 'served')::int AS not_served,
                 sum(charge_micros)::float8 AS charge_micros, sum(upstream_cost_micros)::float8 AS upstream_cost_micros
            FROM admin_inference_hourly WHERE ${F} GROUP BY 1, 2`),
    rollupCoverage(read, 'inference').catch(() => null),
  ]);

  const histOf = (kind: string, pred: (r: any) => boolean) => sliceHist(hists.filter((r: any) => r.kind === kind && pred(r)));
  const served = groups.filter((g: any) => g.status === 'served');
  const sum = (xs: any[], k: string) => xs.reduce((a, r) => a + num(r[k]), 0);

  const requests = sum(groups, 'requests');
  const servedN = sum(served, 'requests');
  const failed = sum(groups.filter((g: any) => g.status === 'failed' || g.status === 'unavailable'), 'requests');
  const failedOver = sum(served, 'failed_over');
  const allTtft = histOf('ttft', () => true);
  const t = {
    requests, served: servedN, failed,
    request_errors: sum(groups.filter((g: any) => g.status === 'request_error'), 'requests'),
    aborted: sum(groups.filter((g: any) => g.status === 'aborted'), 'requests'),
    failed_over: failedOver,
    input_tokens: sum(groups, 'input_tokens'), cached_input_tokens: sum(groups, 'cached_input_tokens'), output_tokens: sum(groups, 'output_tokens'),
    charge_micros: sum(groups, 'charge_micros'), upstream_cost_micros: sum(groups, 'upstream_cost_micros'),
  };

  const byKey = <K extends string>(xs: any[], key: (r: any) => K) => {
    const m = new Map<K, any[]>();
    for (const r of xs) { const k = key(r); (m.get(k) ?? m.set(k, []).get(k)!).push(r); }
    return m;
  };
  const peakOf = new Map<string, number>(upRows.map((r: any) => [r.upstream, num(r.peak)]));
  const upstreams = [...byKey(served.filter((g: any) => g.upstream), (g) => g.upstream as string)].map(([upstream, rs]) => {
    const tt = histOf('ttft', (r) => r.upstream === upstream), tot = histOf('total', (r) => r.upstream === upstream);
    return {
      upstream, requests: sum(rs, 'requests'),
      tokens: sum(rs, 'input_tokens') + sum(rs, 'cached_input_tokens') + sum(rs, 'output_tokens'),
      charge_micros: sum(rs, 'charge_micros'), upstream_cost_micros: sum(rs, 'upstream_cost_micros'),
      ttft_p50: q50(tt), ttft_p95: histQuantile(tt, 0.95), total_p50: q50(tot), total_p95: histQuantile(tot, 0.95),
      avg_concurrency: sum(rs, 'busy_ms') / windowMs,
      peak_minute_concurrency: (peakOf.get(upstream) ?? 0) / 60_000,
    };
  }).sort((a, b) => b.requests - a.requests);

  const models = [...byKey(groups, (g) => g.model as string)].map(([model, rs]) => {
    const sv = rs.filter((r) => r.status === 'served');
    const tt = histOf('ttft', (r) => r.model === model), tot = histOf('total', (r) => r.model === model);
    return {
      model, requests: sum(rs, 'requests'), not_served: sum(rs.filter((r) => r.status !== 'served'), 'requests'),
      failed_over: sum(sv, 'failed_over'),
      input_tokens: sum(rs, 'input_tokens'), cached_input_tokens: sum(rs, 'cached_input_tokens'), output_tokens: sum(rs, 'output_tokens'),
      charge_micros: sum(rs, 'charge_micros'), upstream_cost_micros: sum(rs, 'upstream_cost_micros'),
      ttft_p50: q50(tt), ttft_p95: histQuantile(tt, 0.95), total_p50: q50(tot), total_p95: histQuantile(tot, 0.95),
    };
  }).sort((a, b) => b.requests - a.requests);

  const failovers = failRows.map((r: any) => {
    const [outcome, st] = String(r.k).split('|');
    return { upstream: r.upstream, outcome, status: st === '' || st == null ? null : Number(st), n: num(r.n) };
  }).sort((a, b) => b.n - a.n).slice(0, 50);

  const phases = upRows.filter((r: any) => num(r.phases_n) > 0).map((r: any) => {
    const pairs = phaseRows.filter((p: any) => p.upstream === r.upstream);
    return {
      upstream: r.upstream, n: num(r.phases_n),
      ...Object.fromEntries(PHASE_KEYS.flatMap((k, j) => {
        const h = sliceHist(pairs, j * HIST.buckets);
        return [[`${k}_p50`, q50(h)], [`${k}_p90`, histQuantile(h, 0.9)]];
      })),
    };
  }).sort((a, b) => b.n - a.n);

  const errors = [...byKey(groups.filter((g: any) => g.status !== 'served'), (g) => `${g.error_class}\u0000${g.http_status}`)]
    .map(([, rs]) => ({ error_class: rs[0].error_class || null, http_status: num(rs[0].http_status) || null, n: sum(rs, 'requests') }))
    .sort((a, b) => b.n - a.n).slice(0, 20);

  const orgAgg = [...byKey(groups, (g) => g.org_id as string)].map(([org_id, rs]) => ({
    org_id, requests: sum(rs, 'requests'),
    tokens: sum(rs, 'input_tokens') + sum(rs, 'cached_input_tokens') + sum(rs, 'output_tokens'),
    charge_micros: sum(rs, 'charge_micros'), upstream_cost_micros: sum(rs, 'upstream_cost_micros'),
  })).sort((a, b) => b.charge_micros - a.charge_micros).slice(0, 10);
  const names = orgAgg.length ? new Map((await q(sql`
    SELECT id, name FROM bauth_organization WHERE id = ANY(ARRAY[${sql.join(orgAgg.map((o) => sql`${o.org_id}`), sql`, `)}]::text[])`))
    .map((r: any) => [r.id, r.name])) : new Map();
  const orgs = orgAgg.map((o) => ({ ...o, name: names.get(o.org_id) ?? null }));

  const step = bucket === 'hour' ? HOUR_MS : 86_400_000;
  const first = new Date(fromMs);
  bucket === 'hour' ? first.setUTCMinutes(0, 0, 0) : first.setUTCHours(0, 0, 0, 0);
  const byBucket = new Map<string, any>();
  for (let tt = first.getTime(); tt <= now; tt += step) {
    const k = new Date(tt).toISOString();
    byBucket.set(k, { start: k, requests: 0, not_served: 0, charge_usd: 0, upstream_cost_usd: 0, by_upstream: {} as Record<string, number> });
  }
  for (const r of seriesRows) {
    const k = new Date(typeof r.b === 'string' ? r.b + 'Z' : r.b).toISOString();
    const p = byBucket.get(k);
    if (!p) continue;
    p.requests += num(r.requests); p.not_served += num(r.not_served);
    p.charge_usd += num(r.charge_micros) / 1e6; p.upstream_cost_usd += num(r.upstream_cost_micros) / 1e6;
    if (r.upstream) p.by_upstream[r.upstream] = (p.by_upstream[r.upstream] ?? 0) + num(r.requests);
  }

  const charge = t.charge_micros / 1e6, cost = t.upstream_cost_micros / 1e6;
  const ttftP50 = q50(allTtft), ttftP95 = histQuantile(allTtft, 0.95);
  const configured = selfUpstreams().map((b) => ({ upstream: `self:${b.name}`, capacity: Math.floor(Number(b.capacity)), models: Object.keys(b.models) }));
  const usd = (o: any) => ({ ...o, charge_usd: num(o.charge_micros) / 1e6, upstream_cost_usd: num(o.upstream_cost_micros) / 1e6 });
  return {
    hours, bucket, generated_at: new Date().toISOString(),
    // The rollups are rebuilt every 5 minutes; `as_of` is the newest covered instant,
    // `covered_from` the oldest (after a fresh deploy it walks back to 30 days).
    as_of: coverage ? new Date(coverage.to).toISOString() : null,
    covered_from: coverage ? new Date(coverage.from).toISOString() : null,
    totals: {
      requests: t.requests, served: t.served, failed: t.failed, request_errors: t.request_errors,
      aborted: t.aborted, failed_over: t.failed_over,
      error_rate: t.requests ? t.failed / t.requests : 0,
      failover_rate: t.served ? t.failed_over / t.served : 0,
      input_tokens: t.input_tokens, cached_input_tokens: t.cached_input_tokens, output_tokens: t.output_tokens,
      charge_usd: charge, upstream_cost_usd: cost, margin_usd: charge - cost, margin_pct: charge > 0 ? ((charge - cost) / charge) * 100 : 0,
      ttft_p50_ms: ttftP50, ttft_p95_ms: ttftP95,
    },
    upstreams: upstreams.map((u) => ({ ...usd(u), share: t.served ? u.requests / t.served : 0 })),
    models: models.map(usd),
    failovers,
    // ms from arrival, p50/p90 per upstream (served requests that recorded phases).
    phases,
    errors,
    orgs: orgs.map(usd),
    series: [...byBucket.values()],
    // This node only: in-flight now and peak since process start, per upstream.
    // The route replaces both with a per-request read (inferenceLiveState).
    capacity: { node: hostname(), live: capacitySnapshot(), configured },
    // This node only: circuit breaker per (upstream, model) and recent transitions.
    breakers: { node: hostname(), ...breakerSnapshot() },
    // External orgs only, exactly the inference line of the admin P&L.
    pnl: await inferencePnl(fromMs),
  };
}

const INFERENCE_TTL_MS = 10_000;
/** Past the TTL, the aggregates answer at once while one refresh runs behind them. */
const INFERENCE_STALE_MS = 10 * 60_000;

/** This node's live capacity and breaker state, read per request (in process, no database). */
export function inferenceLiveState() {
  const configured = selfUpstreams().map((b) => ({ upstream: `self:${b.name}`, capacity: Math.floor(Number(b.capacity)), models: Object.keys(b.models) }));
  return {
    capacity: { node: hostname(), live: capacitySnapshot(), configured },
    breakers: { node: hostname(), ...breakerSnapshot() },
  };
}

export const adminInferenceRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .get('/inference.json', async (c) => {
    const hours = Math.min(720, Math.max(1, Math.floor(Number(c.req.query('hours')) || 24)));
    // The aggregates come from the hourly rollups, which rebuild every 5 minutes,
    // so they are served stale while one refresh runs behind them. They joined
    // overlapping polls already (prod 2026-11-07: 23-57 s each, on the request
    // pool), but with a 10 s TTL and the panel's 15 s poll every poll recomputed
    // them: prod 2026-11-09, 2.1 s on a first load. The live breaker and
    // capacity state is not cached at all: it is read per request below, so it is
    // fresher than before, when it rode inside the cached value.
    const metrics = await cachedAnalytics(`admin:inference:${hours}`, INFERENCE_TTL_MS, () => inferenceMetrics(hours), { staleMs: INFERENCE_STALE_MS });
    return c.json({ ...metrics, ...inferenceLiveState() });
  });
