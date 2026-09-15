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
import { juicefsRecoveryMaintenanceHostGate } from './juicefsRecoveryMaintenance';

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
                              AND ${hostHealthGate()}
                              AND ${juicefsRecoveryMaintenanceHostGate()}) AS placeable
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

// Full payload (live components + per-component 90-day uptime), cached 15s so a
// traffic spike during an incident can't hammer the DB.
let cache: { at: number; data: any } | null = null;
const CACHE_MS = 15_000;
export async function getStatus(): Promise<any> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.data;
  const components = await computeComponents();
  const withUptime = await Promise.all(components.map(async (c) => ({ ...c, ...(await getUptime(c.key)) })));
  const data = { updated_at: new Date().toISOString(), overall: overall(components), components: withUptime };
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
footer{margin-top:28px;color:#52525b;font-size:11px;line-height:1.7}
footer code{color:#71717a}
</style></head><body><div class=wrap>
<div class=title>Platinum · Status</div>
<div class=banner><span class=bd style="background:${COLOR[ov]}"></span>${banner}</div>
${rows}
<footer>Updated <code>${esc(data.updated_at)}</code> · auto-refreshes every 60s.<br>
Status is computed from live fleet signals every 60s — provisioning is the real spawn success rate, compute is per-region placeable capacity. Uptime is check-based over 90 days (major outage weighted 1×, partial 0.3×); days before launch show no data. JSON at <code>/status.json</code>.</footer>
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
