// Public status page — honest, automated, derived from signals we already
// collect (hosts, host_commands). No shallow "/health==200": the SLIs reflect
// what a user can actually DO — reach the API, spawn a sandbox, place work in
// each region — so a regional/partial failure can't hide behind aggregate
// green (the "sea of green dots" anti-pattern). Component status is sampled
// every 60s into status_samples; 90-day uptime is check-based and accrues from
// launch (we never backfill uptime we didn't measure).

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { capabilityLost } from './capabilityLoss';
import * as dbClient from './db/client';
import { db } from './db/client';
import { STATUS_DB_MAX } from './db/poolSize';
import { onRequestPool } from './db/lane';
import { requestScope } from './db/backgroundStatements';
import { isDatabaseUnavailableError } from './dbErrors';
import { sql } from 'drizzle-orm';
import { cfgNumber, K } from './config';
import { cpuAllocRatio, hostHealthGate, ramAllocRatioSql } from './scheduler';

export type Level = 'operational' | 'degraded' | 'partial_outage' | 'major_outage';
const RANK: Record<Level, number> = { operational: 0, degraded: 1, partial_outage: 2, major_outage: 3 };
const worst = (a: Level, b: Level): Level => (RANK[a] >= RANK[b] ? a : b);

type Component = { key: string; name: string; status: Level; detail: string };

const CREATE_OPS_SQL = sql`('sandbox.create','sandbox.restore_clone','sandbox.fork','sandbox.restore_from_backup')`;

// Live status from current truth. Order: API, provisioning, then one row per region.
// A host the compute component counts as KNOWN (so not ready means affected).
// An operator's drain — state 'draining' from the drain endpoint or the
// host-state route, for maintenance or a placement change — on a host that is
// still heartbeating is a decision, not damage: its sandboxes run, new ones go
// elsewhere. Counting it put "Degraded performance · some hosts affected" on the
// PUBLIC page for a routine drain (2026-10-30, the fast host drained for its
// slow creates). A draining host that stops heartbeating counts again (a host
// is down), and quarantined / lost always count: those are faults.
//
// A host still joining ('installing', then 'verifying' until its first self-test
// passes) is not fleet capacity yet, so it is not counted either. The installer
// creates the row as 'installing' at its first step and the host sits there through
// apt, the hypervisor build and its reboot (5-15 min), then in 'verifying' until the
// self-test boots a sandbox (a first template comes from object storage). Counted,
// every sample of a new host's install read "some hosts affected", and no operator
// state avoids it: the bootstrap register refuses every row state but these two.
// Only the first join puts a host in them (register keeps any later state), and
// the reconciler already expects no heartbeat from them (EXPECTS_HEARTBEAT).
export const COUNTED_HOST = sql`state NOT IN ('gone', 'installing', 'verifying')
  AND NOT (state = 'draining' AND last_heartbeat > now() - interval '60 seconds')`;

/** A host the scheduler would still place a sandbox on: ready, fresh heartbeat, room under the
 *  scheduler's own allocation ceilings, and hostHealthGate(). vCPU room is cpu_total × cpu_alloc_ratio,
 *  as the scheduler reserves it: prod us-east (cpu_alloc_ratio 1.5) had both hosts at or past 1:1
 *  (160/160 and 107/80 vCPU) on 2026-12-20 with 80 and 13 vCPU still placeable, and the raw
 *  cpu_total - cpu_allocated read "at capacity" (507 alerts since 2026-11-19). */
export const PLACEABLE_HOST = () => sql`state = 'ready' AND last_heartbeat > now() - interval '60 seconds'
  AND (cpu_total * ${cpuAllocRatio()}::float8 - cpu_allocated) > 0
  AND (ram_total_mb * ${ramAllocRatioSql()} - ram_allocated_mb) > 0
  AND (disk_total_gb - disk_allocated_gb) > 0
  AND ${hostHealthGate()}`;

/** What a sample saw beyond the public detail: the API probe's timings and the counted hosts
 *  that were not ready. Logged and alerted by the sampler, never served (the public page must not
 *  leak fleet inventory). */
export type StatusDiag = { apiMs?: number; apiRecheckMs?: number; notReady?: { id: string; state: string; heartbeatAgeS: number | null }[];
  computeFirst?: Fleet;
  /** A slow first probe's twin on the status page's own pool, sent beside the re-check: a request pool waiting
   *  for a connection is slow there and fast here; a stalled database or network is slow on both. */
  apiStatusPoolMs?: number;
  /** The largest event-loop delay since the previous sample (loopLagMonitor): a blocked loop delays every probe. */
  loopLagMs?: number;
  /** With db.stall_overflow on and the request pool slow or failing: a SELECT 1 sent the way a request's statement
   *  goes now (the stall overflow while the pool is stalled). The verdict follows it; apiMs stays the pool's. */
  apiServedMs?: number };

/** The API component from its liveness probe: degraded only when the probe AND one immediate re-check
 *  both take over API_SLOW_MS. One slow SELECT 1 followed by a fast one is a momentary stall (a pooled
 *  connection replaced after a lost reply), not elevated latency: 2026-11-12, -13 and -14 each turned
 *  the public day yellow on a single such minute. A sustained pool wait (2026-11-10, 42 minutes) is
 *  slow on both and stays degraded. The sampler still alerts on the first slow probe. */
export const API_SLOW_MS = 1000;
export function apiLatencyStatus(firstMs: number, recheckMs: number | null): { status: Level; detail: string } {
  if (firstMs <= API_SLOW_MS) return { status: 'operational', detail: 'operational' };
  if (recheckMs !== null && recheckMs <= API_SLOW_MS) return { status: 'operational', detail: 'operational' };
  return { status: 'degraded', detail: 'elevated latency' };
}

export type Fleet = { known: number; ready: number; placeable: number };

/** How long the sampler waits before it counts the fleet again when a counted host reads not ready. */
export const COMPUTE_RECHECK_MS = 15_000;

/** The fleet as a sample should report it. A counted host that reads not ready (state, or a heartbeat
 *  over 60 s old) is counted again after `recheckMs`, and the second count is the sample: prod
 *  2026-11-18 18:14:58, the first sample of a fresh control plane (prod deploy-cp swapped colours at
 *  18:14:37-18:14:57 during a host roll) read node-4 "ready hb 66s", one heartbeat late, and turned the
 *  public day yellow; the host was serving again within the minute. A host that is really down reads
 *  not ready again and the sample says so. `first` is the count before the re-check, when one ran. */
export async function settledFleet(count: () => Promise<Fleet>, recheckMs: number,
                                   sleep: (ms: number) => Promise<unknown> = (ms) => Bun.sleep(ms)): Promise<{ fleet: Fleet; first?: Fleet }> {
  const first = await count();
  if (first.ready >= first.known || recheckMs <= 0) return { fleet: first };
  await sleep(recheckMs);
  return { fleet: await count(), first };
}

/** A SELECT 1 sent the way a request's statement goes now (requestScope: the stall overflow while the request pool is
 *  stalled), in ms. Refused there too (53300: the pool stalled and no overflow room, or too many clients), users get
 *  503s that a retry may clear: slow, not an outage. null: it failed some other way, so the pool's verdict stands. */
export async function requestsPathMs(run: () => Promise<unknown> = () => requestScope.run(true, () => onRequestPool(() => db.execute(sql`SELECT 1`)))): Promise<number | null> {
  const t0 = performance.now();
  try {
    await run();
  } catch (e) {
    return isDatabaseUnavailableError(e) ? Math.max(performance.now() - t0, API_SLOW_MS + 1) : null;
  }
  return performance.now() - t0;
}

export async function computeComponents(diag?: StatusDiag, opts: { recheckMs?: number } = {}): Promise<Component[]> {
  // 1) Control plane + DB. If this query runs, both are up; latency is the
  //    only thing that degrades silently. (If the CP is down the page won't
  //    load at all — which is itself the honest signal.)
  //    The probe runs on the REQUEST pool (onRequestPool), the pool a user's
  //    statement waits for. The sampler is a leader loop, outside any request,
  //    so without it the default background lane (db.background_pool) took the
  //    probe: there it waited behind leader-loop statements no user waits for,
  //    and three such samples turned two public days yellow (db/lane.ts
  //    onRequestPool).
  let api: Level = 'operational';
  let apiDetail: string;
  try {
    const probe = async (): Promise<number> => {
      const t0 = performance.now();
      await onRequestPool(() => db.execute(sql`SELECT 1`));
      return performance.now() - t0;
    };
    const firstMs = await probe();
    let recheckMs: number | null = null;
    if (firstMs > API_SLOW_MS) {
      // Beside the re-check, the same SELECT 1 on the status page's own pool: diagnosis only, never the verdict.
      const twin = (async (): Promise<number | null> => {
        const t0 = performance.now();
        try { await statusDb().execute(sql`SELECT 1`); return performance.now() - t0; } catch { return null; }
      })();
      [recheckMs] = await Promise.all([probe(), twin.then((ms) => { if (diag && ms !== null) diag.apiStatusPoolMs = Math.round(ms); })]);
    }
    if (diag) { diag.apiMs = Math.round(firstMs); if (recheckMs !== null) diag.apiRecheckMs = Math.round(recheckMs); }
    ({ status: api, detail: apiDetail } = apiLatencyStatus(firstMs, recheckMs));
  } catch { api = 'major_outage'; apiDetail = 'unavailable'; }
  // db.stall_overflow on and the pool slow or failing: what a request's statement gets now. The probes above stay on the
  // request pool, outside any request, so their timings (the stall record, the alert lines) are the pool's and their
  // answers end its stall; this one goes the way a request goes and decides the public verdict.
  if (api !== 'operational' && (dbClient as { stallOverflowEnabled?: () => boolean }).stallOverflowEnabled?.() === true) {
    const served = await requestsPathMs();
    if (served !== null) {
      if (diag) diag.apiServedMs = Math.round(served);
      ({ status: api, detail: apiDetail } = apiLatencyStatus(served, null));
    }
  }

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
  // The SLI reads below run on the status page's own client (statusDb): the
  // provisioning count reads 15 minutes of host_commands with each command's
  // sandbox, and on prod 2026-11-04 12:57:19 one such read sat 5 s in
  // IO/DataFileRead on a request connection, three request statements queued
  // behind it. The liveness SELECT 1 above stays on the request pool: what it
  // measures is that pool.
  const countFleet = async (): Promise<Fleet> => {
    const f = ((await statusDb().execute(sql`
    SELECT count(*) FILTER (WHERE ${COUNTED_HOST})                                                    AS known,
           count(*) FILTER (WHERE state = 'ready' AND last_heartbeat > now() - interval '60 seconds')  AS ready,
           count(*) FILTER (WHERE ${PLACEABLE_HOST()}) AS placeable
      FROM hosts
  `)) as any[])[0];
    return { known: Number(f.known), ready: Number(f.ready), placeable: Number(f.placeable) };
  };
  const settled = await settledFleet(countFleet, opts.recheckMs ?? 0);
  if (diag && settled.first) diag.computeFirst = settled.first;
  const { known, ready, placeable } = settled.fleet;
  const anyPlaceable = placeable > 0;
  const compute = capacityStatus(known, ready, placeable);
  if (diag && ready < known) {
    diag.notReady = ((await statusDb().execute(sql`
      SELECT id, state, EXTRACT(EPOCH FROM now() - last_heartbeat)::int AS age
        FROM hosts
       WHERE ${COUNTED_HOST} AND NOT (state = 'ready' AND last_heartbeat > now() - interval '60 seconds')
       ORDER BY id LIMIT 20
    `)) as any[]).map((h) => ({ id: String(h.id), state: String(h.state), heartbeatAgeS: h.age == null ? null : Number(h.age) }));
  }

  // 3) Sandbox provisioning — the real "can users spawn" SLI: recent create-op
  //    success rate (with idle→capacity fallback). See provisioningStatus.
  // EXCLUDE internal seed-baker builders (org_pool_warm_internal): their
  // creates fail BY DESIGN whenever a capture condition can't be met (the
  // no-junk guarantee aborts them) and during template-generation rollovers.
  // Counting them painted a fake multi-day "major_outage" on the public page
  // (53% on 2026-06-11) while user-facing provisioning was 100% healthy.
  // The status list is HOST_COMMAND_TERMINAL_STATUSES (hostCommandStatus.ts),
  // spelled out because stallReadIndexes.int plans this statement from source.
  const prov = ((await statusDb().execute(sql`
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

/** One line per component that is not operational, with what the public detail leaves out. */
export function sampleFindings(components: Component[], diag: StatusDiag): { key: string; status: Level; line: string }[] {
  const out: { key: string; status: Level; line: string }[] = [];
  for (const c of components) {
    if (c.status === 'operational') continue;
    let why = c.detail;
    if (c.key === 'api' && diag.apiMs !== undefined) {
      why += ` (SELECT 1 ${diag.apiMs} ms${diag.apiRecheckMs !== undefined ? `, re-check ${diag.apiRecheckMs} ms` : ''}${apiCauseSuffix(diag)})`;
    }
    if (c.key === 'compute' && diag.notReady?.length) {
      why += ` (not ready: ${diag.notReady.map((h) => `${h.id} ${h.state} hb ${h.heartbeatAgeS ?? '?'}s`).join(', ')})`;
    }
    out.push({ key: c.key, status: c.status, line: `${c.key} ${c.status}: ${why}` });
  }
  return out;
}

/** ", status pool N ms, event loop lag N ms, requests' path N ms" for the fields a slow probe measured; "" when none. */
export function apiCauseSuffix(diag: StatusDiag): string {
  return (diag.apiStatusPoolMs !== undefined ? `, status pool ${diag.apiStatusPoolMs} ms` : '')
    + (diag.loopLagMs !== undefined ? `, event loop lag ${diag.loopLagMs} ms` : '')
    + (diag.apiServedMs !== undefined ? `, requests' path (stall overflow) ${diag.apiServedMs} ms` : '');
}

export function overall(components: Component[]): Level {
  return components.reduce<Level>((acc, c) => worst(acc, c.status), 'operational');
}

// Check-based 90-day uptime for one component. Each sample = 1 minute; weighted
// downtime = major×1 + partial×0.3 (degraded is shown but not counted), matching
// the Statuspage model. Days with no samples render gray (honest "no data").
async function getUptime(component: string, days = 90): Promise<{ uptime_pct: number | null; days: any[] }> {
  // 90 days of samples: a status-page read, on the status page's own client.
  const rows = (await statusDb().execute(sql`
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
// excluded for the same reason it is there. Median, not mean: one stuck
// command must not move the number. No counts: volume is inventory.
// "with volume": the same create or resume when a data volume (not a root
// disk) was mounted while it ran, so the two lines side by side show what a
// mount costs.
// The shared (general) fleet only: a dedicated pool is one tenant's own
// hosts, and its boots are paced by that tenant's own bursts. Prod 2026-11-03:
// one org's CI put 2,279 creates in 3 h on its one-host 16-core pool (13-25 at
// once, ~1.8 s each) and moved the page's create median 0.54 -> 1.29 s, while
// creates on the general fleet were 0.53 -> 0.56 s. The admin Metrics tab
// leaves dedicated pools out for the same reason (#2038). One host_commands scan feeds both (the CTE); a second scan
// would double the ~1.9 s this query takes on prod.
// The warm pool is left out with NOT EXISTS (an anti-join), never
// `sandbox_id NOT IN (SELECT id FROM sandboxes WHERE org_id = warm)`: once the
// warm pool's sandbox ids outgrow work_mem Postgres can no longer hash that
// subquery and rescans it for every command, and on prod 2026-11-04 the query
// stopped finishing inside the 30 s statement_timeout, so /status.json served
// `performance: null` and every prod deploy's smoke failed.
// host_commands is read ONCE, in a CTE of its own, and only the rows it returns
// meet the hosts and warm-pool filters (small CTEs, hash joins). With those
// filters inside the scan, the planner took the general-pool hosts for one row
// and read host_commands once PER HOST through cmd_host_status_idx (a bitmap
// heap scan each, every page of the table again for every host). On prod
// 2026-11-04 10:30 that ran into the 30 s timeout on every try. Read once, the
// same rows took 6.2 s (68.6k pages, a cold read under load).
const PERF_BUCKET_S = 3 * 3600;
const PERF_BUCKETS = (7 * 86_400) / PERF_BUCKET_S; // 56 × 3 h, all inside the 7-day purge window
const PERF_METRICS = [
  { key: 'create',        name: 'Create' },
  { key: 'create_volume', name: 'Create with volume' },
  { key: 'resume',        name: 'Resume' },
  { key: 'resume_volume', name: 'Resume with volume' },
  { key: 'stop',          name: 'Stop' },
] as const;
const VOLUME_METRICS = [
  { key: 'create', name: 'Create' },
  { key: 'fork',   name: 'Fork' },
] as const;

type PerfPoint = { t: string; median_s: number };
type PerfMetric = { key: string; name: string; median_s: number | null; series: PerfPoint[] };
type Performance = { from: string; bucket_hours: number; metrics: PerfMetric[] };
type Volumes = Performance & { dedup_ratio: number | null };

const r2 = (n: number) => Math.round(n * 100) / 100;

// Pure: rows of (metric, bucket|null, median) → payload. The bucket-less row is
// the 7-day median (GROUPING SETS), the rest are the graph.
export function buildPerformance(rows: any[], firstBucket: number, list: readonly { key: string; name: string }[] = PERF_METRICS): Performance {
  const metrics = list.map((m) => {
    const mine = rows.filter((r) => r.metric === m.key);
    const all = mine.find((r) => r.bucket == null);
    const series = mine.filter((r) => r.bucket != null)
      .map((r) => ({ b: Number(r.bucket), v: Number(r.median) }))
      .sort((a, b) => a.b - b.b)
      .map(({ b, v }) => ({ t: new Date(b * PERF_BUCKET_S * 1000).toISOString(), median_s: r2(v) }));
    return { ...m, median_s: all ? r2(Number(all.median)) : null, series };
  });
  return { from: new Date(firstBucket * PERF_BUCKET_S * 1000).toISOString(), bucket_hours: PERF_BUCKET_S / 3600, metrics };
}

/**
 * The status page's own database client. Its 7-day reads run here, never on
 * the request pool.
 *
 * postgres.js puts a new statement on a BUSY connection once every connection
 * in the pool is in use, so a slow statement on the request pool holds up the
 * requests queued behind it. Prod 2026-11-04 00:48: queryPerformance read all
 * of host_commands (463 MB, mostly from disk) and ran into the 30 s statement
 * timeout. In that window, 19 request statements queued behind it on the same
 * connection, and GET /v1/sandboxes/:id answered in more than 5 s (each
 * statement waited for the 5 s hedge to send it again). On a client of its own,
 * only the status page waits for its reads, and it already serves the last
 * good result in the meantime (staleWhileRevalidate below).
 */
let statusClient: typeof db | null = null;
// The stall overflow's room on the database is read here, on this client (db/stallOverflowRoom.ts): it answered through
// the 2026-12-25 stall while the request pool did not. Read only while db.stall_overflow is on and the pool is stalled.
(dbClient as { setStallOverflowRoomReader?: (read: (q: string) => Promise<unknown>) => void })
  .setStallOverflowRoomReader?.(async (q) => ((await statusDb().execute(sql.raw(q))) as any[])[0]);
function statusDb(): typeof db {
  if (!statusClient) {
    // A test's partial stub of db/client has no makeClient: share its db.
    const make = (dbClient as { makeClient?: typeof dbClient.makeClient }).makeClient;
    statusClient = typeof make === 'function' && dbClient.url
      ? make(dbClient.url, STATUS_DB_MAX, `platinum-cp-status-${process.pid}`).db
      : db;
  }
  return statusClient;
}

export async function queryPerformance(nowMs = Date.now()): Promise<Performance> {
  const firstBucket = Math.floor(nowMs / 1000 / PERF_BUCKET_S) - (PERF_BUCKETS - 1);
  const rows = (await statusDb().execute(performanceSql(firstBucket))) as any[];
  return buildPerformance(rows, firstBucket);
}

/** The performance query from `firstBucket` on (exported for its plan test). */
export function performanceSql(firstBucket: number) {
  return sql`
    WITH cmds AS MATERIALIZED (
      SELECT CASE hc.op WHEN 'sandbox.start' THEN 'resume' WHEN 'sandbox.stop' THEN 'stop' ELSE 'create' END AS metric,
             hc.host_id, hc.sandbox_id, hc.created_at, hc.finished_at
        FROM host_commands hc
       WHERE hc.op IN ('sandbox.create', 'sandbox.restore_clone', 'sandbox.start', 'sandbox.stop')
         AND hc.status = 'done' AND hc.finished_at IS NOT NULL AND hc.sandbox_id IS NOT NULL
         AND hc.created_at >= to_timestamp(${firstBucket * PERF_BUCKET_S})),
    general AS MATERIALIZED (SELECT id FROM hosts WHERE COALESCE(pool, 'general') = 'general'),
    warm AS MATERIALIZED (SELECT id FROM sandboxes WHERE org_id = 'org_pool_warm_internal'),
    kept AS MATERIALIZED (
      SELECT c.metric, c.sandbox_id, c.created_at, c.finished_at FROM cmds c
       WHERE EXISTS (SELECT 1 FROM general g WHERE g.id = c.host_id)
         AND NOT EXISTS (SELECT 1 FROM warm w WHERE w.id = c.sandbox_id))
    SELECT metric, floor(extract(epoch FROM created_at) / ${PERF_BUCKET_S})::bigint AS bucket,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM finished_at - created_at)) AS median
      FROM (SELECT metric, created_at, finished_at FROM kept
            UNION ALL
            SELECT metric || '_volume', created_at, finished_at FROM kept c
             WHERE metric <> 'stop' AND EXISTS (SELECT 1 FROM volume_mounts m
                     WHERE m.sandbox_id = c.sandbox_id AND m.mount_path <> '/' AND m.created_at <= c.finished_at
                       AND (m.unmounted_at IS NULL OR m.unmounted_at > c.created_at))) x
     GROUP BY GROUPING SETS ((metric, bucket), (metric))
  `;
}

// ── Volumes: create, fork, dedup ──────────────────────────────────────────
// Create and fork read volumes.create_ms, written on the row they make
// (vol/service.ts): reading it from the commit chain cost 7 s of cold heap
// reads on prod, this table is ~10 MB. Root disks are left out: a sandbox's
// own disk is not a volume anyone made.
// Dedup ratio: the file bytes at the heads of live format 2 data volumes ÷
// the raw bytes those heads reference, each distinct chunk once (every org's
// last completed block sweep measures it, vol/sweep.ts HeadDedup). Retained
// history and compression are left out of it, and so are forks: a fork
// shares its source's bytes by construction, so counting it as a copy would
// measure how often volumes are forked, not deduplication. Not unique_bytes:
// that is the bill (compressed, history included) and stays as it is. A
// figure older than two weeks (an org no longer swept) is left out. No bytes
// shown, only the ratio, for the same inventory reason as above.
export async function queryVolumes(nowMs = Date.now()): Promise<Volumes> {
  const firstBucket = Math.floor(nowMs / 1000 / PERF_BUCKET_S) - (PERF_BUCKETS - 1);
  const rows = (await statusDb().execute(sql`
    SELECT CASE WHEN forked_from_volume_id IS NULL THEN 'create' ELSE 'fork' END AS metric,
           floor(extract(epoch FROM created_at) / ${PERF_BUCKET_S})::bigint AS bucket,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY create_ms / 1000.0) AS median
      FROM volumes
     WHERE create_ms IS NOT NULL AND mount_path IS DISTINCT FROM '/'
       AND created_at >= to_timestamp(${firstBucket * PERF_BUCKET_S})
     GROUP BY GROUPING SETS ((metric, bucket), (metric))
  `)) as any[];
  const [d] = (await statusDb().execute(sql`
    SELECT sum((value->'own'->>'logical')::float8) / nullif(sum((value->'own'->>'raw')::float8), 0) AS ratio
      FROM region_state
     WHERE key LIKE 'vol.gc.dedup.org.%' AND updated_at > now() - interval '14 days'
  `)) as any[];
  return { ...buildPerformance(rows, firstBucket, VOLUME_METRICS), dedup_ratio: d?.ratio == null ? null : r2(Number(d.ratio)) };
}

// Stale-while-revalidate, single-flight. A failing or slow query can never take
// the status page down with it: the first-ever load waits at most 2 s, after
// that the page always answers from the last good result.
//
// A load STARTS at most once per PERF_CACHE_MS, whether the last one succeeded
// or not. Keyed on the last SUCCESS alone, a load that failed was started again
// by the very next request: on prod 2026-11-04 the performance read timed out
// at 30 s from 04:00 on (39 times by 10:30), and every timeout was followed at
// once by another full read of host_commands. That kept the database's disk
// busy and made every request's cold read slower.
const PERF_CACHE_MS = 10 * 60_000;

// The last good result of each section is kept on disk, so the colour a
// blue-green swap starts serves it from its first request. Prod 2026-11-06: the
// new colour's first performance read hit the 30 s statement_timeout on a slow
// database, the once-per-10-minutes rule then held the next read back, and
// /status.json served `performance: null` until that read landed. The deploy's
// smoke failed on it with both control planes already live, which stopped the
// host roll. A section older than this is not served.
//
// 12 hours, not one: the old colour refreshes a section only when someone opens
// /status.json, so on a quiet night the last good result ages without anyone
// asking. Prod 2026-11-12 01:59: the snapshot was from 23:36 (2.5 h, past the old
// 60-minute limit), the new colour's first performance read hit the 30 s
// statement_timeout again, and the deploy's smoke failed on `performance: null`
// with prod live; the next read landed 11 minutes later. The section is a 7-day
// chart in 3-hour buckets: hours of age cost its newest bucket, not its truth.
export const STATUS_SNAPSHOT_MAX_AGE_MS = 12 * 60 * 60_000;

/** Where a section's last good result is kept: $STATE_DIRECTORY/status-<name>.json, else nowhere. */
export function statusSnapshotPath(name: string, env: Record<string, string | undefined> = process.env): string | null {
  const dir = env.STATE_DIRECTORY?.split(':')[0]?.trim();
  return dir ? `${dir.replace(/\/+$/, '')}/status-${name}.json` : null;
}

function readStatusSnapshot<T>(path: string | null): { data: T } | null {
  if (!path) return null;
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    const age = Date.now() - saved?.at;
    return saved?.data != null && age >= 0 && age <= STATUS_SNAPSHOT_MAX_AGE_MS ? { data: saved.data } : null;
  } catch { return null; }
}

function writeStatusSnapshot(path: string | null, data: unknown): void {
  if (!path) return;
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ at: Date.now(), data }));
    renameSync(tmp, path);
  } catch (e: any) { console.warn(`[status] snapshot ${path} not written: ${e?.message ?? e}`); }
}

export function staleWhileRevalidate<T>(
  name: string,
  load: () => Promise<T>,
  snapshotPath: string | null = statusSnapshotPath(name),
): () => Promise<T | null> {
  let last: { data: T } | null = null;
  let seeded = false;
  let inflight: Promise<void> | null = null;
  let startedAt = -Infinity;
  return async () => {
    if (!seeded) { seeded = true; last = readStatusSnapshot<T>(snapshotPath); }
    if (!inflight && Date.now() - startedAt > PERF_CACHE_MS) {
      startedAt = Date.now();
      inflight = load()
        .then((data) => { last = { data }; writeStatusSnapshot(snapshotPath, data); })
        .catch((e: any) => console.warn(`[status] ${name} err: ${e?.message ?? e}`))
        .finally(() => { inflight = null; });
    }
    if (!last && inflight) await Promise.race([inflight, Bun.sleep(2_000)]);
    return last?.data ?? null;
  };
}
const getPerformance = staleWhileRevalidate('performance', () => queryPerformance());
const getVolumes = staleWhileRevalidate('volumes', () => queryVolumes());

/** Every component's 90 days. They move a minute at a time: the bars need no fresher than this. */
export async function queryUptime(): Promise<Record<string, Awaited<ReturnType<typeof getUptime>>>> {
  const keys = ['api', 'provisioning', 'compute'];
  return Object.fromEntries(await Promise.all(keys.map(async (k) => [k, await getUptime(k)] as const)));
}
const getUptimes = staleWhileRevalidate('uptime', () => queryUptime());

// What the 60 s sampler read last. Prod 2026-11-06: /status.json is opened a few
// times an hour, so its 15 s cache had nearly always expired and the visitor
// paid for the component and uptime reads: p50 1.3 s, p95 4.4 s, max 8.9 s over
// 27 calls, while the sampler was reading the same components every minute. A
// visitor now gets the sampler's reading. Past the limit (a process that does not
// sample, or a sampler that stopped) the page reads them itself, so it cannot
// keep showing a stale "operational" through an outage.
const SAMPLED_MAX_AGE_MS = 90_000;
let sampled: { at: number; components: Component[] } | null = null;
export function noteSampledComponents(components: Component[]): void {
  sampled = { at: Date.now(), components };
}

/** Loads the 10-minute caches now, so a colour that just started serves the
 *  performance and volume sections from its first request on (a cold one
 *  served `performance: null` until its first load landed, and the deploy's
 *  smoke failed on it). Called at boot; cp-swap also waits for it. */
let warm = false;
let warming: Promise<void> | null = null;
export function warmStatusCaches(): Promise<void> {
  warming ??= (async () => {
    for (let i = 0; i < 10 && !warm; i++) {
      const [p, v] = await Promise.all([getPerformance(), getVolumes(), getUptimes()]);
      warm = p != null && v != null;
      if (!warm) await Bun.sleep(3_000);
    }
  })().finally(() => { warming = null; });
  return warming;
}
/** Whether this process has its status page's performance and volume sections (the health port reports it). */
export function statusWarm(): boolean {
  return warm;
}

/** A component's day bars as of `today` (YYYY-MM-DD, UTC). The 90 days come from
 *  a cache of up to 10 min (seeded from a snapshot across restarts), and a day's
 *  bar is built from the samples stored by then. So past midnight the bars can
 *  end on yesterday, and until the new day's first sample is in the table and the
 *  cache reloads, today reads `no_data`: prod 2026-11-18 00:01 served every
 *  component's today bar grey ("no data") through a night with every sample
 *  operational. Days the cache does not have yet roll in at the end (the oldest
 *  roll off); today with no stored sample takes the sampler's live reading of the
 *  component, the sample that is about to be stored, weighted as getUptime
 *  weights one. Past days are never touched. */
export function barsAsOf(days: any[], today: string, live: Level): any[] {
  if (!days.length) return days;
  let out = days;
  const last: string = out[out.length - 1].date;
  if (last < today) {
    const add: any[] = [];
    for (let t = Date.parse(`${last}T00:00:00Z`) + 86_400_000; ; t += 86_400_000) {
      const date = new Date(t).toISOString().slice(0, 10);
      if (date > today) break;
      add.push({ date, status: 'no_data', downtime_min: 0, uptime_pct: null });
    }
    out = [...out, ...add].slice(-days.length);
  }
  const i = out.length - 1;
  if (out[i].date === today && out[i].status === 'no_data') {
    const bad = live === 'major_outage' ? 1 : live === 'partial_outage' ? 0.3 : 0;
    out = [...out.slice(0, i), { date: today, status: live, downtime_min: 0, uptime_pct: +(100 * (1 - bad)).toFixed(2) }];
  }
  return out;
}

// Full payload (live components + per-component 90-day uptime), cached 15s so a
// traffic spike during an incident can't hammer the DB.
let cache: { at: number; data: any } | null = null;
const CACHE_MS = 15_000;
export async function getStatus(): Promise<any> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.data;
  const components = sampled && Date.now() - sampled.at <= SAMPLED_MAX_AGE_MS
    ? sampled.components : await computeComponents();
  const [uptimes, performance, volumes] = await Promise.all([getUptimes(), getPerformance(), getVolumes()]);
  const today = new Date().toISOString().slice(0, 10);
  const withUptime = components.map((c) => {
    const u = uptimes?.[c.key] ?? { uptime_pct: null, days: [] };
    return { ...c, ...u, days: barsAsOf(u.days, today, c.status) };
  });
  const data = {
    updated_at: new Date().toISOString(), overall: overall(components), components: withUptime,
    performance, volumes,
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

// One inline SVG per metric: the median per 3 h bucket as one line over a
// faint fill, 0 at the bottom. Quiet buckets (no completed operation) are
// skipped rather than drawn as gaps or zeros, so a low-traffic lane still reads
// as one line. Fewer than two points is not a graph; the number stands alone.
//
// Hover needs no JS. An HTML strip row sits over the SVG (HTML, so the text is
// not stretched by preserveAspectRatio=none): each point owns the strip
// halfway to its neighbours, and hovering it draws a guide line at the point
// and swaps the row's "2.3s median" for that bucket's "1.9s Oct 3, 15:00–18:00
// UTC". A native SVG <title> tooltip is not enough: it appears after a delay
// in some browsers and never in others.
const GW = 560, GH = 40;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const hh = (h: number) => `${String(h % 24).padStart(2, '0')}:00`;
export const bucketLabel = (t: string, hours: number) => {
  const d = new Date(t);
  return `${MON[d.getUTCMonth()]} ${d.getUTCDate()}, ${hh(d.getUTCHours())}–${hh(d.getUTCHours() + hours)} UTC`;
};
const pct = (v: number) => `${+((Math.min(Math.max(v, 0), GW) / GW) * 100).toFixed(2)}%`;
function perfGraph(m: PerfMetric, from: string, bucketHours: number): string {
  if (m.series.length < 2) return '';
  const top = Math.max(...m.series.map((p) => p.median_s)) * 1.25 || 1;
  const step = bucketHours * 3_600_000, t0 = Date.parse(from), w = GW / (PERF_BUCKETS - 1);
  const xs = m.series.map((p) => +(((Date.parse(p.t) - t0) / step) * w).toFixed(1));
  const pts = m.series.map((p, i) => `${xs[i]},${+(GH - (p.median_s / top) * GH).toFixed(1)}`);
  const edges = xs.map((x, i) => [i ? (xs[i - 1] + x) / 2 : x - w / 2, i < xs.length - 1 ? (x + xs[i + 1]) / 2 : x + w / 2].map((v) => Math.min(Math.max(v, 0), GW)));
  const strips = m.series.map((p, i) => {
    const [l, r] = edges[i];
    return `<i style="flex-basis:${pct(r - l)};--p:${r > l ? +(((xs[i] - l) / (r - l)) * 100).toFixed(1) : 50}%"><em><b>${fmtSecs(p.median_s)}</b><small> ${bucketLabel(p.t, bucketHours)}</small></em></i>`;
  }).join('');
  // Every attribute quoted: an unquoted value swallows a following "/", so
  // vector-effect=non-scaling-stroke/> never closes the element.
  return `<div class="gw"><svg class="g" viewBox="0 0 ${GW} ${GH}" preserveAspectRatio="none" aria-hidden="true">
<path d="M${xs[0]},${GH}L${pts.join('L')}L${xs[xs.length - 1]},${GH}Z" fill="#18181b"/><path d="M${pts.join('L')}" fill="none" stroke="#a1a1aa" stroke-width="1.5" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg><div class="hv"><span style="flex-basis:${pct(edges[0][0])}"></span>${strips}</div></div>`;
}

export const fmtRatio = (r: number | null): string => (r == null ? '—' : `${r < 1 ? r.toFixed(2) : r.toFixed(1)}×`);

function renderPerformance(p: Performance | null | undefined, title = 'Performance · last 7 days', extra = ''): string {
  if (!p) return '';
  return `<div class=title style="margin-top:36px">${title}</div><div class=perf>${p.metrics.map((m) => `<div class=c>
      <div class=h><span class=n>${esc(m.name)}</span><span class=u><b>${fmtSecs(m.median_s)}</b><small> median</small></span></div>
      ${perfGraph(m, p.from, p.bucket_hours)}</div>`).join('')}${extra}</div>`;
}

const DEDUP_TITLE = 'File bytes at the head of every live data volume ÷ the raw bytes those heads reference, each distinct chunk once. Forks, compression and version history left out.';
const renderVolumes = (v: Volumes | null | undefined): string => renderPerformance(v, 'Volumes · last 7 days', v
  ? `<div class=c>
      <div class=h><span class=n title="${DEDUP_TITLE}">Dedupe</span><span class=u title="${DEDUP_TITLE}"><b>${fmtRatio(v.dedup_ratio)}</b><small> files ÷ unique</small></span></div></div>`
  : '');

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
.u b,.hv b{color:#e4e4e7;font-weight:400}.hv small{color:#52525b;font-size:12px}
.gw{position:relative}.g{display:block;width:100%;height:40px}
.hv{position:absolute;inset:0;display:flex}.hv span,.hv i{flex-grow:0;flex-shrink:0}
.hv em{display:none;position:absolute;right:0;bottom:calc(100% + 10px);font-size:12px;line-height:21px;padding-left:16px;background:#09090b;font-style:normal;color:#a1a1aa;white-space:nowrap}
.hv i:hover em{display:block}.hv i:hover{background:linear-gradient(#52525b,#52525b) var(--p) 0/1px 100% no-repeat}
.c:has(.hv i:hover) .u{visibility:hidden}
footer{margin-top:28px;color:#52525b;font-size:11px;line-height:1.7}
footer code{color:#71717a}
</style></head><body><div class=wrap>
<div class=title>Platinum · Status</div>
<div class=banner><span class=bd style="background:${COLOR[ov]}"></span>${banner}</div>
${rows}
${renderPerformance(data.performance)}
${renderVolumes(data.volumes)}
<footer>Updated <code>${esc(data.updated_at)}</code> · <code>/status.json</code></footer>
</div></body></html>`;
}

// 60s sampler → status_samples (one row per component). Self-purges to 95 days.
let started = false;
let tick = 0;
let stopping = false;

/** Largest event-loop delay since it was last read: a 100 ms timer that fires late by the delay. Started by the
 *  sampler; read (and reset) once per sample. */
export const LOOP_LAG_TICK_MS = 100;
let loopLagMax = 0;
let loopLagLast = 0;
function startLoopLagMonitor(): void {
  loopLagLast = performance.now();
  setInterval(() => {
    const now = performance.now();
    loopLagMax = Math.max(loopLagMax, now - loopLagLast - LOOP_LAG_TICK_MS);
    loopLagLast = now;
  }, LOOP_LAG_TICK_MS).unref?.();
}
function takeLoopLag(): number | undefined {
  if (!started) return undefined;
  const v = Math.max(0, Math.round(loopLagMax));
  loopLagMax = 0;
  return v;
}

/** region_state key holding the last API_STALL_KEEP slow API probes, newest first. The public sample has no detail
 *  and the journal is on the control plane; this row is what anyone with the database can read. */
export const API_STALL_KEY = 'status.api_stalls';
export const API_STALL_KEEP = 50;
export type ApiStall = { at: string; status: Level; apiMs: number; recheckMs: number | null; statusPoolMs: number | null; loopLagMs: number | null;
  /** The requests' path (db.stall_overflow) when it was probed: a stall users were served through still has its pool timings here. */
  servedMs?: number };
export function apiStallEntry(at: string, status: Level, diag: StatusDiag): ApiStall | null {
  if (diag.apiMs === undefined || diag.apiMs <= API_SLOW_MS) return null;
  return { at, status, apiMs: diag.apiMs, recheckMs: diag.apiRecheckMs ?? null, statusPoolMs: diag.apiStatusPoolMs ?? null, loopLagMs: diag.loopLagMs ?? null,
    ...(diag.apiServedMs !== undefined ? { servedMs: diag.apiServedMs } : {}) };
}
export async function recordApiStall(entry: ApiStall): Promise<void> {
  await db.execute(sql`
    INSERT INTO region_state (key, value, updated_by, updated_at)
    VALUES (${API_STALL_KEY}, jsonb_build_array(${JSON.stringify(entry)}::jsonb), 'status-sampler', now())
    ON CONFLICT (key) DO UPDATE SET
      value = jsonb_path_query_array(EXCLUDED.value || CASE WHEN jsonb_typeof(region_state.value) = 'array' THEN region_state.value ELSE '[]'::jsonb END,
                                     ${`$[0 to ${API_STALL_KEEP - 1}]`}::jsonpath),
      updated_by = EXCLUDED.updated_by, updated_at = now()`);
}

/**
 * Stop sampling: called first thing in the control plane's shutdown (server.ts).
 * A process shutting down probes an API it has stopped serving and a pool it is
 * closing, and read that as an outage: prod 2026-11-20 00:58:40, the outgoing
 * colour of a blue-green swap, after its drain and its lease release, sent
 * "[capability-lost] status.api: public status sample api major_outage:
 * unavailable" to Better Stack. Its insert then failed, so the public page never
 * showed it; the page went out anyway, and would on every deploy.
 */
export function stopStatusSampler(): void { stopping = true; }
export function __resetStatusSamplerForTests(): void { stopping = false; }

/** Alerting's dead-man's switch. alert-cron (a separate systemd timer, every 2 min)
 *  records each completed run in region_state 'alert.cron_run'; this always-running
 *  process reports when that record goes stale, whatever stopped the cron. Prod us-east
 *  2026-11-23: platinum-alert-cron failed about 1 run in 6 for days. Each failure sent a
 *  causeless "entered failed state" into one Better Stack issue, and nothing said that the
 *  region's alerting itself was going dark. */
export const ALERT_CRON_STALE_SEC = Number(process.env.PT_ALERT_CRON_STALE_SEC ?? 600);
/** A database that has never seen a run is only news once this process has been up long enough to expect one. */
export const ALERT_CRON_FIRST_RUN_GRACE_SEC = 30 * 60;
export const ALERT_CRON_REPORT_EVERY_MS = 10 * 60_000;
export type AlertCronVerdict = { stale: false } | { stale: true; line: string };
/** Pure. `ageSec` is the heartbeat's age, null when there is none. `reporting` = Better Stack is
 *  configured (a deployed CP); without it a laptop's dev server would cry wolf about a timer it never had. */
export function alertCronVerdict(ageSec: number | null, uptimeSec: number, reporting: boolean): AlertCronVerdict {
  if (ageSec !== null) {
    return ageSec <= ALERT_CRON_STALE_SEC ? { stale: false }
      : { stale: true, line: `platinum-alert-cron has not completed a run in over ${Math.round(ALERT_CRON_STALE_SEC / 60)} min: this region has no alerting. Read journalctl -u platinum-alert-cron on the control plane` };
  }
  if (reporting && uptimeSec > ALERT_CRON_FIRST_RUN_GRACE_SEC) {
    return { stale: true, line: 'platinum-alert-cron has never recorded a run on this database: this region has no alerting. Check systemctl status platinum-alert-cron.timer on the control plane' };
  }
  return { stale: false };
}
const processStartedAt = Date.now();
let alertCronReportedAt = 0;
let alertCronWasStale = false;
/** One check, called by every status sample. Never throws. */
export async function checkAlertCron(
  read: () => Promise<number | null> = readAlertCronAgeSec,
  report: (line: string, ctx: Record<string, unknown>) => void = (line, ctx) => capabilityLost('alerting.cron', line, ctx),
  reporting: () => boolean = observabilityOn,
  now: () => number = Date.now,
): Promise<AlertCronVerdict> {
  let v: AlertCronVerdict = { stale: false };
  try {
    const age = await read();
    v = alertCronVerdict(age, (now() - processStartedAt) / 1000, reporting());
    if (v.stale) {
      if (!alertCronWasStale || now() - alertCronReportedAt >= ALERT_CRON_REPORT_EVERY_MS) {
        report(v.line, { ageSec: age === null ? null : Math.round(age), staleAfterSec: ALERT_CRON_STALE_SEC });
        alertCronReportedAt = now();
      }
    } else if (alertCronWasStale) {
      console.log('[status] platinum-alert-cron is completing runs again');
    }
    alertCronWasStale = v.stale;
  } catch (e: any) {
    console.warn(`[status] alert-cron heartbeat read failed: ${e?.message ?? e}`);
  }
  return v;
}
export function __resetAlertCronWatchForTests(): void { alertCronReportedAt = 0; alertCronWasStale = false; }
async function readAlertCronAgeSec(): Promise<number | null> {
  const [r] = (await db.execute(sql`
    SELECT EXTRACT(EPOCH FROM (now() - updated_at))::float8 AS age FROM region_state WHERE key = 'alert.cron_run'
  `)) as any[];
  return r?.age == null ? null : Number(r.age);
}
function observabilityOn(): boolean { return !!process.env.PT_SENTRY_DSN; }

type SampleDeps = {
  compute: (diag: StatusDiag) => Promise<Component[]>;
  store: (comps: Component[]) => Promise<void>;
  alert: (key: string, line: string, component: string, status: Level) => void;
  warn: (line: string) => void;
  /** Alerting's dead-man's switch (checkAlertCron); optional so a test can leave it out. */
  alertCron?: () => Promise<unknown>;
  /** Keeps a slow API probe's measurements where the database can be read (region_state API_STALL_KEY). */
  recordStall?: (e: ApiStall) => Promise<void>;
};
const sampleDeps: SampleDeps = {
  compute: (diag) => computeComponents(diag, { recheckMs: COMPUTE_RECHECK_MS }),
  store: async (comps) => {
    const at = new Date().toISOString();
    const values = comps.map((c) => sql`(${c.key}, ${c.status}, ${at}::timestamptz)`);
    await db.execute(sql`INSERT INTO status_samples (component, status, ts) VALUES ${sql.join(values, sql`, `)} ON CONFLICT DO NOTHING`);
  },
  alert: (key, line, component, status) =>
    capabilityLost(`status.${key}`, `public status sample ${line}`, { component, status }, status === 'degraded' ? 'warning' : 'error'),
  warn: (line) => console.warn(line),
  alertCron: () => checkAlertCron(),
  recordStall: (e) => recordApiStall(e),
};

/**
 * One sample. A non-green sample turns the public day yellow or worse; it must
 * reach Better Stack at once, with what caused it (the public detail cannot say
 * which host or how slow). Degraded is a warning, an outage pages. It is sent
 * only once the sample is stored, i.e. only what the public page shows, and a
 * sample taken while the process is stopping is neither stored nor sent.
 */
export async function sampleOnce(deps: SampleDeps = sampleDeps): Promise<'stored' | 'stopping'> {
  if (stopping) return 'stopping';
  const diag: StatusDiag = {};
  const comps = await deps.compute(diag);
  if (stopping) return 'stopping';
  const lag = takeLoopLag();
  if (lag !== undefined) diag.loopLagMs = lag;
  noteSampledComponents(comps);
  await deps.store(comps);
  // After the public sample is stored, and never able to delay or fail it.
  const stall = apiStallEntry(new Date().toISOString(), comps.find((c) => c.key === 'api')?.status ?? 'operational', diag);
  if (stall && deps.recordStall) await deps.recordStall(stall).catch((e: any) => console.warn(`[status] api stall record failed: ${e?.message ?? e}`));
  for (const f of sampleFindings(comps, diag)) deps.alert(f.key, f.line, f.key, f.status);
  // After the public sample is stored: a slow heartbeat read must never delay or fail it.
  if (deps.alertCron) await deps.alertCron().catch(() => {});
  if (diag.apiMs !== undefined && diag.apiMs > API_SLOW_MS && diag.apiRecheckMs !== undefined && diag.apiRecheckMs <= API_SLOW_MS) {
    deps.warn(`[status] api probe stalled once: SELECT 1 ${diag.apiMs} ms, re-check ${diag.apiRecheckMs} ms${apiCauseSuffix(diag)} (sample stays operational)`);
  } else if (diag.apiServedMs !== undefined && comps.find((c) => c.key === 'api')?.status === 'operational') {
    // The pool stalled and requests were served through the stall overflow: green publicly, never silent here.
    deps.warn(`[status] request pool stalled: SELECT 1 ${diag.apiMs ?? 'failed'}${diag.apiMs !== undefined ? ' ms' : ''}${diag.apiRecheckMs !== undefined ? `, re-check ${diag.apiRecheckMs} ms` : ''}${apiCauseSuffix(diag)} (sample operational: requests were served)`);
  }
  const cf = diag.computeFirst;
  if (cf && comps.find((c) => c.key === 'compute')?.status === 'operational') {
    deps.warn(`[status] compute stale once: ${cf.known - cf.ready} of ${cf.known} host(s) not ready, ready on the re-check ${COMPUTE_RECHECK_MS / 1000}s later (sample stays operational)`);
  }
  return 'stored';
}

/** One sample may take this long before the loop stops waiting for it and moves on.
 *  Prod us-east 2026-11-29 05:22-05:38 UTC: a sample's statement went out on a
 *  database connection whose peer had gone silent. Nothing answers or resets such a
 *  socket, so the read waited for the kernel's TCP retransmission limit (about 15.5 min
 *  at tcp_retries2=15) and failed ETIMEDOUT at 05:38:27. The process served requests
 *  all along, but no status sample was written for 16 min and alert-cron paged
 *  cp_sampler_stale ("the CP process itself is wedged or dead"). The abandoned sample
 *  settles on its own later; its insert is ON CONFLICT DO NOTHING. */
export const SAMPLE_DEADLINE_MS = 45_000;

/** Resolves with the sample's result, or 'timeout' once `ms` has passed. A failure
 *  before the deadline rejects as before; one after it is only logged. */
export async function sampleWithDeadline<T>(sample: Promise<T>, ms: number): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), ms); });
  try {
    const r = await Promise.race([sample, deadline]);
    if (r === 'timeout') sample.catch((e: any) => console.warn(`[status] abandoned sample failed late: ${e?.message ?? e}`));
    return r;
  } finally {
    clearTimeout(timer);
  }
}

export function startStatusSampler(): void {
  if (started) return;
  started = true;
  console.log('[status] sampler starting (60s)');
  startLoopLagMonitor();
  (async () => {
    while (!stopping) {
      try {
        const r = await sampleWithDeadline(sampleOnce(), SAMPLE_DEADLINE_MS);
        if (r === 'stopping') break;
        if (r === 'timeout') console.warn(`[status] sample err: no answer in ${SAMPLE_DEADLINE_MS / 1000} s; moving on (a database socket may be dead)`);
        if (++tick % 60 === 0) await db.execute(sql`DELETE FROM status_samples WHERE ts < now() - interval '95 days'`);
      } catch (e: any) { console.warn(`[status] sample err: ${e?.message ?? e}`); }
      await Bun.sleep(60_000);
    }
  })();
}
