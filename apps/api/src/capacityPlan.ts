// THE CAPACITY PLAN: how much compute this region must own, from what its orgs
// are allowed and what they use, against what it has.
//
// WHY. Prod 2026-11-02: three orgs had an unlimited aggregate pool. One spilled
// 1.3 TB of CI runners onto the shared eu-west fleet, the fleet's 7-day peak
// (2801 GB) passed what it could place (~2780 GB), and every 12 GB create of
// another org was refused for four hours. Nothing tied the limits orgs were
// sold to the hosts that existed, and nothing said "buy a host".
//
// THE MODEL, per region (org pools are enforced per region: poolViolation and
// sandbox_spawn_admit_pool count this region's sandboxes table):
//
//   supply    per host pool: ready, uncordoned hosts × the allocation ratios the
//             scheduler places with (ram_alloc_ratio[_by_pool], cpu_alloc_ratio[_by_pool]).
//   demand    capacity_samples (capacitySampler.ts, every 5 min): what each org
//             had allocated, per pool. Each org's sample is scaled down to its
//             CURRENT cap (an org cannot use more than its pool any more), so the
//             forecast assumes the limits that are in force today.
//   required  per pool: capped 7-day peak × (1 + growth margin).
//   buy       hosts of the pool's own shape to cover required − supply.
//   spare     whether the pool still holds its capped peak with one host gone
//             (N+1). Reported as information, never as "buy": until 2026-11-09
//             the spare host was added to `required`, so every one-host pool
//             (us-east at 6% allocated) said "buy hosts" on every admin tab and
//             in alert-cron, forever, and the real signal drowned in it.
//   committed the sum of every active org's cap, against the region's supply:
//             the overbooking ratio. Overbooking is deliberate (orgs do not all
//             peak at once); the planner buys for measured use, and shows how
//             far the sold limits run past the hardware.
//
// computeCapacityPlan is pure (unit-tested without a database); loadCapacityPlan
// reads its inputs. The leader stores the result in region_state
// 'capacity.plan' every 5 minutes for alert-cron and the admin page.

type Res = { cpu: number; ramMb: number; diskGb: number };

export type PlanHost = {
  region: string; pool: string; ready: boolean;
  cpuTotal: number; ramTotalMb: number; diskTotalGb: number;
  cpuAllocated: number; ramAllocatedMb: number; diskAllocatedGb: number;
  /** hosts.gpu_total: a GPU host's RAM ratio is at most 1 (ramRatioFor). Absent reads as 0. */
  gpuTotal?: number;
};
export type PlanSample = { ts: string; region: string; pool: string; orgId: string; cpu: number; ramMb: number; diskGb: number };
export type PlanOrg = {
  orgId: string; name: string | null; tier: string | null; cap: Res; denials1h: number;
  /** Archived (org_tombstones): its past use still counts as demand, but it holds no limit and is not listed. */
  archived?: boolean;
};
type PlanParams = {
  windowDays: number;          // the demand window (7)
  growthMargin: number;        // 0.25 = buy for 125% of the capped peak
  leadDays: number;            // buy when the trend fills the pool within this many days
  criticalPct: number;         // allocated now at this % of supply = critical
  nearCapPct: number;          // an org whose peak reaches this % of its cap is near it
  suggestHeadroom: number;     // suggested cap = peak × this, rounded up
  fleetSharePct: number;       // limits.org_max_fleet_share_pct: no org above this share of the region
  // The RAM ratio placement sells a host at (scheduler.ts ramAllocRatioFor): at most 1 on a GPU host.
  ramRatioFor: (pool: string, gpuTotal?: number | null) => number;
  // The CPU ratio placement sells a host of `pool` at (scheduler.ts cpuAllocRatioFor).
  cpuRatioFor: (pool: string) => number;
};

type PoolPlan = {
  region: string; pool: string; hosts: number;
  host_shape: Res | null;              // the pool's most common host
  supply: Res;                         // allocatable, ratios applied
  allocated_now: Res;                  // hosts' live allocation
  demand: { now: Res; p95: Res; peak: Res; peak_uncapped: Res; samples: number };
  required: Res;
  hosts_to_buy: number;
  /** With its largest host gone, supply is below the capped 7-day peak (no N+1 spare). */
  no_spare_host: boolean;
  days_to_full: number | null;
  utilization_now_pct: number;         // max of CPU and RAM, allocated_now / supply
  status: 'ok' | 'buy' | 'critical' | 'no_data';
  reason: string;
};
type OrgPlan = {
  org_id: string; name: string | null; tier: string | null;
  cap: Res;                            // the pool ENFORCED: min(configured, share ceiling)
  configured_cap: Res;                 // its tier / override
  share_ceiling: Res;                  // fleetSharePct of the region, never below one host
  clamped: boolean;                    // the share ceiling, not the tier, binds
  now: Res; p95: Res; peak: Res;
  peak_cap_pct: number;                // max over CPU/RAM/disk of peak / enforced cap
  near_cap: boolean;
  suggested_cap: Res;
  denials_1h: number;
};
type PlanFinding = { severity: 'info' | 'warning' | 'critical'; key: string; message: string };
export type CapacityPlan = {
  region: string;
  generated_at: string;
  window_days: number;
  params: { growth_margin: number; lead_days: number; critical_pct: number; near_cap_pct: number };
  pools: PoolPlan[];
  orgs: OrgPlan[];
  committed: Res;                      // Σ caps of orgs active in the window
  supply: Res;                         // Σ pool supply
  overbooking: { cpu: number; ram: number };  // committed / supply
  buy: { hosts: number; summary: string };
  status: 'ok' | 'buy' | 'critical' | 'no_data';
  /** What an operator must know, worst first: hosts to buy, overbooking, clamped orgs. */
  findings: PlanFinding[];
  /** The pool a NEW org gets (no tier yet): the global default, held to the share ceiling. */
  signup_pool: Res;
};

export const DEFAULT_PLAN_PARAMS: Omit<PlanParams, 'ramRatioFor' | 'cpuRatioFor'> = {
  windowDays: 7, growthMargin: 0.25, leadDays: 14, criticalPct: 90, nearCapPct: 80, suggestHeadroom: 1.35, fleetSharePct: 40,
};

const ZERO: Res = { cpu: 0, ramMb: 0, diskGb: 0 };
const add = (a: Res, b: Res): Res => ({ cpu: a.cpu + b.cpu, ramMb: a.ramMb + b.ramMb, diskGb: a.diskGb + b.diskGb });
const roundUp = (n: number, step: number) => Math.max(step, Math.ceil(n / step) * step);
const pctOf = (v: number, of: number) => (of > 0 ? Math.round((1000 * v) / of) / 10 : 0);

/** The p-th percentile (nearest rank) of xs; 0 for none. */
export function percentile(xs: number[], p: number): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

/** Least-squares slope of ys over xs (per unit of x); null with fewer than 3 points. */
export function slope(xs: number[], ys: number[]): number | null {
  const n = xs.length;
  if (n < 3) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
  return den === 0 ? null : num / den;
}

const r0 = (r: Res): Res => ({ cpu: Math.round(r.cpu), ramMb: Math.round(r.ramMb), diskGb: Math.round(r.diskGb) });
const seriesStats = (raw: Res[]): { now: Res; p95: Res; peak: Res } => statsOf(raw.map(r0));
const statsOf = (series: Res[]): { now: Res; p95: Res; peak: Res } => ({
  now: series.length ? series[series.length - 1] : ZERO,
  p95: { cpu: percentile(series.map((s) => s.cpu), 95), ramMb: percentile(series.map((s) => s.ramMb), 95), diskGb: percentile(series.map((s) => s.diskGb), 95) },
  peak: {
    cpu: Math.max(0, ...series.map((s) => s.cpu)),
    ramMb: Math.max(0, ...series.map((s) => s.ramMb)),
    diskGb: Math.max(0, ...series.map((s) => s.diskGb)),
  },
});

function modeShape(hosts: PlanHost[]): Res | null {
  const counts = new Map<string, { n: number; r: Res }>();
  for (const h of hosts) {
    const r = { cpu: h.cpuTotal, ramMb: h.ramTotalMb, diskGb: h.diskTotalGb };
    const k = `${r.cpu}/${r.ramMb}/${r.diskGb}`;
    const e = counts.get(k) ?? { n: 0, r };
    e.n++; counts.set(k, e);
  }
  let best: { n: number; r: Res } | null = null;
  for (const e of counts.values()) if (!best || e.n > best.n) best = e;
  return best?.r ?? null;
}

export function computeCapacityPlan(input: {
  region: string; now: Date; hosts: PlanHost[]; samples: PlanSample[]; orgs: PlanOrg[]; params: PlanParams;
  signupPool?: Res;
}): CapacityPlan {
  const { region, now, hosts, samples, params: P } = input;
  // The region's placeable supply and the per-org share ceiling, exactly as
  // orgPool.ts enforces it: fleetSharePct of supply, never below one host.
  const ready0 = hosts.filter((h) => h.ready);
  const hostAlloc = ready0.map((h) => ({
    cpu: Math.floor(h.cpuTotal * P.cpuRatioFor(h.pool)), ramMb: Math.floor(h.ramTotalMb * P.ramRatioFor(h.pool, h.gpuTotal)), diskGb: h.diskTotalGb,
  }));
  const regionSupply = hostAlloc.reduce((a, h) => add(a, h), ZERO);
  const pct = Math.min(100, Math.max(1, P.fleetSharePct));
  const ceiling: Res = {
    cpu: Math.max(Math.floor((regionSupply.cpu * pct) / 100), ...hostAlloc.map((h) => h.cpu), 0),
    ramMb: Math.max(Math.floor((regionSupply.ramMb * pct) / 100), ...hostAlloc.map((h) => h.ramMb), 0),
    diskGb: Math.max(Math.floor((regionSupply.diskGb * pct) / 100), ...hostAlloc.map((h) => h.diskGb), 0),
  };
  // As orgPool.shareCeiling: a ceiling that is the whole region (one host) does not bind.
  const binds = { cpu: ceiling.cpu < regionSupply.cpu, ramMb: ceiling.ramMb < regionSupply.ramMb, diskGb: ceiling.diskGb < regionSupply.diskGb };
  const hasSupply = hostAlloc.length > 0;
  const enforced = (c: Res): Res => (hasSupply
    ? {
        cpu: binds.cpu ? Math.max(1, Math.min(c.cpu, ceiling.cpu)) : c.cpu,
        ramMb: binds.ramMb ? Math.max(1, Math.min(c.ramMb, ceiling.ramMb)) : c.ramMb,
        diskGb: binds.diskGb ? Math.max(1, Math.min(c.diskGb, ceiling.diskGb)) : c.diskGb,
      }
    : c);
  const orgs = input.orgs.map((o) => ({ ...o, configured: o.cap, cap: enforced(o.cap) }));
  const orgById = new Map(orgs.map((o) => [o.orgId, o]));
  const cutoff = now.getTime() - P.windowDays * 86_400_000;
  const live = samples.filter((s) => new Date(s.ts).getTime() >= cutoff);

  // Per org: its total across pools at every sample time (what its cap bounds).
  const byTs = new Map<string, PlanSample[]>();
  for (const s of live) {
    const k = new Date(s.ts).toISOString();
    (byTs.get(k) ?? byTs.set(k, []).get(k)!).push(s);
  }
  const times = [...byTs.keys()].sort();
  const orgSeries = new Map<string, Res[]>();
  // Capped demand per pool per time: each org's use scaled to fit its cap today.
  const poolSeries = new Map<string, { capped: Res[]; raw: Res[]; days: Map<string, number> }>();
  for (const t of times) {
    const rows = byTs.get(t)!;
    const orgTotal = new Map<string, Res>();
    for (const r of rows) orgTotal.set(r.orgId, add(orgTotal.get(r.orgId) ?? ZERO, r));
    for (const [org, tot] of orgTotal) (orgSeries.get(org) ?? orgSeries.set(org, []).get(org)!).push(tot);
    const perPoolCapped = new Map<string, Res>();
    const perPoolRaw = new Map<string, Res>();
    for (const r of rows) {
      const tot = orgTotal.get(r.orgId)!;
      const cap = orgById.get(r.orgId)?.cap;
      const f = (u: number, c: number | undefined) => (c && u > c ? c / u : 1);
      const scaled: Res = {
        cpu: r.cpu * f(tot.cpu, cap?.cpu),
        ramMb: r.ramMb * f(tot.ramMb, cap?.ramMb),
        diskGb: r.diskGb * f(tot.diskGb, cap?.diskGb),
      };
      perPoolCapped.set(r.pool, add(perPoolCapped.get(r.pool) ?? ZERO, scaled));
      perPoolRaw.set(r.pool, add(perPoolRaw.get(r.pool) ?? ZERO, r));
    }
    for (const [pool, v] of perPoolCapped) {
      const e = poolSeries.get(pool) ?? poolSeries.set(pool, { capped: [], raw: [], days: new Map() }).get(pool)!;
      e.capped.push(v);
      e.raw.push(perPoolRaw.get(pool)!);
      const day = t.slice(0, 10);
      e.days.set(day, Math.max(e.days.get(day) ?? 0, v.ramMb));
    }
  }

  const readyHosts = hosts.filter((h) => h.ready);
  const poolNames = [...new Set([...readyHosts.map((h) => h.pool), ...poolSeries.keys()])].sort();
  const pools: PoolPlan[] = poolNames.map((pool) => {
    const ph = readyHosts.filter((h) => h.pool === pool);
    const ramRatio = P.ramRatioFor(pool);
    const cpuRatio = P.cpuRatioFor(pool);
    // RAM supply at the ratio placement sells each host at: a GPU host's is at
    // most 1 (scheduler.ts, NO RAM OVERCOMMIT ON A GPU HOST). Summed per kind,
    // so a pool without GPU hosts is the same sum x ratio as before.
    const isGpu = (h: PlanHost) => (h.gpuTotal ?? 0) > 0;
    const cpuHostRam = ph.reduce((a, h) => a + (isGpu(h) ? 0 : h.ramTotalMb), 0);
    const gpuHostRam = ph.reduce((a, h) => a + (isGpu(h) ? h.ramTotalMb : 0), 0);
    const supply: Res = {
      cpu: Math.floor(ph.reduce((a, h) => a + h.cpuTotal, 0) * cpuRatio),
      ramMb: Math.floor(cpuHostRam * ramRatio + gpuHostRam * P.ramRatioFor(pool, 1)),
      diskGb: ph.reduce((a, h) => a + h.diskTotalGb, 0),
    };
    const allocated_now: Res = {
      cpu: ph.reduce((a, h) => a + h.cpuAllocated, 0),
      ramMb: ph.reduce((a, h) => a + h.ramAllocatedMb, 0),
      diskGb: ph.reduce((a, h) => a + h.diskAllocatedGb, 0),
    };
    // The host to buy is the pool's most common host without a GPU (what its
    // CPU demand needs); a pool of GPU hosts only buys its own shape, at its ratio.
    const cpuHosts = ph.filter((h) => !isGpu(h));
    const shape = modeShape(cpuHosts.length ? cpuHosts : ph);
    const unitRamRatio = cpuHosts.length || !ph.length ? ramRatio : P.ramRatioFor(pool, 1);
    const unit: Res | null = shape ? { cpu: Math.floor(shape.cpu * cpuRatio), ramMb: Math.floor(shape.ramMb * unitRamRatio), diskGb: shape.diskGb } : null;
    const ser = poolSeries.get(pool);
    const st = seriesStats(ser?.capped ?? []);
    const peakRaw = seriesStats(ser?.raw ?? []).peak;
    const m = 1 + P.growthMargin;
    const required: Res = {
      cpu: Math.ceil(st.peak.cpu * m),
      ramMb: Math.ceil(st.peak.ramMb * m),
      diskGb: Math.ceil(st.peak.diskGb * m),
    };
    const hosts_to_buy = unit && ser?.capped.length
      ? Math.max(0,
          unit.ramMb > 0 ? Math.ceil((required.ramMb - supply.ramMb) / unit.ramMb) : 0,
          unit.cpu > 0 ? Math.ceil((required.cpu - supply.cpu) / unit.cpu) : 0)
      : 0;
    // Trend of the daily capped RAM peak, in MB per day.
    const days = [...(ser?.days.entries() ?? [])].sort(([a], [b]) => a.localeCompare(b));
    const k = slope(days.map((_, i) => i), days.map(([, v]) => v));
    const lastPeak = days.length ? days[days.length - 1][1] : 0;
    const days_to_full = k && k > 0 && supply.ramMb > 0
      ? Math.max(0, Math.round(((supply.ramMb / m - lastPeak) / k) * 10) / 10)
      : null;
    const utilization_now_pct = Math.max(pctOf(allocated_now.ramMb, supply.ramMb), pctOf(allocated_now.cpu, supply.cpu));
    const gb = (mb: number) => Math.round(mb / 1024);
    const no_spare_host = Boolean(unit && ph.length && ser?.capped.length)
      && (supply.ramMb - unit!.ramMb < st.peak.ramMb || supply.cpu - unit!.cpu < st.peak.cpu);
    let status: PoolPlan['status'] = 'ok';
    let reason = `capped 7-day peak ${Math.round(st.peak.cpu)} vCPU · ${gb(st.peak.ramMb)} GB, with ${Math.round(P.growthMargin * 100)}% headroom ${required.cpu} vCPU · ${gb(required.ramMb)} GB, supply ${supply.cpu} vCPU · ${gb(supply.ramMb)} GB`;
    // CRITICAL IS NOW, NOT LAST WEEK. Allocation at the critical share of supply
    // right now is an emergency. A 7-day peak above today's supply is a reason to
    // buy (the shape of demand no longer fits), not a page: the peak may have
    // been placed on a host that has since been replaced (eu-west/fast, 11-03
    // peak on the old fast host, judged against the new 80 vCPU one).
    if (!ser?.capped.length) { status = 'no_data'; reason = 'no capacity samples yet'; }
    else if (utilization_now_pct >= P.criticalPct) {
      status = 'critical';
      reason = `allocated ${utilization_now_pct}% of supply now; ${reason}`;
    } else if (hosts_to_buy > 0 || (days_to_full !== null && days_to_full <= P.leadDays)) {
      status = 'buy';
      if (st.peak.ramMb > supply.ramMb || st.peak.cpu > supply.cpu) reason = `the 7-day peak passed supply; ${reason}`;
      else if (hosts_to_buy === 0 && days_to_full !== null) reason = `trend fills the pool in ${days_to_full} days; ${reason}`;
    }
    return {
      region, pool, hosts: ph.length, host_shape: shape, supply, allocated_now,
      demand: { now: st.now, p95: st.p95, peak: st.peak, peak_uncapped: peakRaw, samples: ser?.capped.length ?? 0 },
      required, hosts_to_buy, no_spare_host, days_to_full, utilization_now_pct, status, reason,
    };
  });

  // Every org seen in the window, plus every org with denials: its usage against its cap.
  // An archived org's samples stay in the demand above (that use was real), but
  // it holds no limit any more: not listed, and not in `committed`.
  const archived = new Set(orgs.filter((o) => o.archived).map((o) => o.orgId));
  const orgIds = new Set([...orgSeries.keys(), ...orgs.filter((o) => o.denials1h > 0).map((o) => o.orgId)].filter((id) => !archived.has(id)));
  const orgPlans: OrgPlan[] = [...orgIds].map((id) => {
    const o = orgById.get(id);
    const cap = o?.cap ?? ZERO;
    const configured = o?.configured ?? ZERO;
    const st = seriesStats(orgSeries.get(id) ?? []);
    const peak_cap_pct = Math.max(pctOf(st.peak.cpu, cap.cpu), pctOf(st.peak.ramMb, cap.ramMb), pctOf(st.peak.diskGb, cap.diskGb));
    return {
      org_id: id, name: o?.name ?? null, tier: o?.tier ?? null, cap, configured_cap: configured, share_ceiling: ceiling,
      clamped: hasSupply && ((binds.cpu && configured.cpu > ceiling.cpu) || (binds.ramMb && configured.ramMb > ceiling.ramMb) || (binds.diskGb && configured.diskGb > ceiling.diskGb)),
      now: st.now, p95: st.p95, peak: st.peak,
      peak_cap_pct, near_cap: peak_cap_pct >= P.nearCapPct,
      suggested_cap: {
        cpu: roundUp(st.peak.cpu * P.suggestHeadroom, 16),
        ramMb: roundUp(st.peak.ramMb * P.suggestHeadroom, 65536),
        diskGb: roundUp(st.peak.diskGb * P.suggestHeadroom, 500),
      },
      denials_1h: o?.denials1h ?? 0,
    };
  }).sort((a, b) => b.peak.ramMb - a.peak.ramMb || a.org_id.localeCompare(b.org_id));

  const committed = orgPlans.filter((o) => o.peak.ramMb > 0 || o.now.ramMb > 0).reduce((a, o) => add(a, o.cap), ZERO);
  const gbOf = (mb: number) => Math.round(mb / 1024);
  const supply = pools.reduce((a, p) => add(a, p.supply), ZERO);
  const buyPools = pools.filter((p) => p.hosts_to_buy > 0);
  const hostsToBuy = buyPools.reduce((a, p) => a + p.hosts_to_buy, 0);
  const shapeText = (r: Res | null) => (r ? `${r.cpu} vCPU / ${Math.round(r.ramMb / 1024)} GB RAM / ${r.diskGb} GB disk` : 'unknown shape');
  const summary = buyPools.length
    ? buyPools.map((p) => `${p.hosts_to_buy} × ${shapeText(p.host_shape)} for ${p.region}/${p.pool} (${p.reason})`).join('; ')
    : pools.some((p) => p.status === 'buy')
      ? pools.filter((p) => p.status === 'buy').map((p) => `${p.region}/${p.pool}: ${p.reason}`).join('; ')
      : 'no hosts to buy';
  const rank = { no_data: 0, ok: 1, buy: 2, critical: 3 } as const;
  const status = pools.reduce<CapacityPlan['status']>((s, p) => (rank[p.status] > rank[s] ? p.status : s), pools.length ? 'ok' : 'no_data');
  const findings: PlanFinding[] = [];
  for (const p of pools) {
    if (p.status === 'critical') findings.push({ severity: 'critical', key: `pool_critical:${p.pool}`, message: `${region}/${p.pool}: ${p.reason}. ${p.hosts_to_buy ? `Buy ${p.hosts_to_buy} host(s) now.` : ''}`.trim() });
    else if (p.status === 'buy') findings.push({ severity: 'warning', key: `pool_buy:${p.pool}`, message: `${region}/${p.pool}: buy ${p.hosts_to_buy || 1} host(s) — ${p.reason}` });
    if (p.no_spare_host && p.status !== 'critical') {
      findings.push({ severity: 'info', key: `no_spare:${p.pool}`, message: `${region}/${p.pool}: no spare host. With one of its ${p.hosts} host(s) down, supply is below the 7-day peak of ${gbOf(p.demand.peak.ramMb)} GB.` });
    }
  }
  const supplyAll = pools.reduce((a, p) => add(a, p.supply), ZERO);
  if (supplyAll.ramMb > 0 && committed.ramMb > supplyAll.ramMb) {
    findings.push({ severity: 'info', key: 'overbooked', message: `${region}: the pools of active orgs total ${gbOf(committed.ramMb)} GB RAM against ${gbOf(supplyAll.ramMb)} GB of supply (${Math.round((100 * committed.ramMb) / supplyAll.ramMb) / 100}×). Fine while use stays below supply; the buy check above watches the use.` });
  }
  for (const o of orgPlans.filter((x) => x.clamped)) {
    findings.push({ severity: 'info', key: `clamped:${o.org_id}`, message: `${o.name ?? o.org_id}: its ${o.tier ?? 'default'} pool (${o.configured_cap.cpu} vCPU / ${gbOf(o.configured_cap.ramMb)} GB) is above its ${pct}% share of ${region}; it is enforced at ${o.cap.cpu} vCPU / ${gbOf(o.cap.ramMb)} GB until the region grows.` });
  }
  for (const o of orgPlans.filter((x) => x.denials_1h > 0)) {
    findings.push({ severity: 'info', key: `capped:${o.org_id}`, message: `${o.name ?? o.org_id} hit its pool ${o.denials_1h} time(s) in the last hour (429 pool_exceeded): it capped out instead of taking the region.` });
  }
  const rankF = { critical: 0, warning: 1, info: 2 } as const;
  findings.sort((a, b) => rankF[a.severity] - rankF[b.severity]);
  return {
    region, generated_at: now.toISOString(), window_days: P.windowDays,
    params: { growth_margin: P.growthMargin, lead_days: P.leadDays, critical_pct: P.criticalPct, near_cap_pct: P.nearCapPct },
    pools, orgs: orgPlans, committed, supply,
    overbooking: {
      cpu: supply.cpu ? Math.round((100 * committed.cpu) / supply.cpu) / 100 : 0,
      ram: supply.ramMb ? Math.round((100 * committed.ramMb) / supply.ramMb) / 100 : 0,
    },
    buy: { hosts: hostsToBuy, summary },
    status,
    findings,
    signup_pool: enforced(input.signupPool ?? ZERO),
  };
}
