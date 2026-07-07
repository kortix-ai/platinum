// Admin endpoints under /internal/admin/. All routes return JSON — the React
// dashboard in apps/web/index.html consumes the .json variants exclusively.
// The earlier htmx-style HTML fragment endpoints (/hosts, /sandboxes, /billing,
// /templates, /audit, /commands) were dead — no caller outside spec-audit.sh,
// which now hits the .json variants directly. Removed ~110 LOC of duplicate
// SQL + Tailwind <table> markup.

import { Hono } from 'hono';
import { db } from '../db/client';
import { hosts } from '../db/schema';
import { auditRaw } from '../audit';
import { sql } from 'drizzle-orm';
import type { AuthCtx } from '../auth';
import { captureStatefulTemplate } from '../seedBaker';
import { publicRegionForDatacenter } from '../regions';
import { effectiveConfig, setConfig, resetConfig, cfgNumber, cfgJson, K } from '../config';

// db.execute(sql`SELECT *`) returns rows with raw snake_case column names. The
// React panel expects camelCase (matches drizzle's .select() shape). camelize
// any rows that came from raw execute() before we json() them.
function toCamel(s: string): string { return s.replace(/_([a-z])/g, (_, c) => c.toUpperCase()); }
function camelize<T extends Record<string, any>>(row: T): any {
  const out: any = {};
  for (const k of Object.keys(row)) out[toCamel(k)] = row[k];
  return out;
}
function camelizeAll(rows: any[]): any[] { return rows.map(camelize); }

export const adminRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  // ── JSON endpoints — what the React panel consumes ─────────────────────────

  .get('/hosts.json', async (c) => c.json(await db.select().from(hosts).orderBy(hosts.region, hosts.zone)))

  // Trigger a warm-capture for a capture='stateful' template (boot → wait for
  // captureCondition → snapshot the running VM). Synchronous: returns once the
  // snapshot lands (or fails). Optional ?host=<id> pins the build host (a
  // stateful snapshot is host-local; the spawn restore must land on the same
  // host until cross-host CAS for stateful snapshots ships). See
  // docs/stateful-templates.md.
  .post('/templates/:id/capture', async (c) => {
    const id = c.req.param('id');
    const host = c.req.query('host') || undefined;
    // The build is multi-minute (boot → captureCondition → snapshot) and a 30s
    // edge-proxy timeout makes a synchronous response unreliable, so fire in the
    // background and return 202 immediately. Observe completion via the build
    // host's metadata.snapshotTemplates (name `stateful-<id>`) or CP logs.
    void captureStatefulTemplate(id, host).then(
      (ok) => console.log(`[stateful-capture] ${id}: ${ok ? 'snapshot built' : 'failed / not eligible'}`),
      (e: any) => console.warn(`[stateful-capture] ${id}: ${e?.message ?? e}`),
    );
    return c.json({ template_id: id, snapshot_name: `stateful-${id}`, status: 'capture started — poll host metadata.snapshotTemplates' }, 202);
  })

  // Pagination shape across the admin list endpoints:
  //   ?limit=N (default 50, max 500)  ?offset=N (default 0)
  // Response: { rows: [...], total, offset, limit, has_more }
  // Search via ?q=<substring> on the obvious string columns.
  .get('/sandboxes.json', async (c) => {
    const includePool = c.req.query('include_pool') === 'true';
    const q = (c.req.query('q') ?? '').trim().toLowerCase();
    const stateFilter = c.req.query('state');
    const limit  = Math.min(Math.max(parseInt(c.req.query('limit')  ?? '50'), 1), 500);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0'), 0);
    // Build the WHERE in one place so total/rows agree.
    const filters = sql`
       deleted_at IS NULL
       ${includePool ? sql`` : sql`AND org_id != 'org_pool_warm_internal'`}
       ${stateFilter ? sql`AND state = ${stateFilter}` : sql``}
       ${q ? sql`AND (lower(id) LIKE ${'%' + q + '%'} OR lower(coalesce(template_id, '')) LIKE ${'%' + q + '%'} OR lower(coalesce(internal_ip, '')) LIKE ${'%' + q + '%'} OR lower(coalesce(org_id, '')) LIKE ${'%' + q + '%'})` : sql``}`;
    const rows = await db.execute(sql`SELECT * FROM sandboxes WHERE ${filters} ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}`);
    const cnt  = await db.execute(sql`SELECT count(*)::int AS count FROM sandboxes WHERE ${filters}`);
    const total = Number((cnt as any[])[0]?.count ?? 0);
    return c.json({ rows: camelizeAll(rows as any[]), total, offset, limit, has_more: offset + (rows as any[]).length < total });
  })

  .get('/templates.json', async (c) => {
    const limit  = Math.min(Math.max(parseInt(c.req.query('limit')  ?? '50'), 1), 500);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0'), 0);
    const q = (c.req.query('q') ?? '').trim().toLowerCase();
    const filters = sql`true ${q ? sql`AND (lower(name) LIKE ${'%' + q + '%'} OR lower(coalesce(base_image,'')) LIKE ${'%' + q + '%'})` : sql``}`;
    // Excludes build_logs (multi-KB blob, list view doesn't render it).
    const rows = await db.execute(sql`SELECT id, org_id, name, version, region, kernel_path, rootfs_path,
                                             default_cpu, default_ram_mb, default_disk_gb, state, content_hash,
                                             image, entrypoint, ready_cmd, build_spec, created_at
                                        FROM templates WHERE ${filters} ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}`);
    const cnt  = await db.execute(sql`SELECT count(*)::int AS count FROM templates WHERE ${filters}`);
    const total = Number((cnt as any[])[0]?.count ?? 0);
    return c.json({ rows: camelizeAll(rows as any[]), total, offset, limit, has_more: offset + (rows as any[]).length < total });
  })

  .get('/audit.json', async (c) => {
    const limit  = Math.min(Math.max(parseInt(c.req.query('limit')  ?? '50'), 1), 500);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0'), 0);
    const q = (c.req.query('q') ?? '').trim().toLowerCase();
    const filters = sql`true ${q ? sql`AND (lower(action) LIKE ${'%' + q + '%'} OR lower(coalesce(resource_id,'')) LIKE ${'%' + q + '%'} OR lower(coalesce(org_id,'')) LIKE ${'%' + q + '%'} OR lower(coalesce(ip,'')) LIKE ${'%' + q + '%'})` : sql``}`;
    const rows = await db.execute(sql`SELECT * FROM audit_events WHERE ${filters} ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}`);
    const cnt  = await db.execute(sql`SELECT count(*)::int AS count FROM audit_events WHERE ${filters}`);
    const total = Number((cnt as any[])[0]?.count ?? 0);
    return c.json({ rows: camelizeAll(rows as any[]), total, offset, limit, has_more: offset + (rows as any[]).length < total });
  })

  .get('/commands.json', async (c) => {
    const limit  = Math.min(Math.max(parseInt(c.req.query('limit')  ?? '50'), 1), 500);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0'), 0);
    const q = (c.req.query('q') ?? '').trim().toLowerCase();
    const statusFilter = c.req.query('status');   // pending/in_progress/done/failed
    const filters = sql`true
      ${statusFilter ? sql`AND status = ${statusFilter}` : sql``}
      ${q ? sql`AND (lower(op) LIKE ${'%' + q + '%'} OR lower(coalesce(sandbox_id,'')) LIKE ${'%' + q + '%'} OR lower(coalesce(host_id,'')) LIKE ${'%' + q + '%'} OR lower(coalesce(error_message,'')) LIKE ${'%' + q + '%'})` : sql``}`;
    const rows = await db.execute(sql`SELECT * FROM host_commands WHERE ${filters} ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}`);
    const cnt  = await db.execute(sql`SELECT count(*)::int AS count FROM host_commands WHERE ${filters}`);
    const total = Number((cnt as any[])[0]?.count ?? 0);
    return c.json({ rows: camelizeAll(rows as any[]), total, offset, limit, has_more: offset + (rows as any[]).length < total });
  })

  .get('/billing.json', async (c) => {
    // Restrict aggregate window to 1 h by default (was 24 h — full-table scan over
    // every billing sample on a long-running cluster). Override with ?hours=24.
    const hours = Math.max(1, Math.min(168, parseInt(c.req.query('hours') ?? '1') || 1));
    const r = await db.execute(sql`
      SELECT org_id,
             SUM(CASE WHEN event_type = 'sandbox.uptime' AND size_class = 'cpu'    THEN quantity ELSE 0 END)::bigint AS cpu_seconds,
             SUM(CASE WHEN event_type = 'sandbox.uptime' AND size_class = 'ram_mb' THEN quantity ELSE 0 END)::bigint AS ram_mb_seconds,
             SUM(quantity * unit_price_micros)::bigint AS micros_total
      FROM billing_events
      WHERE ts > NOW() - (${hours} || ' hours')::INTERVAL
      GROUP BY org_id ORDER BY micros_total DESC NULLS LAST
    `);
    return c.json(camelizeAll(r as any[]));
  })

  // ── finance: pricing-vs-competitor + profitability P&L. Read-only model — joins
  // revenue (billing_events, cluster-wide) with infra cost (hosts burn). Nothing
  // here touches live billing; the "target" column just models pricing.* =
  // competitor reference × pricing.platinum_target_factor (default ⅓). ?hours
  // window (default 30d).
  .get('/profitability.json', async (c) => {
    const hours = Math.max(1, Math.min(24 * 90, parseInt(c.req.query('hours') ?? '720') || 720));
    // pricing model (µ$ units, same as pricing.*)
    const cur = { cpu: cfgNumber(K.CPU_PRICE), ram: cfgNumber(K.RAM_PRICE), storage: cfgNumber(K.STORAGE_PRICE) };
    const cref: any = cfgJson(K.COMPETITOR_REF) ?? {};
    const comp = {
      cpu: Number(cref.cpu_second_micros) || 0,
      ram: Number(cref.ram_gib_second_micros) || 0,
      storage: Number(cref.storage_gb_hour_micros) || 0,
    };
    const factor = cfgNumber(K.PLATINUM_FACTOR);
    const target = { cpu: comp.cpu * factor, ram: comp.ram * factor, storage: comp.storage * factor };
    const fallbackHostUsd = cfgNumber(K.INFRA_COST_HOST_HR);
    // infra cost + capacity (live hosts). Priced hosts use their real $/h; unpriced
    // ones fall back to pricing.infra_cost_per_host_hour_usd so the P&L is never $0.
    const [cap] = (await db.execute(sql`
      SELECT COUNT(*)::int AS hosts,
             COUNT(*) FILTER (WHERE price_per_hour_cents > 0)::int AS hosts_priced,
             COUNT(*) FILTER (WHERE COALESCE(price_per_hour_cents,0) = 0)::int AS hosts_unpriced,
             COALESCE(SUM(cpu_total),0)::bigint AS cpu_total,
             COALESCE(SUM(ram_total_mb),0)::bigint AS ram_total_mb,
             COALESCE(SUM(disk_total_gb),0)::bigint AS disk_total_gb,
             COALESCE(SUM(price_per_hour_cents),0)::bigint AS priced_cents_hr
        FROM hosts WHERE state NOT IN ('lost','gone')
    `)) as any[];
    const burnUsdHr = Number(cap.priced_cents_hr) / 100 + Number(cap.hosts_unpriced) * fallbackHostUsd;
    const capCpu = Number(cap.cpu_total);
    const costPerVcpuHr = capCpu > 0 ? burnUsdHr / capCpu : 0;   // marginal $/vCPU-h at full util (CPU = binding constraint)
    // revenue/usage over the window (cluster-wide). Units: cpu rows = vCPU-seconds,
    // ram_gib = GiB-seconds (legacy ram_mb ×10/1024), storage = GiB-seconds.
    const [u] = (await db.execute(sql`
      SELECT
        COALESCE(SUM(CASE WHEN size_class='cpu'     THEN quantity END),0)::bigint AS cpu_s,
        COALESCE(SUM(CASE WHEN size_class='ram_gib' THEN quantity
                          WHEN size_class='ram_mb'  THEN quantity*10/1024 END),0)::bigint AS ram_gib_s,
        COALESCE(SUM(CASE WHEN size_class='storage' THEN quantity END),0)::bigint AS storage_gib_s
      FROM billing_events
      WHERE event_type='sandbox.uptime' AND ts > NOW() - (${hours} || ' hours')::INTERVAL
    `)) as any[];
    const cpuS = Number(u.cpu_s), ramGibS = Number(u.ram_gib_s), storGibS = Number(u.storage_gib_s);
    // revenue = usage × price. cpu/ram prices are µ$/second; storage is µ$/GiB-HOUR
    // while usage is GiB-seconds → ÷3600. µ$ → USD ÷ 1e6.
    const revUsd = (p: { cpu: number; ram: number; storage: number }) =>
      (cpuS * p.cpu + ramGibS * p.ram + (storGibS * p.storage) / 3600) / 1e6;
    const infraCost = burnUsdHr * hours;   // approx: current fleet burn × window
    const pnl = (rev: number) => ({ revenue_usd: rev, infra_cost_usd: infraCost, profit_usd: rev - infraCost, margin_pct: rev > 0 ? ((rev - infraCost) / rev) * 100 : 0 });
    const perHr = (p: { cpu: number; ram: number; storage: number }) => ({ cpu: (p.cpu * 3600) / 1e6, ram: (p.ram * 3600) / 1e6, storage: p.storage / 1e6 });
    // per-bucket revenue for the chart (historical, cluster-wide, using the price
    // frozen on each event) + the live per-host cost list for the inline editor.
    const bucket = hours <= 48 ? 'hour' : 'day';
    const seriesRows = (await db.execute(sql`
      SELECT date_trunc(${bucket}, ts) AS bucket,
             SUM(CASE WHEN size_class='storage' THEN quantity*unit_price_micros/3600.0
                      ELSE quantity*unit_price_micros END)/1e6 AS revenue_usd
        FROM billing_events
       WHERE event_type='sandbox.uptime' AND ts > NOW() - (${hours} || ' hours')::INTERVAL
       GROUP BY 1 ORDER BY 1
    `)) as any[];
    const hostRows = (await db.execute(sql`
      SELECT id, provider, provider_sku, provider_region, state, cpu_total, ram_total_mb, disk_total_gb,
             COALESCE(price_per_hour_cents,0)::int AS price_per_hour_cents,
             COALESCE(lifetime_cost_cents,0)::int AS lifetime_cost_cents
        FROM hosts WHERE state NOT IN ('lost','gone') ORDER BY price_per_hour_cents DESC NULLS LAST, id
    `)) as any[];
    return c.json({
      generated_at: new Date().toISOString(),
      window_hours: hours,
      pricing: {
        micros: { competitor: comp, current: cur, target },
        usd_per_hour: { competitor: perHr(comp), current: perHr(cur), target: perHr(target) },
        factor,
        pct_of_competitor: {
          cpu: comp.cpu ? (cur.cpu / comp.cpu) * 100 : 0,
          ram: comp.ram ? (cur.ram / comp.ram) * 100 : 0,
          storage: comp.storage ? (cur.storage / comp.storage) * 100 : 0,
        },
      },
      cost: {
        hosts: Number(cap.hosts), hosts_priced: Number(cap.hosts_priced), hosts_unpriced: Number(cap.hosts_unpriced),
        fallback_host_usd_per_hour: fallbackHostUsd,
        burn_usd_per_hour: burnUsdHr, burn_usd_per_day: burnUsdHr * 24, burn_usd_per_month: burnUsdHr * 730,
        capacity: { vcpu: capCpu, ram_gib: Number(cap.ram_total_mb) / 1024, disk_gb: Number(cap.disk_total_gb) },
        cost_per_vcpu_hour_usd: costPerVcpuHr,
      },
      usage: { cpu_hours: cpuS / 3600, ram_gib_hours: ramGibS / 3600, storage_gb_hours: storGibS / 3600 },
      pnl: {
        current: pnl(revUsd(cur)),
        target: pnl(revUsd(target)),
        competitor_equivalent_revenue_usd: revUsd(comp),
      },
      series: {
        bucket,
        infra_cost_per_bucket_usd: burnUsdHr * (bucket === 'hour' ? 1 : 24),
        points: seriesRows.map((r) => ({ bucket: r.bucket, revenue_usd: Number(r.revenue_usd) || 0 })),
      },
      hosts: hostRows.map((h) => ({
        id: h.id, provider: h.provider, sku: h.provider_sku, region: h.provider_region, state: h.state,
        vcpu: Number(h.cpu_total), ram_gib: Number(h.ram_total_mb) / 1024, disk_gb: Number(h.disk_total_gb),
        price_per_hour_usd: Number(h.price_per_hour_cents) / 100,
        lifetime_cost_usd: Number(h.lifetime_cost_cents) / 100,
      })),
    });
  })

  // Capacity dashboard — cluster aggregates + per-host utilization + recent
  // "no capacity" rejections + a 24-h trend of created sandboxes. The
  // recommendation field is what the operator looks at first: 🟢 / 🟡 / 🔴 +
  // a short reason. Designed for a polled-every-5-s admin tab.
  .get('/capacity.json', async (c) => {
    const [hostRows, statsRows, noCapRows, hourlyRows, poolRows] = await Promise.all([
      // Live hosts only — `lost` ones haven't heart-beated for >5 min and
      // shouldn't count toward capacity.
      // Health score: count of error-severity host_events in the last 5 min.
      // Surfaced so the admin UI can highlight unhealthy hosts (red badge)
      // before they accumulate enough failures to need draining. The 5-min
      // window matches the host-lost threshold — anything older is either
      // stale or already actioned by the failover path.
      db.execute(sql`
        SELECT h.id, h.region, h.zone, h.family, h.state, h.public_ip, h.last_heartbeat, h.agent_version,
               h.cpu_total, h.cpu_allocated, h.ram_total_mb, h.ram_allocated_mb,
               h.disk_total_gb, h.disk_allocated_gb,
               (h.metadata->>'cpu_used_pct')::float AS cpu_used_pct,
               (h.metadata->>'load1')::float AS load1,
               COALESCE((SELECT count(*)::int FROM host_events e
                          WHERE e.host_id = h.id
                            AND e.severity = 'error'
                            AND e.ts > NOW() - INTERVAL '5 minutes'), 0) AS error_count_5m
          FROM hosts h
         WHERE h.state != 'lost'
         ORDER BY h.ram_allocated_mb::float / NULLIF(h.ram_total_mb, 0) DESC NULLS LAST
      `),
      db.execute(sql`
        SELECT state, count(*)::int AS n
          FROM sandboxes
         WHERE deleted_at IS NULL
           AND org_id != 'org_pool_warm_internal'
         GROUP BY state
      `),
      // No-capacity rejections in the last hour — emitted by /v1/sandboxes
      // when the scheduler returns no placement.
      db.execute(sql`
        SELECT created_at, org_id, resource_id, ip
          FROM audit_events
         WHERE action = 'sandbox.create.no_capacity'
           AND created_at > NOW() - INTERVAL '1 hour'
         ORDER BY created_at DESC
         LIMIT 50
      `),
      // Hourly histogram of created sandboxes — last 24 h, includes the
      // current bucket. Excludes pool VMs (which would dwarf real activity).
      db.execute(sql`
        SELECT date_trunc('hour', created_at) AS hour, count(*)::int AS n
          FROM sandboxes
         WHERE org_id != 'org_pool_warm_internal'
           AND created_at > NOW() - INTERVAL '24 hours'
         GROUP BY 1
         ORDER BY 1
      `),
      // Warm-pool fill rate.
      db.execute(sql`
        SELECT count(*)::int AS n
          FROM sandboxes
         WHERE org_id = 'org_pool_warm_internal'
           AND deleted_at IS NULL
           AND state = 'running'
      `),
    ]);

    // Attach the PUBLIC region (eu-west) alongside the raw datacenter code
    // (fr-par / waw-3) so the admin shows "which region is this" at a glance —
    // the DC code alone wasn't obviously a region. family is the CPU-compat
    // group (e.g. intel-haswell-fr-par) now selected by the query above.
    const hosts = (hostRows as any[]).map((h) => ({ ...h, publicRegion: publicRegionForDatacenter(h.region) }));
    const cpu_total          = hosts.reduce((a, h) => a + (h.cpu_total ?? 0), 0);
    const cpu_allocated      = hosts.reduce((a, h) => a + (h.cpu_allocated ?? 0), 0);
    const ram_total_mb       = hosts.reduce((a, h) => a + (h.ram_total_mb ?? 0), 0);
    const ram_allocated_mb   = hosts.reduce((a, h) => a + (h.ram_allocated_mb ?? 0), 0);
    const disk_total_gb      = hosts.reduce((a, h) => a + (h.disk_total_gb ?? 0), 0);
    const disk_allocated_gb  = hosts.reduce((a, h) => a + (h.disk_allocated_gb ?? 0), 0);
    const hosts_ready        = hosts.filter(h => h.state === 'ready').length;

    const stats: Record<string, number> = {};
    for (const r of statsRows as any[]) stats[r.state] = r.n;
    const running_sbx = stats.running ?? 0;

    const cpu_pct = cpu_total ? Math.round(100 * cpu_allocated / cpu_total) : 0;
    const ram_pct = ram_total_mb ? Math.round(100 * ram_allocated_mb / ram_total_mb) : 0;

    // Actual host-side CPU% (from /proc/stat in the heartbeat). Averaged across
    // hosts that have reported it (older agents have NULL). This is the only
    // signal that distinguishes "sold a lot of tickets" (cpu_pct above) from
    // "passengers are actually flying". Without it, the recommendation logic
    // below can't fire on real-CPU saturation, only on declared-vCPU.
    const realCpuVals = hosts.map(h => h.cpu_used_pct).filter(v => typeof v === 'number');
    const cpu_used_pct_avg = realCpuVals.length
      ? Math.round(realCpuVals.reduce((a, v) => a + v, 0) / realCpuVals.length)
      : null;
    const cpu_used_pct_max = realCpuVals.length ? Math.max(...realCpuVals) : null;

    // Headroom: how many more "standard" 256MB-1c sandboxes fit cluster-wide
    // and per-host. Standard size is operator-tunable via env var.
    const std_ram_mb = parseInt(process.env.PT_STD_SANDBOX_RAM_MB ?? '256');
    const std_cpu    = parseInt(process.env.PT_STD_SANDBOX_CPU   ?? '1');
    const ramFree    = ram_total_mb - ram_allocated_mb;
    const cpuFree    = cpu_total - cpu_allocated;
    const headroom_std = Math.min(
      std_ram_mb > 0 ? Math.floor(ramFree / std_ram_mb) : 0,
      std_cpu    > 0 ? Math.floor(cpuFree / std_cpu)    : 0,
    );

    // Recommendation logic. Tunable thresholds, but a 50k-star repo isn't
    // going to want this configured — defaults match what operators expect.
    const noCapLastHour = (noCapRows as any[]).length;
    const noCapLast5Min = (noCapRows as any[]).filter(r =>
      Date.now() - new Date(r.created_at).getTime() < 5 * 60 * 1000).length;
    const busiestRamPct = hosts.reduce((m, h) => Math.max(m,
      h.ram_total_mb ? Math.round(100 * h.ram_allocated_mb / h.ram_total_mb) : 0), 0);
    let action: 'ok' | 'consider' | 'buy_now' = 'ok';
    let reason = 'cluster has room';
    if (noCapLast5Min > 0 || ram_pct > 90 || (hosts_ready > 0 && hosts.every(h =>
        h.ram_total_mb && (100 * h.ram_allocated_mb / h.ram_total_mb) > 85))) {
      action = 'buy_now';
      reason = noCapLast5Min > 0
        ? `${noCapLast5Min} schedule rejection(s) in the last 5 min`
        : `cluster RAM at ${ram_pct}% allocated, every host above 85%`;
    } else if (ram_pct > 70 || busiestRamPct > 80 || noCapLastHour > 0) {
      action = 'consider';
      reason = noCapLastHour > 0
        ? `${noCapLastHour} schedule rejection(s) in the last hour`
        : `busiest host at ${busiestRamPct}%, cluster at ${ram_pct}% RAM`;
    }

    return c.json({
      now: new Date().toISOString(),
      cluster: {
        hosts_total:        hosts.length,
        hosts_ready,
        cpu_total, cpu_allocated, cpu_pct,
        cpu_used_pct_avg, cpu_used_pct_max,
        ram_total_mb, ram_allocated_mb, ram_pct,
        disk_total_gb, disk_allocated_gb,
        running_sbx,
        warm_pool_current:  (poolRows as any[])[0]?.n ?? 0,
        headroom_std,
        std_ram_mb, std_cpu,
      },
      hosts: camelizeAll(hosts),
      recent_no_capacity: camelizeAll(noCapRows as any[]),
      hourly_created: (hourlyRows as any[]).map(r => ({ hour: r.hour, n: r.n })),
      recommendation: { action, reason },
    });
  })

  // Stuck / hung host-commands — anything `pending` or `in_progress` for too
  // long is usually a sign of a host-agent hiccup. Two minutes is the
  // poll interval × a couple of failed attempts. Operator can clear by hand.
  .get('/stuck.json', async (c) => {
    const rows = await db.execute(sql`
      SELECT * FROM host_commands
       WHERE status IN ('pending', 'in_progress')
         AND created_at < NOW() - INTERVAL '2 minutes'
       ORDER BY created_at ASC
       LIMIT 100
    `);
    return c.json(camelizeAll(rows as any[]));
  })

  // Top orgs by recent activity — most-active first. Useful for tracing
  // a sudden capacity spike back to one tenant.
  .get('/top-orgs.json', async (c) => {
    const rows = await db.execute(sql`
      SELECT s.org_id,
             COUNT(*)            FILTER (WHERE s.deleted_at IS NULL AND s.state = 'running') ::int AS running,
             COUNT(*)            FILTER (WHERE s.created_at > NOW() - INTERVAL '1 hour')      ::int AS created_1h,
             COUNT(*)            FILTER (WHERE s.created_at > NOW() - INTERVAL '24 hours')    ::int AS created_24h,
             COALESCE(SUM(CASE WHEN s.state = 'running' THEN s.ram_mb ELSE 0 END), 0)         ::bigint AS ram_mb_live
        FROM sandboxes s
       WHERE s.org_id != 'org_pool_warm_internal'
       GROUP BY s.org_id
       ORDER BY running DESC, created_24h DESC
       LIMIT 25
    `);
    return c.json(camelizeAll(rows as any[]));
  })

  // Cluster overview — one fetch returns everything the dashboard needs.
  // Sandbox list excludes warm-pool VMs (they're not actionable from the panel).
  // Cluster-wide stats DO include pool VMs so the dashboard tiles tell the truth.
  .get('/overview.json', async (c) => {
    const [hostRows, sbxRows, statsRows, tplRows, cmdRows] = await Promise.all([
      // Hide lost hosts (no heartbeat for >5 min, marked by the reconciler).
      // The dashboard should show the live cluster, not historical dev runs.
      // Opt-in via ?include_lost=true if anyone really wants to audit the graveyard.
      // Stable ordering: region, zone, then host id (immutable). Previously
      // ordered by last_heartbeat DESC which shuffled every refresh — each
      // host heartbeats at its own 5-s offset, so whichever ticked most
      // recently sorted first and the row order ping-ponged in the
      // dashboard every poll. last_heartbeat freshness is still visible
      // in each row's hb_age field; row position now stays put.
      (c.req.query('include_lost') === 'true'
        ? db.execute(sql`SELECT * FROM hosts ORDER BY region, zone, id`)
        : db.execute(sql`SELECT * FROM hosts WHERE state != 'lost' ORDER BY region, zone, id`)),
      db.execute(sql`
        SELECT * FROM sandboxes
         WHERE deleted_at IS NULL
           AND org_id != 'org_pool_warm_internal'
         ORDER BY created_at DESC LIMIT 200`),
      db.execute(sql`
        SELECT state, count(*)::int AS n FROM sandboxes
         WHERE deleted_at IS NULL
         GROUP BY state`),
      // Exclude build_logs — multi-KB blob each, ~60 KiB total wasted on a
      // 50-row list view that doesn't render it. /v1/templates does the same.
      db.execute(sql`SELECT id, org_id, name, version, region, kernel_path, rootfs_path,
                            default_cpu, default_ram_mb, default_disk_gb, state, content_hash,
                            image, entrypoint, ready_cmd, build_spec, created_at
                       FROM templates ORDER BY created_at DESC LIMIT 50`),
      db.execute(sql`SELECT * FROM host_commands ORDER BY created_at DESC LIMIT 50`),
    ]);
    const stats: Record<string, number> = {};
    for (const r of statsRows as any[]) stats[r.state] = r.n;
    return c.json({
      hosts:     camelizeAll(hostRows as any[]),
      sandboxes: camelizeAll(sbxRows as any[]),
      templates: camelizeAll(tplRows as any[]),
      commands:  camelizeAll(cmdRows as any[]),
      stats,
      now: new Date().toISOString(),
    });
  })

  // List orgs with their feature flags + active sandbox count. Lets the
  // operator see at a glance who has GPU access (or any future flag) and
  // who's actively using capacity. Reads from bauth_organization
  // (the legacy `orgs` table was dropped in migrations/bauth_cutover.sql).
  // Feature flags live in bauth_organization.metadata jsonb.
  .get('/orgs.json', async (c) => {
    const rows = await db.execute(sql`
      SELECT o.id, o.name, o.slug,
             COALESCE((o.metadata->>'gpuEnabled')::boolean, false) AS gpu_enabled,
             o.created_at,
             COALESCE(s.active, 0)::int AS active_sandboxes,
             COALESCE(s.gpus_in_use, 0)::int AS gpus_in_use
        FROM bauth_organization o
   LEFT JOIN (
              SELECT org_id,
                     COUNT(*) FILTER (WHERE deleted_at IS NULL AND state NOT IN ('stopped','archived','failed-start','deleted')) AS active,
                     COALESCE(SUM(CASE WHEN deleted_at IS NULL AND state NOT IN ('stopped','archived','failed-start','deleted') THEN gpus ELSE 0 END), 0) AS gpus_in_use
                FROM sandboxes
               GROUP BY org_id
             ) s ON s.org_id = o.id
       WHERE o.id != 'org_pool_warm_internal'
       ORDER BY active DESC NULLS LAST, o.created_at DESC
       LIMIT 200
    `);
    return c.json(camelizeAll(rows as any[]));
  })

  // GPU feature toggle. Stored in bauth_organization.metadata.gpuEnabled
  // (jsonb merge so other future flags can coexist).
  //   POST /internal/admin/orgs/:id/gpu-enabled  {"enabled": true|false}
  .post('/orgs/:id/gpu-enabled', async (c) => {
    const id = c.req.param('id');
    let body: any;
    try { body = await c.req.json(); }
    catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (typeof body?.enabled !== 'boolean') {
      return c.json({ error: 'body must be {"enabled": true|false}' }, 400);
    }
    const r = await db.execute(sql`
      UPDATE bauth_organization
         SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('gpuEnabled', ${body.enabled})
       WHERE id = ${id}
   RETURNING id, name,
             COALESCE((metadata->>'gpuEnabled')::boolean, false) AS gpu_enabled
    `);
    const row = (r as any[])[0];
    if (!row) return c.json({ error: 'org not found', org_id: id }, 404);
    // Audit so we can trace who flipped it and when.
    const auth = c.get('auth');
    await auditRaw({
      orgId: id, apiKeyId: auth?.apiKeyId ?? null,
      action: 'org.gpu_enabled_set', resourceType: 'org', resourceId: id,
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: { enabled: body.enabled, actor_role: auth?.role ?? 'unknown' },
    }, { sync: true });
    return c.json({ ok: true, org: camelize(row) });
  })

  // ── Runtime config + feature flags (src/config.ts) ─────────────────────────
  // GET every key with its effective value, default, source (db|default), bounds.
  .get('/config.json', (c) => c.json({ config: effectiveConfig() }))

  // PUT /internal/admin/config/:key  {"value": <number|boolean|string>}
  // Validated against the registry (type + bounds); unknown keys / out-of-bounds
  // values are rejected 400. Audited (records old → new). Applies fleet-wide
  // within the config refresh interval (~20s); the writing instance is instant.
  .put('/config/:key', async (c) => {
    const key = c.req.param('key');
    let body: any;
    try { body = await c.req.json(); }
    catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body || !('value' in body)) {
      return c.json({ error: 'body must be {"value": <number|boolean|string>}' }, 400);
    }
    const auth = c.get('auth');
    try {
      const { old, value } = await setConfig(key, body.value, auth?.apiKeyId ?? auth?.role ?? 'admin');
      await auditRaw({
        orgId: null, apiKeyId: auth?.apiKeyId ?? null,
        action: 'config.set', resourceType: 'config', resourceId: key,
        actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
        metadata: { old, new: value, actor_role: auth?.role ?? 'unknown' },
      }, { sync: true });
      return c.json({ ok: true, key, old, value });
    } catch (e: any) {
      return c.json({ error: e?.message ?? 'invalid value' }, 400);
    }
  })

  // DELETE /internal/admin/config/:key — revert a key to its code default.
  .delete('/config/:key', async (c) => {
    const key = c.req.param('key');
    const auth = c.get('auth');
    try {
      await resetConfig(key, auth?.apiKeyId ?? auth?.role ?? 'admin');
      await auditRaw({
        orgId: null, apiKeyId: auth?.apiKeyId ?? null,
        action: 'config.reset', resourceType: 'config', resourceId: key,
        actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
        metadata: { actor_role: auth?.role ?? 'unknown' },
      }, { sync: true });
      return c.json({ ok: true, key, reverted_to_default: true });
    } catch (e: any) {
      return c.json({ error: e?.message ?? 'invalid key' }, 400);
    }
  })

  // Cluster topology — single payload the admin dashboard's "topology" tab
  // renders. Aggregates three things into one shape so the panel does one
  // fetch per refresh and never sees a partial view:
  //   - every host with its current load + last templatePresence snapshot
  //   - every non-deprecated template (id, name, manifest_s3_key, etc.)
  //   - recent template/sandbox lifecycle events for the activity strip
  //     (build_from_image complete, sandbox.create failed-start, etc.)
  //
  // No new persistence — pulls from existing rows. Presence comes from
  // hosts.metadata.templatePresence which the heartbeat handler stamps.
  // Templates outer-joined with their presence-by-host so the matrix is
  // "ready to render" with one map lookup per (host, template) cell.
  .get('/topology.json', async (c) => {
    const hostRows = await db.execute(sql`
      SELECT id, region, zone, public_ip, internal_ip, state,
             cpu_total, cpu_allocated, ram_total_mb, ram_allocated_mb,
             disk_total_gb, disk_allocated_gb, gpu_total, gpu_allocated,
             agent_version, last_heartbeat, metadata,
             EXTRACT(EPOCH FROM (now() - last_heartbeat))::int AS hb_age_s,
             (SELECT count(*)::int FROM sandboxes
                WHERE host_id = hosts.id
                  AND deleted_at IS NULL
                  AND state NOT IN ('deleted','archived')) AS sandbox_count
        FROM hosts
       WHERE state IN ('ready','draining','quarantined','lost','installing','verifying')
       ORDER BY region, zone, public_ip
    `);

    // Templates with per-template usage stats so the dashboard can sort by
    // "most-used" and surface "deletable orphans". live_sbx = active sandboxes
    // (excludes archived/deleted/failed-start). total_sbx = lifetime including
    // soft-deleted — useful for "kortix-computer 0.8.44 had 5618 sandboxes ever
    // but 0 today" deprecation context.
    const tplRows = await db.execute(sql`
      SELECT t.id, t.org_id, t.name, t.version, t.region, t.state, t.host_id, t.image,
             t.rootfs_path, t.manifest_s3_key, t.manifest_sha256,
             t.chunk_size, t.total_size_bytes, t.chunk_count, t.created_at,
             (SELECT count(*)::int FROM sandboxes s
                WHERE s.template_id = t.id AND s.deleted_at IS NULL
                  AND s.state IN ('running','provisioning','stopped','paused')) AS live_sbx,
             (SELECT count(*)::int FROM sandboxes s WHERE s.template_id = t.id) AS total_sbx,
             (SELECT max(s.created_at) FROM sandboxes s WHERE s.template_id = t.id) AS last_used_at
        FROM templates t
       WHERE t.state IN ('ready','building')
       ORDER BY (t.org_id IS NULL) DESC, t.name, t.created_at DESC
    `);

    // Activity strip: last 25 interesting host_commands. Filtered to the
    // ops the dashboard surfaces — templates + sandbox lifecycle.
    const actRows = await db.execute(sql`
      SELECT id, host_id, sandbox_id, op, status, error_message,
             created_at, finished_at,
             COALESCE(result->>'templateId', payload->>'templateId') AS template_id
        FROM host_commands
       WHERE op IN ('template.build_from_image','template.build_from_spec',
                    'sandbox.create','sandbox.restore_clone')
         AND created_at > now() - INTERVAL '6 hours'
       ORDER BY created_at DESC
       LIMIT 25
    `);

    return c.json({
      hosts:     camelizeAll(hostRows as any[]),
      templates: camelizeAll(tplRows  as any[]),
      activity:  camelizeAll(actRows  as any[]),
      // S3 storage-layer summary: chunk count and bytes are aggregated from
      // each host's reported casChunksCount (their LOCAL cache, not S3
      // itself — but S3 contains the union of everything that's ever been
      // uploaded, which is hard to count without listing the bucket).
      // For now: report (max-across-hosts) as a lower bound on S3 fanout.
      s3: {
        endpoint: process.env.PT_S3_ENDPOINT ?? null,
        bucket:   process.env.PT_S3_BUCKET   ?? null,
        prefix:   process.env.PT_S3_PREFIX   ?? null,
        region:   process.env.PT_S3_REGION   ?? null,
      },
      now: new Date().toISOString(),
    });
  })

  // POST /internal/admin/templates/:id/chunkify — migrate a legacy template
  // to chunked CAS without rebuilding from the source image. Runs against the
  // host that currently holds rootfs.ext4 locally (either templates.host_id
  // if the build pinned, or any host whose templatePresence heartbeat shows
  // hasRootfs=true for this template).
  //
  // The host-agent's template.chunkify op reads the existing file, chunks +
  // SHA-256-uploads to S3, returns the manifest fields. Bun's existing
  // hosts.ts complete-handler picks up the manifest fields from the result
  // payload (same code path the build endpoint uses) and writes them onto
  // the templates row + clears host_id. Result: legacy template becomes
  // any-host-spawnable with zero rebuild.
  .post('/templates/:id/chunkify', async (c) => {
    const id = c.req.param('id');
    const { templates } = await import('../db/schema');
    const { eq } = await import('drizzle-orm');
    const { enqueueHostCommand } = await import('../hostCommandPolicy');
    // `?force=1` re-chunks an already-chunked template — needed after we
    // patch the rootfs on a build host and want every other host to pull
    // the new bytes from S3 on next materialize. Without force, refuses
    // re-chunk so a sleepy operator doesn't blow away a working manifest.
    const force = c.req.query('force') === '1';

    const [tpl] = await db.select().from(templates).where(eq(templates.id, id)).limit(1);
    if (!tpl)                    return c.json({ error: 'template not found' }, 404);
    if (tpl.state !== 'ready')   return c.json({ error: `template not ready (state=${tpl.state})` }, 409);
    if (tpl.manifestS3Key && !force) {
      return c.json({ error: 'already chunked — pass ?force=1 to re-chunk (e.g. after a rootfs patch)', manifestS3Key: tpl.manifestS3Key }, 409);
    }

    // Pick a host that actually holds the file. Try the build-host pin first;
    // fall back to any host whose latest templatePresence reports hasRootfs.
    let targetHostId = tpl.hostId ?? null;
    if (!targetHostId) {
      const dirName = (tpl.rootfsPath || '').split('/').slice(-2, -1)[0] || '';
      if (!dirName) return c.json({ error: 'could not derive template dir from rootfsPath' }, 400);
      const hostList = await db.execute(sql`
        SELECT id, metadata FROM hosts
         WHERE state = 'ready'
           AND last_heartbeat > now() - INTERVAL '60 seconds'
      `) as any[];
      for (const h of hostList) {
        const presence = (h.metadata as any)?.templatePresence;
        const entries = (presence?.templates as any[]) ?? [];
        if (entries.some(e => e.name === dirName && e.hasRootfs)) {
          targetHostId = h.id;
          break;
        }
      }
    }
    if (!targetHostId) {
      return c.json({ error: 'no host currently holds this template locally — heartbeat presence empty' }, 503);
    }

    await enqueueHostCommand({
      hostId: targetHostId,
      sandboxId: null,
      op: 'template.chunkify',
      payload: { templateId: tpl.id, rootfsPath: tpl.rootfsPath },
    });

    return c.json({
      id: tpl.id,
      name: tpl.name,
      host_id: targetHostId,
      message: 'chunkify queued — poll GET /v1/templates/' + tpl.id + ' for manifestS3Key',
    }, 202);
  })

  // GET /internal/admin/hosts/:id/events — per-host timeline of failures,
  // reaps, disk-pressure archives, etc. Lightweight (one indexed SELECT).
  // Operator hits this when investigating a host they suspect is bad.
  // Filters: ?kind=cmd_failed&severity=error&limit=50&since=2h
  .get('/hosts/:id/events', async (c) => {
    const id      = c.req.param('id');
    const limit   = Math.min(parseInt(c.req.query('limit') ?? '50'), 500);
    const kind    = c.req.query('kind');     // optional
    const sevFlt  = c.req.query('severity'); // optional
    const sinceHr = parseFloat(c.req.query('since_hours') ?? '24');
    const rows = await db.execute(sql`
      SELECT id, ts, host_id, sandbox_id, kind, severity, message, context
        FROM host_events
       WHERE host_id = ${id}
         AND ts > NOW() - (${sinceHr} || ' hours')::interval
         ${kind   ? sql`AND kind     = ${kind}`   : sql``}
         ${sevFlt ? sql`AND severity = ${sevFlt}` : sql``}
       ORDER BY ts DESC
       LIMIT ${limit}
    `);
    return c.json(rows);
  })
  // GET /internal/admin/sandboxes/:id/events — per-sandbox timeline.
  // Useful for "why did this sandbox fail" investigations — joins the
  // failed_start + invm_unreachable + phantom_reaped events in one place.
  .get('/sandboxes/:id/events', async (c) => {
    const id = c.req.param('id');
    const rows = await db.execute(sql`
      SELECT id, ts, host_id, sandbox_id, kind, severity, message, context
        FROM host_events
       WHERE sandbox_id = ${id}
       ORDER BY ts DESC
       LIMIT 200
    `);
    return c.json(rows);
  })
  // GET /internal/admin/events — fleet-wide event search. Same filters as
  // per-host, plus host_id and severity. Use this for "what's broken right
  // now across the fleet" dashboards or alerting probes.
  .get('/events', async (c) => {
    const limit   = Math.min(parseInt(c.req.query('limit') ?? '100'), 1000);
    const kind    = c.req.query('kind');
    const sevFlt  = c.req.query('severity');
    const hostFlt = c.req.query('host_id');
    const sinceHr = parseFloat(c.req.query('since_hours') ?? '24');
    const rows = await db.execute(sql`
      SELECT id, ts, host_id, sandbox_id, kind, severity, message, context
        FROM host_events
       WHERE ts > NOW() - (${sinceHr} || ' hours')::interval
         ${kind    ? sql`AND kind     = ${kind}`    : sql``}
         ${sevFlt  ? sql`AND severity = ${sevFlt}`  : sql``}
         ${hostFlt ? sql`AND host_id  = ${hostFlt}` : sql``}
       ORDER BY ts DESC
       LIMIT ${limit}
    `);
    return c.json(rows);
  });
