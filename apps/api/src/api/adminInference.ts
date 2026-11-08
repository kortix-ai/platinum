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
import { usageMicros, usageWindow } from '../usageSource';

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
 */
export async function inferencePnl(fromMs: number) {
  const [rev] = (await adminReadDb().execute(sql`
    SELECT COALESCE(SUM(${usageMicros()}), 0)::float8 AS micros FROM ${usageWindow(fromMs)} usage_events
     WHERE event_type = 'inference.tokens' AND NOT ${internalOrg(sql.raw('org_id'))}`)) as unknown as Array<{ micros: number }>;
  const [cost] = (await adminReadDb().execute(sql`
    SELECT COALESCE(SUM(upstream_cost_micros) FILTER (WHERE NOT ${internalOrg(sql.raw('org_id'))}), 0)::float8 AS external,
           COALESCE(SUM(upstream_cost_micros) FILTER (WHERE ${internalOrg(sql.raw('org_id'))}), 0)::float8 AS internal
      FROM inference_requests WHERE ts >= ${new Date(fromMs).toISOString()}::timestamptz`)) as unknown as Array<{ external: number; internal: number }>;
  const revenue = num(rev?.micros) / 1e6, upstreamCost = num(cost?.external) / 1e6;
  return {
    revenue_usd: revenue, upstream_cost_usd: upstreamCost, margin_usd: revenue - upstreamCost,
    margin_pct: revenue > 0 ? ((revenue - upstreamCost) / revenue) * 100 : 0,
    internal_upstream_cost_usd: num(cost?.internal) / 1e6,
  };
}

const num = (v: unknown) => Number(v ?? 0) || 0;

export async function inferenceMetrics(hours: number) {
  const windowMs = hours * 3_600_000;
  const since = new Date(Date.now() - windowMs).toISOString();
  const bucket = hours <= 48 ? 'hour' : 'day';
  const q = async <T = any>(query: ReturnType<typeof sql>) => (await adminReadDb().execute(query)) as unknown as T[];
  const W = sql`ts >= ${since}::timestamptz`;

  const [totals] = await q(sql`
    SELECT count(*)::int AS requests,
           count(*) FILTER (WHERE status = 'served')::int AS served,
           count(*) FILTER (WHERE status IN ('failed', 'unavailable'))::int AS failed,
           count(*) FILTER (WHERE status = 'request_error')::int AS request_errors,
           count(*) FILTER (WHERE status = 'aborted')::int AS aborted,
           count(*) FILTER (WHERE status = 'served' AND attempts > 1)::int AS failed_over,
           count(*) FILTER (WHERE phases->>'hedged' = 'true')::int AS hedged,
           count(*) FILTER (WHERE status = 'served' AND trail @> '[{"outcome": "served", "hedge": true}]'::jsonb)::int AS hedge_won,
           COALESCE(sum(input_tokens), 0)::float8 AS input_tokens,
           COALESCE(sum(cached_input_tokens), 0)::float8 AS cached_input_tokens,
           COALESCE(sum(output_tokens), 0)::float8 AS output_tokens,
           COALESCE(sum(charge_micros), 0)::float8 AS charge_micros,
           COALESCE(sum(upstream_cost_micros), 0)::float8 AS upstream_cost_micros,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY ttft_ms) FILTER (WHERE status = 'served') AS ttft_p50,
           percentile_cont(0.95) WITHIN GROUP (ORDER BY ttft_ms) FILTER (WHERE status = 'served') AS ttft_p95
      FROM inference_requests WHERE ${W}`);

  // Per upstream: what it served, at what latency, cost and load. Average
  // concurrency = busy time / window; peak = the busiest minute's busy time.
  const upstreams = await q(sql`
    WITH s AS (SELECT * FROM inference_requests WHERE ${W} AND status = 'served' AND upstream IS NOT NULL),
    per_min AS (SELECT upstream, date_trunc('minute', ts) AS m, sum(total_ms)::float8 AS busy FROM s GROUP BY 1, 2)
    SELECT s.upstream, count(*)::int AS requests,
           sum(input_tokens + cached_input_tokens + output_tokens)::float8 AS tokens,
           sum(charge_micros)::float8 AS charge_micros, sum(upstream_cost_micros)::float8 AS upstream_cost_micros,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY ttft_ms) AS ttft_p50,
           percentile_cont(0.95) WITHIN GROUP (ORDER BY ttft_ms) AS ttft_p95,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY total_ms) AS total_p50,
           percentile_cont(0.95) WITHIN GROUP (ORDER BY total_ms) AS total_p95,
           sum(total_ms)::float8 / ${windowMs} AS avg_concurrency,
           (SELECT max(busy) / 60000 FROM per_min p WHERE p.upstream = s.upstream) AS peak_minute_concurrency
      FROM s GROUP BY s.upstream ORDER BY requests DESC`);

  const models = await q(sql`
    SELECT model, count(*)::int AS requests,
           count(*) FILTER (WHERE status <> 'served')::int AS not_served,
           count(*) FILTER (WHERE status = 'served' AND attempts > 1)::int AS failed_over,
           sum(input_tokens)::float8 AS input_tokens, sum(cached_input_tokens)::float8 AS cached_input_tokens,
           sum(output_tokens)::float8 AS output_tokens,
           sum(charge_micros)::float8 AS charge_micros, sum(upstream_cost_micros)::float8 AS upstream_cost_micros,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY ttft_ms) FILTER (WHERE status = 'served') AS ttft_p50,
           percentile_cont(0.95) WITHIN GROUP (ORDER BY ttft_ms) FILTER (WHERE status = 'served') AS ttft_p95,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY total_ms) FILTER (WHERE status = 'served') AS total_p50,
           percentile_cont(0.95) WITHIN GROUP (ORDER BY total_ms) FILTER (WHERE status = 'served') AS total_p95
      FROM inference_requests WHERE ${W} GROUP BY model ORDER BY requests DESC`);

  // Why requests moved on: every attempt that did not serve, by upstream.
  const failovers = await q(sql`
    SELECT a->>'upstream' AS upstream, a->>'outcome' AS outcome, NULLIF(a->>'status', '')::int AS status, count(*)::int AS n
      FROM inference_requests, jsonb_array_elements(trail) a
     WHERE ${W} AND a->>'outcome' <> 'served'
     GROUP BY 1, 2, 3 ORDER BY n DESC LIMIT 50`);

  // Where time-to-first-token goes, per upstream: the proxy's own phases
  // (middleware, parse, gate, prep) against the upstream's (headers, peek).
  const phaseKeys = ['middleware', 'parse', 'gate', 'prep', 'upstreamHeaders', 'peek', 'ttft'] as const;
  const phases = await q(sql.raw(`
    SELECT upstream, count(*)::int AS n, ${phaseKeys.map((k) =>
      `percentile_cont(0.5) WITHIN GROUP (ORDER BY (phases->>'${k}')::float8) AS "${k}_p50",
       percentile_cont(0.9) WITHIN GROUP (ORDER BY (phases->>'${k}')::float8) AS "${k}_p90"`).join(',\n')}
      FROM inference_requests
     WHERE ts >= '${since}'::timestamptz AND status = 'served' AND phases IS NOT NULL
     GROUP BY upstream ORDER BY n DESC`));

  const errors = await q(sql`
    SELECT error_class, http_status, count(*)::int AS n FROM inference_requests
     WHERE ${W} AND status <> 'served' GROUP BY 1, 2 ORDER BY n DESC LIMIT 20`);

  const orgs = await q(sql`
    SELECT r.org_id, o.name, count(*)::int AS requests,
           sum(r.input_tokens + r.cached_input_tokens + r.output_tokens)::float8 AS tokens,
           sum(r.charge_micros)::float8 AS charge_micros, sum(r.upstream_cost_micros)::float8 AS upstream_cost_micros
      FROM inference_requests r LEFT JOIN bauth_organization o ON o.id = r.org_id
     WHERE r.ts >= ${since}::timestamptz
     GROUP BY r.org_id, o.name ORDER BY charge_micros DESC LIMIT 10`);

  const seriesRows = await q(sql`
    SELECT date_trunc(${bucket}, ts AT TIME ZONE 'UTC') AS b, COALESCE(upstream, '-') AS upstream,
           count(*)::int AS requests, count(*) FILTER (WHERE status <> 'served')::int AS not_served,
           sum(charge_micros)::float8 AS charge_micros, sum(upstream_cost_micros)::float8 AS upstream_cost_micros
      FROM inference_requests WHERE ${W} GROUP BY 1, 2`);
  const step = bucket === 'hour' ? 3_600_000 : 86_400_000;
  const first = new Date(since);
  bucket === 'hour' ? first.setUTCMinutes(0, 0, 0) : first.setUTCHours(0, 0, 0, 0);
  const byBucket = new Map<string, any>();
  for (let t = first.getTime(); t <= Date.now(); t += step) {
    const k = new Date(t).toISOString();
    byBucket.set(k, { start: k, requests: 0, not_served: 0, charge_usd: 0, upstream_cost_usd: 0, by_upstream: {} as Record<string, number> });
  }
  for (const r of seriesRows) {
    const k = new Date(typeof r.b === 'string' ? r.b + 'Z' : r.b).toISOString();
    const p = byBucket.get(k);
    if (!p) continue;
    p.requests += num(r.requests); p.not_served += num(r.not_served);
    p.charge_usd += num(r.charge_micros) / 1e6; p.upstream_cost_usd += num(r.upstream_cost_micros) / 1e6;
    if (r.upstream !== '-') p.by_upstream[r.upstream] = (p.by_upstream[r.upstream] ?? 0) + num(r.requests);
  }

  const t = totals ?? {};
  const charge = num(t.charge_micros) / 1e6, cost = num(t.upstream_cost_micros) / 1e6;
  const configured = selfUpstreams().map((b) => ({ upstream: `self:${b.name}`, capacity: Math.floor(Number(b.capacity)), models: Object.keys(b.models) }));
  const usd = (o: any) => ({ ...o, charge_usd: num(o.charge_micros) / 1e6, upstream_cost_usd: num(o.upstream_cost_micros) / 1e6 });
  return {
    hours, bucket, generated_at: new Date().toISOString(),
    totals: {
      requests: num(t.requests), served: num(t.served), failed: num(t.failed), request_errors: num(t.request_errors),
      aborted: num(t.aborted), failed_over: num(t.failed_over),
      // Requests that started a hedge attempt, and those the hedge served (PT_INFERENCE_HEDGE_MS).
      hedged: num(t.hedged), hedge_won: num(t.hedge_won),
      error_rate: num(t.requests) ? num(t.failed) / num(t.requests) : 0,
      failover_rate: num(t.served) ? num(t.failed_over) / num(t.served) : 0,
      input_tokens: num(t.input_tokens), cached_input_tokens: num(t.cached_input_tokens), output_tokens: num(t.output_tokens),
      charge_usd: charge, upstream_cost_usd: cost, margin_usd: charge - cost, margin_pct: charge > 0 ? ((charge - cost) / charge) * 100 : 0,
      ttft_p50_ms: t.ttft_p50 == null ? null : num(t.ttft_p50), ttft_p95_ms: t.ttft_p95 == null ? null : num(t.ttft_p95),
    },
    upstreams: upstreams.map((u) => ({ ...usd(u), share: num(t.served) ? num(u.requests) / num(t.served) : 0 })),
    models: models.map(usd),
    failovers,
    // ms from arrival, p50/p90 per upstream (served requests that recorded phases).
    phases: phases.map((r) => ({ upstream: r.upstream, n: num(r.n),
      ...Object.fromEntries(phaseKeys.flatMap((k) => [[`${k}_p50`, r[`${k}_p50`] == null ? null : num(r[`${k}_p50`])],
        [`${k}_p90`, r[`${k}_p90`] == null ? null : num(r[`${k}_p90`])]])) })),
    errors,
    orgs: orgs.map(usd),
    series: [...byBucket.values()],
    // This node only: in-flight now and peak since process start, per upstream.
    capacity: { node: hostname(), live: capacitySnapshot(), configured },
    // This node only: circuit breaker per (upstream, model) and recent transitions.
    breakers: { node: hostname(), ...breakerSnapshot() },
    // External orgs only, exactly the inference line of the admin P&L.
    pnl: await inferencePnl(Date.now() - windowMs),
  };
}

const INFERENCE_TTL_MS = 10_000;

export const adminInferenceRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .get('/inference.json', async (c) => {
    const hours = Math.min(720, Math.max(1, Math.floor(Number(c.req.query('hours')) || 24)));
    // Short, and never served stale: this page also shows live breaker and
    // capacity state. It joins overlapping polls into one read (prod 2026-11-07:
    // 23-57 s each, on the request pool, while the panel was open).
    return c.json(await cachedAnalytics(`admin:inference:${hours}`, INFERENCE_TTL_MS, () => inferenceMetrics(hours)));
  });
