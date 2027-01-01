// A database's capacity, connection slots and CPU, for alert-cron (scripts/alert-cron.ts).
//
// Two things went unnoticed in production, and nothing measured either:
//   - 2026-12-29 22:02:19Z, us-east's regional Postgres (max_connections 100) refused a status sample with
//     "remaining connection slots are reserved for roles ...". alert-cron and vol-sweep had started in the same
//     second and each pre-opened the API's pool floor (db/client.ts startPoolFloor). db_conn_leak counts only the
//     control plane's own pools, so how full the server was showed nowhere.
//   - The global database (PS-80, 1 vCPU) averaged 97% CPU for 72 h, at its limit on 9 of 14 days. Only the
//     provider's console showed it. The cause was one 49.6 MB cache_nodes metadata row, rewritten by heartbeats.
//
// So every alert-cron run samples the database it reads (DATABASE_URL) SAMPLES_PER_RUN times, SAMPLE_GAP_MS apart:
//
//   db_connections_high:<db>  connections in use against the slots a non-superuser may take (max_connections minus
//     the reserved ones). CONN_CRIT_PCT pages at once. CONN_WARN_PCT warns once it has held CONN_WARN_HOLD_MS, so a
//     blue-green swap, which holds two colours' pools for a minute or two, does not warn on every deploy.
//   db_busy:<db>  backends running on CPU: client backends that are active and wait on nothing. Their mean over the
//     last BUSY_WINDOW_MS warns at BUSY_WARN_FRACTION of the database's vCPUs and pages at BUSY_CRIT_FRACTION (demand
//     past the machine); once on, it clears below BUSY_CLEAR_FRACTION. Demand from queries, not CPU itself: it misses
//     the server's own processes (logical decoding, autovacuum, checkpoints) and, without pg_read_all_stats, every
//     other role's sessions. Not shown to fire on the 2026-12-29 load itself: nothing sampled it then.
//
// <db> is "global" where DATABASE_URL is the home region's database (the home region, a single-region lane) and the
// region (PT_REGION) on a regional control plane. Each cron checks only its own database: there its role is the
// control plane's, so it sees the sessions that carry the load, and a database is reported by one region only.
//
// What the counts can see. A role without pg_read_all_stats (the app roles on PlanetScale) gets NULL backend_type,
// state and wait_event for other roles' sessions; datid, usesysid and application_name stay visible. A hidden row
// with a database and a user is another role's session, so it is counted as a slot in use. That matches
// pg_stat_database.numbackends: prod 2026-12-30, us-east 52 own + 5 hidden = 57, global 8 own + 54 hidden = 62.
// Background processes have no user or no database and are left out. A hidden logical replication sender or apply
// worker has both and is counted: one slot too many per subscription (us-east's apply worker is the admin role's).
// Parallel workers are not client backends: a parallel query reads as its leader, waiting on them.
//
// The windows are time-based and live in region_state (DB_CAPACITY_STATE_KEY), so any number of control planes in
// a region run this without shortening them. Never throws: a check that cannot run says nothing (the cron's own
// db_unreachable covers a database that does not answer).
import type postgres from 'postgres';

type Severity = 'critical' | 'warning';
export interface DbCapacityAlert { key: string; severity: Severity; message: string; count: number }

/** Connections in use, as % of the slots a non-superuser may take: warn (once held), page (at once). */
export const CONN_WARN_PCT = 80;
export const CONN_CRIT_PCT = 90;
/** How long CONN_WARN_PCT must hold before it warns. A blue-green swap holds both colours' pools for a minute or two. */
export const CONN_WARN_HOLD_MS = 5 * 60_000;
/** Backends on CPU, as a fraction of the database's vCPUs, averaged over BUSY_WINDOW_MS: warn, page. */
export const BUSY_WARN_FRACTION = 0.8;
export const BUSY_CRIT_FRACTION = 1;
export const BUSY_WINDOW_MS = 15 * 60_000;
/** A window counts only once runs spread over at least this much of it have sampled (runs every 2 min: 12 of 15). */
export const BUSY_MIN_SPAN_MS = 12 * 60_000;
export const BUSY_MIN_RUNS = 5;
export const SAMPLES_PER_RUN = 5;
export const SAMPLE_GAP_MS = 1_000;
export const DB_CAPACITY_STATE_KEY = 'alert.db_capacity';

/**
 * Production databases' vCPUs, by label: global = PS-80 since the 2026-12-10 resize; us-east = PS-20 HA
 * (docs/multi-region-db.md). PT_ALERT_DB_VCPUS ("global=1,us-east=0.25") overrides or adds. A database with no
 * entry gets no db_busy check, said once per run in the journal.
 */
export const PRODUCTION_DB_VCPUS: Readonly<Record<string, number>> = { global: 1, 'us-east': 0.25 };

/** "global=1,us-east=0.25" → { global: 1, 'us-east': 0.25 }; "=0" switches db_busy off for that label; a malformed or negative entry is skipped. */
export function parseDbVcpus(spec: string | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of (spec ?? '').split(',')) {
    const [k, v] = part.split('=').map((s) => s?.trim());
    const n = Number(v);
    if (k && v !== undefined && v !== '' && Number.isFinite(n) && n >= 0) out[k] = n;
  }
  return out;
}

/** The label this run's database is reported under (see the header). */
export function dbCapacityLabel(env: Record<string, string | undefined> = process.env): string {
  const own = (env.DATABASE_URL ?? '').trim();
  const global = (env.PT_DATABASE_URL_GLOBAL ?? '').trim();
  const region = env.PT_REGION?.trim();
  return !global || global === own || !region ? 'global' : region;
}

/** One sample: the server's slots, and what pg_stat_activity shows in them. */
export interface DbSample { maxConn: number; reserved: number; used: number; onCpu: number }

/** What a region remembers between runs, per label. Times are epoch ms. */
export interface DbCapacityState {
  /** First run of the current stretch at or above CONN_WARN_PCT; null below it. */
  connSince: number | null;
  /** The current stretch has paged critical: it keeps alerting (as a warning at least) until it ends. */
  connPaged?: boolean;
  /** db_busy is firing: it stays on until the mean falls below BUSY_CLEAR_FRACTION. */
  busyOn?: boolean;
  /** One entry per run inside BUSY_WINDOW_MS: [at, sum of its onCpu samples, number of samples]. */
  busy: Array<[number, number, number]>;
}
export const emptyDbCapacityState = (): DbCapacityState => ({ connSince: null, busy: [] });

/** A connection stretch whose last run is older than this is over (the cron was down, or blind): it starts again. */
export const CONN_STRETCH_GAP_MS = 6 * 60_000;
/** db_busy, once on, clears only below this fraction of the vCPUs, so a mean hovering at the line does not page on every crossing. */
export const BUSY_CLEAR_FRACTION = 0.7;

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};
const minutes = (ms: number) => Math.round(ms / 60_000);

/**
 * One run: the new state and the alerts. `vcpus` null (or 0) = no db_busy for this database. Connections are the
 * run's median sample (a single sample can catch a deploy's brief second pool, or this run's own connect).
 */
export function dbCapacityTick(prev: DbCapacityState, label: string, samples: DbSample[], vcpus: number | null, nowMs: number):
  { state: DbCapacityState; alerts: DbCapacityAlert[] } {
  if (!samples.length) return { state: prev, alerts: [] };
  const alerts: DbCapacityAlert[] = [];
  // Sorted: two control planes in a region save in either order. An entry stamped later than this run (a peer
  // whose clock is ahead) is kept out rather than trusted.
  const kept = prev.busy.filter(([at]) => at > nowMs - BUSY_WINDOW_MS && at < nowMs).sort((a, b) => a[0] - b[0]);
  const lastRun = kept.length ? kept[kept.length - 1]![0] : null;

  const last = samples[samples.length - 1]!;
  const usable = last.maxConn - last.reserved;
  const used = Math.round(median(samples.map((s) => s.used)));
  const pct = usable > 0 ? (100 * used) / usable : 0;
  const high = usable > 0 && pct >= CONN_WARN_PCT;
  // A stretch continues only across runs: after a gap in them, "held for N min" would claim minutes nobody measured.
  const continuing = prev.connSince !== null && lastRun !== null && nowMs - lastRun <= CONN_STRETCH_GAP_MS;
  const connSince = high ? (continuing ? prev.connSince! : nowMs) : null;
  const critical = high && pct >= CONN_CRIT_PCT;
  const connPaged = high && (critical || (continuing && !!prev.connPaged));
  if (high && (critical || connPaged || nowMs - connSince! >= CONN_WARN_HOLD_MS)) {
    const held = nowMs - connSince!;
    alerts.push({
      key: `db_connections_high:${label}`, severity: critical ? 'critical' : 'warning',
      // One more page per 5 points fuller (the re-notify gate pages a higher count again).
      count: Math.floor(pct / 5),
      message: `the ${label} database has ${used} of ${usable} connection slots in use (${Math.floor(pct)}%`
        + `${held >= 60_000 ? `, at ${CONN_WARN_PCT}%+ for ${minutes(held)} min` : ''}; max_connections ${last.maxConn}, ${last.reserved} reserved for superusers). `
        + `When they run out it refuses every new connection ("remaining connection slots are reserved"): a control plane's pools, alert-cron and the edges fail to connect. `
        + `Look first at who holds them: SELECT application_name, state, count(*) FROM pg_stat_activity GROUP BY 1, 2 ORDER BY 3 DESC. `
        + `Two sets of every platinum-cp-<pid> pool on one control plane is a blue-green swap, which ends within minutes; one that stays is a colour that `
        + `did not close its pools (restart that control plane); a script holding many is missing PT_DB_SCRIPT_POOL_MAX in its unit`,
    });
  }

  const sum = samples.reduce((a, s) => a + s.onCpu, 0);
  const busy = [...kept, [nowMs, sum, samples.length] as [number, number, number]];
  let busyOn = false;
  if (vcpus && vcpus > 0 && busy.length >= BUSY_MIN_RUNS && nowMs - busy[0]![0] >= BUSY_MIN_SPAN_MS) {
    const n = busy.reduce((a, e) => a + e[2], 0);
    const mean = busy.reduce((a, e) => a + e[1], 0) / n;
    const ratio = mean / vcpus;
    busyOn = ratio >= BUSY_WARN_FRACTION || (!!prev.busyOn && ratio >= BUSY_CLEAR_FRACTION);
    if (busyOn) {
      alerts.push({
        key: `db_busy:${label}`, severity: ratio >= BUSY_CRIT_FRACTION ? 'critical' : 'warning',
        // One more page per tenth of its vCPUs busier.
        count: Math.floor(ratio * 10),
        message: `the ${label} database is busy: on average ${mean.toFixed(2)} backends were running on CPU over the last ${minutes(nowMs - busy[0]![0])} min `
          + `(${n} samples), ${Math.round(ratio * 100)}% of its ${vcpus} vCPU${vcpus === 1 ? '' : 's'}. That is demand for CPU from active queries that `
          + `wait on nothing; the server's own work (autovacuum, replication, checkpoints) comes on top. Look first at what runs: `
          + `SELECT left(query, 120), count(*) FROM pg_stat_activity WHERE state = 'active' GROUP BY 1 ORDER BY 2 DESC, then the provider's query insights `
          + `for the top statements by total time, and for a hot row rewritten often (2026-12-29: one 49.6 MB cache_nodes metadata row held the global `
          + `database at 97% CPU for 72 h). A resize restarts the database for every user: plan it, after the load is understood`,
      });
    }
  }
  return { state: { connSince, connPaged, busyOn, busy }, alerts };
}

/** One statement per sample: the slot settings and the counts, on this cron's own connection. */
export async function sampleDb(sql: postgres.Sql, n = SAMPLES_PER_RUN, gapMs = SAMPLE_GAP_MS,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<DbSample[]> {
  const out: DbSample[] = [];
  for (let i = 0; i < n; i++) {
    if (i > 0) await sleep(gapMs);
    // reserved_connections is Postgres 16+; current_setting(…, true) is NULL where it does not exist.
    const [r] = await sql`
      SELECT current_setting('max_connections')::int AS max_conn,
             current_setting('superuser_reserved_connections')::int
               + COALESCE(NULLIF(current_setting('reserved_connections', true), ''), '0')::int AS reserved,
             count(*) FILTER (WHERE datid IS NOT NULL AND usesysid IS NOT NULL
                                AND (backend_type IS NULL OR backend_type = 'client backend'))::int AS used,
             count(*) FILTER (WHERE backend_type = 'client backend' AND state = 'active'
                                AND wait_event IS NULL AND pid <> pg_backend_pid())::int AS on_cpu
        FROM pg_stat_activity` as any[];
    out.push({ maxConn: Number(r?.max_conn ?? 0), reserved: Number(r?.reserved ?? 0), used: Number(r?.used ?? 0), onCpu: Number(r?.on_cpu ?? 0) });
  }
  return out;
}

/** The label's state; empty when there is none or it is unreadable. */
export async function loadDbCapacityState(sql: postgres.Sql, label: string): Promise<DbCapacityState> {
  try {
    const [row] = await sql<{ value: Record<string, Partial<DbCapacityState>> }[]>`SELECT value FROM region_state WHERE key = ${DB_CAPACITY_STATE_KEY}`;
    const v = row?.value?.[label];
    const busy = Array.isArray(v?.busy) ? v!.busy.filter((e) => Array.isArray(e) && e.length === 3 && e.every((x) => Number.isFinite(x))) : [];
    return { connSince: typeof v?.connSince === 'number' ? v.connSince : null, connPaged: v?.connPaged === true, busyOn: v?.busyOn === true, busy: busy as DbCapacityState['busy'] };
  } catch (e) {
    console.error('[alert-cron] db capacity state unreadable (starting fresh):', (e as Error)?.message ?? e);
    return emptyDbCapacityState();
  }
}

/** Writes this label's state, keeping other labels' (jsonb ||). */
export async function saveDbCapacityState(sql: postgres.Sql, label: string, state: DbCapacityState): Promise<void> {
  try {
    const value = { [label]: state };
    await sql`INSERT INTO region_state (key, value, updated_by)
      VALUES (${DB_CAPACITY_STATE_KEY}, ${sql.json(value as any)}, 'alert-cron')
      ON CONFLICT (key) DO UPDATE SET value = region_state.value || EXCLUDED.value, updated_at = now(), updated_by = 'alert-cron'`;
  } catch (e) {
    console.error('[alert-cron] could not save the db capacity state:', (e as Error)?.message ?? e);
  }
}

export interface DbCapacityCheckDeps {
  label?: string;
  /** vCPUs by label (alert-cron's Config.dbVcpus). */
  vcpus?: Record<string, number>;
  now?: () => number;
  sample?: (sql: postgres.Sql) => Promise<DbSample[]>;
  load?: (sql: postgres.Sql, label: string) => Promise<DbCapacityState>;
  save?: (sql: postgres.Sql, label: string, state: DbCapacityState) => Promise<void>;
}

/** alert-cron's run: sample, step the windows, save them. Bounded as a whole (20 s) and never throws. */
export async function dbCapacityCheck(sql: postgres.Sql, deps: DbCapacityCheckDeps = {}): Promise<DbCapacityAlert[]> {
  const label = deps.label ?? dbCapacityLabel();
  const vcpus = deps.vcpus?.[label] ?? null;
  const work = async (): Promise<DbCapacityAlert[]> => {
    const samples = await (deps.sample ?? sampleDb)(sql);
    if (!samples.length) return [];
    const prev = await (deps.load ?? loadDbCapacityState)(sql, label);
    const { state, alerts } = dbCapacityTick(prev, label, samples, vcpus, (deps.now ?? Date.now)());
    await (deps.save ?? saveDbCapacityState)(sql, label, state);
    const last = samples[samples.length - 1]!;
    const cpu = vcpus ? ` of ${vcpus} vCPU` : vcpus === 0 ? ' (db_busy switched off: PT_ALERT_DB_VCPUS)' : ' (no vCPUs configured for it: db_busy not checked; PT_ALERT_DB_VCPUS)';
    console.log(`[alert-cron] db capacity ${label}: ${Math.round(median(samples.map((s) => s.used)))}/${last.maxConn - last.reserved} connections, `
      + `on CPU ${(samples.reduce((a, s) => a + s.onCpu, 0) / samples.length).toFixed(2)}${cpu}`);
    return alerts;
  };
  try {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A database slow to answer must not hold back the delivery of every other alert this run raised.
    const out = await Promise.race([work(), new Promise<null>((r) => { timer = setTimeout(() => r(null), 20_000); })])
      .finally(() => clearTimeout(timer));
    if (out === null) console.error(`[alert-cron] db capacity: the ${label} database did not answer within 20 s`);
    return out ?? [];
  } catch (e) {
    console.error('[alert-cron] db capacity check failed:', (e as Error)?.message ?? e);
    return [];
  }
}
