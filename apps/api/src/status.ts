// Public status page — honest, automated, derived from signals we already
// collect (hosts, host_commands). No shallow "/health==200": the SLIs reflect
// what a user can actually DO — reach the API, spawn a sandbox, place work in
// each region — so a regional/partial failure can't hide behind aggregate
// green (the "sea of green dots" anti-pattern). Component status is sampled
// every 60s into status_samples; 90-day uptime is check-based and accrues from
// launch (we never backfill uptime we didn't measure).

import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { cfgNumber, K } from './config';
import { hostHealthGate, ramAllocRatio } from './scheduler';

export type Level = 'operational' | 'degraded' | 'partial_outage' | 'major_outage';
const RANK: Record<Level, number> = { operational: 0, degraded: 1, partial_outage: 2, major_outage: 3 };
const worst = (a: Level, b: Level): Level => (RANK[a] >= RANK[b] ? a : b);

export type Component = { key: string; name: string; status: Level; detail: string };

const CREATE_OPS_SQL = sql`('sandbox.create','sandbox.restore_clone','sandbox.fork','sandbox.restore_from_backup')`;

// Live status from current truth. Order: API, provisioning, then one row per region.
export async function computeComponents(): Promise<Component[]> {
  // 1) Control plane + DB. If this query runs, both are up; latency is the
  //    only thing that degrades silently. (If the CP is down the page won't
  //    load at all — which is itself the honest signal.)
  let api: Level = 'operational';
  let apiDetail: string;
  try {
    const t0 = performance.now();
    await db.execute(sql`SELECT 1`);
    apiDetail = 'operational';
    if (performance.now() - t0 > 1000) { api = 'degraded'; apiDetail = 'elevated latency'; }
  } catch { api = 'major_outage'; apiDetail = 'unavailable'; }

  // 2) Per-region compute. ready = state ready + fresh heartbeat; placeable =
  //    ready AND headroom under the refuse threshold (the real "can we put a
  //    sandbox here" test). One component across the whole fleet — but it still
  //    shows degraded when hosts go missing (ready < known), so an aggregate
  //    can't hide a partial failure behind green.
  // placeable REUSES hostHealthGate() — the scheduler's own exported predicate —
  // rather than restating a subset of it. This used to hand-roll cpu_used_pct +
  // proxy_reachable and silently omitted three gates the scheduler enforces
  // (disk used% <= 90, load1 <= cpu_total x 1.5, cordoned <> 'true') plus the
  // RAM RESERVE, checking raw headroom > 0 instead of the reserve line.
  //
  // The failure that mattered: every host cordoned (the reconciler does this on
  // slow-boot or disk pressure) or disk-saturated means NOTHING can be
  // scheduled — a total placement outage — while this query still counted them
  // placeable and the PUBLIC status page, and the 90-day uptime number built
  // from it, both reported "operational". A status page that cannot see an
  // outage is worse than no status page: it is used as evidence there isn't one.
  //
  // Same shape as the other bugs found 2026-08-11: two components disagreeing
  // about the same question, with only one of them authoritative. The cure is
  // to have one predicate, not two that must be kept in sync by hand — the
  // scheduler is the authority on what it will actually place on.
  const f = ((await db.execute(sql`
    SELECT count(*) FILTER (WHERE state <> 'gone')                                                    AS known,
           count(*) FILTER (WHERE state = 'ready' AND last_heartbeat > now() - interval '60 seconds')  AS ready,
           count(*) FILTER (WHERE state = 'ready' AND last_heartbeat > now() - interval '60 seconds'
                              AND (cpu_total - cpu_allocated) > 0
                              AND (ram_total_mb * ${ramAllocRatio()}::float8 - ram_allocated_mb) > 0
                              AND (disk_total_gb - disk_allocated_gb) > 0
                              AND ${hostHealthGate()}) AS placeable
      FROM hosts
  `)) as any[])[0];
  const known = Number(f.known), ready = Number(f.ready), placeable = Number(f.placeable);
  const anyPlaceable = placeable > 0;
  const compute = capacityStatus(known, ready, placeable);

  // 3) Sandbox provisioning — the real "can users spawn" SLI: recent create-op
  //    success rate (with idle→capacity fallback). See provisioningStatus.
  // EXCLUDE internal seed-baker builders (org_pool_warm_internal): their
  // creates fail BY DESIGN whenever a capture condition can't be met (the
  // no-junk guarantee aborts them) and during template-generation rollovers.
  // Counting them painted a fake multi-day "major_outage" on the public page
  // (53% on 2026-06-11) while user-facing provisioning was 100% healthy.
  const prov = ((await db.execute(sql`
    SELECT count(*) FILTER (WHERE hc.status IN ('done','failed','timeout','cancelled')) AS attempts,
           count(*) FILTER (WHERE hc.status = 'done')                                   AS ok
      FROM host_commands hc
      LEFT JOIN sandboxes s ON s.id = hc.sandbox_id
     WHERE hc.op IN ${CREATE_OPS_SQL} AND hc.created_at > now() - interval '15 minutes'
       AND COALESCE(s.org_id, '') <> 'org_pool_warm_internal'
  `)) as any[])[0];
  const p = provisioningStatus(Number(prov.attempts), Number(prov.ok), anyPlaceable);

  return [
    { key: 'api', name: 'Control plane API', status: api, detail: apiDetail },
    { key: 'provisioning', name: 'Sandbox provisioning', status: p.status, detail: p.detail },
    { key: 'compute', name: 'Compute', status: compute.status, detail: compute.detail },
  ];
}

// ── pure SLI mappers (unit-tested in status.test.ts) ──────────────────────
// Compute capacity across the whole fleet: major if nothing reachable, partial
// if up-but-no-capacity, degraded if some hosts missing (so an aggregate can't
// hide a partial failure behind green), else operational.
// Detail is qualitative on purpose — a public page must not leak fleet size or
// inventory, just convey impact.
export function capacityStatus(known: number, ready: number, placeable: number): { status: Level; detail: string } {
  if (ready === 0)        return { status: 'major_outage',   detail: 'compute unavailable' };
  if (placeable === 0)    return { status: 'partial_outage', detail: 'at capacity — new sandboxes may be delayed' };
  if (ready < known)      return { status: 'degraded',       detail: 'some hosts affected' };
  return { status: 'operational', detail: 'operational' };
}

// Provisioning: recent spawn success rate. No attempts → fall back to capacity
// (neither false-green nor false-red while idle). No placeable capacity with any
// failure → major regardless of rate (can't place).
export function provisioningStatus(attempts: number, ok: number, anyPlaceable: boolean): { status: Level; detail: string } {
  if (attempts === 0) {
    return anyPlaceable
      ? { status: 'operational',  detail: 'operational' }
      : { status: 'major_outage', detail: 'unable to place new sandboxes' };
  }
  const rate = ok / attempts;
  if (!anyPlaceable && rate < 1) return { status: 'major_outage',   detail: 'unable to place new sandboxes' };
  if (rate >= 0.95)              return { status: 'operational',    detail: 'operational' };
  if (rate >= 0.80)              return { status: 'degraded',       detail: 'elevated spawn failures' };
  if (rate >= 0.50)              return { status: 'partial_outage', detail: 'spawns frequently failing' };
  return { status: 'major_outage', detail: 'spawns failing' };
}

export function overall(components: Component[]): Level {
  return components.reduce<Level>((acc, c) => worst(acc, c.status), 'operational');
}

// Check-based 90-day uptime for one component. Each sample = 1 minute; weighted
// downtime = major×1 + partial×0.3 (degraded is shown but not counted), matching
// the Statuspage model. Days with no samples render gray (honest "no data").
async function getUptime(component: string, days = 90): Promise<{ uptime_pct: number | null; days: any[] }> {
  const rows = (await db.execute(sql`
    SELECT date_trunc('day', ts) AS day,
           count(*)                                          AS n,
           count(*) FILTER (WHERE status = 'major_outage')   AS major,
           count(*) FILTER (WHERE status = 'partial_outage') AS partial,
           count(*) FILTER (WHERE status = 'degraded')       AS degraded
      FROM status_samples
     WHERE component = ${component} AND ts > now() - (${days} || ' days')::interval
     GROUP BY 1
  `)) as any[];
  let totalMin = 0, badMin = 0;
  const byDay = new Map<string, any>();
  for (const r of rows) {
    const n = Number(r.n), major = Number(r.major), partial = Number(r.partial), degraded = Number(r.degraded);
    const bad = major + partial * 0.3;
    totalMin += n; badMin += bad;
    const date = new Date(r.day).toISOString().slice(0, 10);
    const status: string = major > 0 ? 'major_outage' : partial > 0 ? 'partial_outage' : degraded > 0 ? 'degraded' : 'operational';
    byDay.set(date, { date, status, downtime_min: Math.round(bad), uptime_pct: n > 0 ? +(100 * (1 - bad / n)).toFixed(2) : null });
  }
  const out: any[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const date = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
    out.push(byDay.get(date) ?? { date, status: 'no_data', downtime_min: 0, uptime_pct: null });
  }
  return { uptime_pct: totalMin > 0 ? +(100 * (1 - badMin / totalMin)).toFixed(4) : null, days: out };
}

// ── Performance: how long create / resume / stop take ─────────────────────
// Read from host_commands the fleet already writes (queued → host reports
// done), so it costs no probe and no table: one ~0.3 s query at most every
// 10 min, and only when someone opens the page. The window is 7 days because
// the reconciler purges finished commands after 7. Successful commands only —
// failures are the provisioning component's job — and the seed-baker org is
// excluded for the same reason it is there. No counts: volume is inventory.
const PERF_BUCKET_S = 3 * 3600;
const PERF_BUCKETS = (7 * 86_400) / PERF_BUCKET_S; // 56 × 3 h, all inside the 7-day purge window
const PERF_METRICS = [
  { key: 'create', name: 'Create', detail: 'request → running' },
  { key: 'resume', name: 'Resume', detail: 'stopped → running' },
  { key: 'stop',   name: 'Stop',   detail: 'running → stopped' },
] as const;

export type PerfPoint = { t: string; p50_s: number; p99_s: number };
export type PerfMetric = { key: string; name: string; detail: string; p50_s: number | null; p99_s: number | null; series: PerfPoint[] };
export type Performance = { from: string; bucket_hours: number; metrics: PerfMetric[] };

const r2 = (n: number) => Math.round(n * 100) / 100;

// Pure: rows of (metric, bucket|null, p[2], p24[2]) → payload. The bucket-less
// row is the 24 h headline (GROUPING SETS), the rest are the graph.
export function buildPerformance(rows: any[], firstBucket: number): Performance {
  const metrics = PERF_METRICS.map((m) => {
    const mine = rows.filter((r) => r.metric === m.key);
    const head = mine.find((r) => r.bucket == null)?.p24 as number[] | null | undefined;
    const series = mine.filter((r) => r.bucket != null)
      .map((r) => ({ b: Number(r.bucket), p: r.p as number[] }))
      .sort((a, b) => a.b - b.b)
      .map(({ b, p }) => ({ t: new Date(b * PERF_BUCKET_S * 1000).toISOString(), p50_s: r2(p[0]), p99_s: r2(p[1]) }));
    return { ...m, p50_s: head ? r2(head[0]) : null, p99_s: head ? r2(head[1]) : null, series };
  });
  return { from: new Date(firstBucket * PERF_BUCKET_S * 1000).toISOString(), bucket_hours: PERF_BUCKET_S / 3600, metrics };
}

export async function queryPerformance(nowMs = Date.now()): Promise<Performance> {
  const firstBucket = Math.floor(nowMs / 1000 / PERF_BUCKET_S) - (PERF_BUCKETS - 1);
  const rows = (await db.execute(sql`
    SELECT CASE hc.op WHEN 'sandbox.start' THEN 'resume' WHEN 'sandbox.stop' THEN 'stop' ELSE 'create' END AS metric,
           floor(extract(epoch FROM hc.created_at) / ${PERF_BUCKET_S})::bigint AS bucket,
           percentile_cont(ARRAY[0.5, 0.99]) WITHIN GROUP (ORDER BY extract(epoch FROM hc.finished_at - hc.created_at)) AS p,
           percentile_cont(ARRAY[0.5, 0.99]) WITHIN GROUP (ORDER BY extract(epoch FROM hc.finished_at - hc.created_at))
             FILTER (WHERE hc.created_at > now() - interval '24 hours') AS p24
      FROM host_commands hc
     WHERE hc.op IN ('sandbox.create', 'sandbox.restore_clone', 'sandbox.start', 'sandbox.stop')
       AND hc.status = 'done' AND hc.finished_at IS NOT NULL
       AND hc.created_at >= to_timestamp(${firstBucket * PERF_BUCKET_S})
       AND hc.sandbox_id NOT IN (SELECT id FROM sandboxes WHERE org_id = 'org_pool_warm_internal')
     GROUP BY GROUPING SETS ((metric, bucket), (metric))
  `)) as any[];
  return buildPerformance(rows, firstBucket);
}

// Stale-while-revalidate, single-flight. A failing or slow query can never take
// the status page down with it: the first-ever load waits at most 2 s, after
// that the page always answers from the last good result.
let perf: { at: number; data: Performance } | null = null;
let perfInflight: Promise<void> | null = null;
const PERF_CACHE_MS = 10 * 60_000;
async function getPerformance(): Promise<Performance | null> {
  if (!perf || Date.now() - perf.at > PERF_CACHE_MS) {
    perfInflight ??= queryPerformance()
      .then((data) => { perf = { at: Date.now(), data }; })
      .catch((e: any) => console.warn(`[status] performance err: ${e?.message ?? e}`))
      .finally(() => { perfInflight = null; });
    if (!perf) await Promise.race([perfInflight, Bun.sleep(2_000)]);
  }
  return perf?.data ?? null;
}

// Full payload (live components + per-component 90-day uptime), cached 15s so a
// traffic spike during an incident can't hammer the DB.
let cache: { at: number; data: any } | null = null;
const CACHE_MS = 15_000;
export async function getStatus(): Promise<any> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.data;
  const components = await computeComponents();
  const withUptime = await Promise.all(components.map(async (c) => ({ ...c, ...(await getUptime(c.key)) })));
  const data = {
    updated_at: new Date().toISOString(), overall: overall(components), components: withUptime,
    performance: await getPerformance(),
  };
  cache = { at: Date.now(), data };
  return data;
}

// Server-rendered status page. Self-contained (inline CSS, no JS dependency,
// meta-refresh) so it renders instantly and survives degraded conditions. If
// the CP itself is down the page won't load — which is the honest signal.
const COLOR: Record<string, string> = {
  operational: '#34d399', degraded: '#fbbf24', partial_outage: '#fb923c',
  major_outage: '#f87171', no_data: '#27272a',
};
const LABEL: Record<Level, string> = {
  operational: 'Operational', degraded: 'Degraded performance',
  partial_outage: 'Partial outage', major_outage: 'Major outage',
};
const esc = (s: string) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

export const fmtSecs = (s: number | null): string =>
  s == null ? '—' : s < 1 ? `${Math.round(s * 1000)}ms` : s < 10 ? `${s.toFixed(1)}s` : s < 120 ? `${Math.round(s)}s` : `${(s / 60).toFixed(1)}m`;

// One inline SVG per metric: p99 as a filled band, p50 as a line, both on a
// linear 0..peak scale. A bucket with no completed operation is a gap, not a 0.
const GW = 560, GH = 48;
function perfGraph(m: PerfMetric, from: string, bucketHours: number): string {
  const peak = Math.max(0, ...m.series.map((p) => p.p99_s));
  if (!peak) return `<div class=nd>no data in the last 7 days</div>`;
  const step = bucketHours * 3_600_000, t0 = Date.parse(from);
  const x = (p: PerfPoint) => +(((Date.parse(p.t) - t0) / step) * (GW / (PERF_BUCKETS - 1))).toFixed(1);
  const y = (v: number) => +(GH - (v / peak) * (GH - 2)).toFixed(1);
  const runs: PerfPoint[][] = [];
  m.series.forEach((p, i) => {
    if (i && Date.parse(p.t) - Date.parse(m.series[i - 1].t) === step) runs[runs.length - 1].push(p);
    else runs.push([p]);
  });
  const band = runs.map((r) => `M${x(r[0])},${GH}${r.map((p) => `L${x(p)},${y(p.p99_s)}`).join('')}L${x(r[r.length - 1])},${GH}Z`).join('');
  const line = runs.map((r) => `M${r.map((p) => `${x(p)},${y(p.p50_s)}`).join('L')}${r.length === 1 ? 'h0' : ''}`).join('');
  const day = new Date(from).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return `<svg class=g viewBox="0 0 ${GW} ${GH}" preserveAspectRatio=none role=img aria-label="${esc(m.name)} p50 and p99 over 7 days">
<path d="${band}" fill="#27272a"/><path d="${line}" fill=none stroke="#e4e4e7" stroke-width=1.5 stroke-linecap=round vector-effect=non-scaling-stroke/></svg>
<div class=ax><span>${day}</span><span>peak p99 ${fmtSecs(peak)}</span><span>now</span></div>`;
}

function renderPerformance(p: Performance | null | undefined): string {
  if (!p) return '';
  return `<div class=title style="margin-top:36px">Performance · last 7 days</div><div class=perf>${p.metrics.map((m) => `<div class=c>
      <div class=h><span class=n>${esc(m.name)}</span><span class=d>${esc(m.detail)}</span>
        <span class=u><b>p50 ${fmtSecs(m.p50_s)}</b> · p99 ${fmtSecs(m.p99_s)}<small> 24h</small></span></div>
      ${perfGraph(m, p.from, p.bucket_hours)}</div>`).join('')}</div>`;
}

export function renderStatusHtml(data: any): string {
  const ov: Level = data.overall;
  const banner = ov === 'operational' ? 'All systems operational' : LABEL[ov];
  const rows = data.components.map((c: any) => {
    const bars = c.days.map((d: any) =>
      `<i style="background:${COLOR[d.status] ?? COLOR.no_data}" title="${d.date} · ${d.status}${d.uptime_pct != null ? ` · ${d.uptime_pct}%` : ' · no data'}"></i>`).join('');
    const up = c.uptime_pct != null ? `${c.uptime_pct}%` : '—';
    return `<div class=c>
      <div class=h><span class=dot style="background:${COLOR[c.status]}"></span>
        <span class=n>${esc(c.name)}</span>
        <span class=d>${esc(c.detail)}</span>
        <span class=u>${up}<small> 90d</small></span></div>
      <div class=bars>${bars}</div></div>`;
  }).join('');
  return `<!doctype html><html lang=en><head><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1"><meta http-equiv=refresh content=60>
<title>Platinum · Status</title><style>
:root{color-scheme:dark}*{box-sizing:border-box}
body{margin:0;background:#09090b;color:#e4e4e7;font:14px/1.5 ui-monospace,'JetBrains Mono',Menlo,monospace}
.wrap{max-width:880px;margin:0 auto;padding:48px 20px}
.title{font-size:13px;letter-spacing:.18em;text-transform:uppercase;color:#71717a;margin-bottom:20px}
.banner{padding:18px 20px;border:1px solid #27272a;font-size:18px;display:flex;align-items:center;gap:12px;margin-bottom:28px}
.banner .bd{width:12px;height:12px;border-radius:50%}
.c{border:1px solid #18181b;border-top:0;padding:14px 16px}
.c:first-of-type{border-top:1px solid #18181b}
.h{display:flex;align-items:center;gap:10px;margin-bottom:10px}
.dot{width:9px;height:9px;border-radius:50%;flex:none}
.n{color:#fafafa}.d{color:#52525b;font-size:12px}.u{margin-left:auto;color:#a1a1aa;font-size:12px;white-space:nowrap}
.u small{color:#52525b}
.bars{display:flex;gap:2px;height:30px}
.bars i{flex:1;min-width:2px;border-radius:1px}
.u b{color:#e4e4e7;font-weight:400}
.g{display:block;width:100%;height:48px}
.ax{display:flex;justify-content:space-between;color:#52525b;font-size:11px;margin-top:4px}
.nd{color:#52525b;font-size:12px}
footer{margin-top:28px;color:#52525b;font-size:11px;line-height:1.7}
footer code{color:#71717a}
</style></head><body><div class=wrap>
<div class=title>Platinum · Status</div>
<div class=banner><span class=bd style="background:${COLOR[ov]}"></span>${banner}</div>
${rows}
${renderPerformance(data.performance)}
<footer>Updated <code>${esc(data.updated_at)}</code> · auto-refreshes every 60s.<br>
Status is computed from live fleet signals every 60s — provisioning is the real spawn success rate, compute is per-region placeable capacity. Uptime is check-based over 90 days (major outage weighted 1×, partial 0.3×); days before launch show no data. Performance is the time from a request being queued to the host reporting it done, for successful operations: p50 line and p99 band per 3-hour bucket, headline over the last 24 hours. JSON at <code>/status.json</code>.</footer>
</div></body></html>`;
}

// 60s sampler → status_samples (one row per component). Self-purges to 95 days.
let started = false;
let tick = 0;
export function startStatusSampler(): void {
  if (started) return;
  started = true;
  console.log('[status] sampler starting (60s)');
  (async () => {
    while (true) {
      try {
        const comps = await computeComponents();
        const at = new Date().toISOString();
        const values = comps.map((c) => sql`(${c.key}, ${c.status}, ${at}::timestamptz)`);
        await db.execute(sql`INSERT INTO status_samples (component, status, ts) VALUES ${sql.join(values, sql`, `)} ON CONFLICT DO NOTHING`);
        if (++tick % 60 === 0) await db.execute(sql`DELETE FROM status_samples WHERE ts < now() - interval '95 days'`);
      } catch (e: any) { console.warn(`[status] sample err: ${e?.message ?? e}`); }
      await Bun.sleep(60_000);
    }
  })();
}
