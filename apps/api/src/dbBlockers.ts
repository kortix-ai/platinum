// Best-effort "what was blocking?" snapshot, logged when a request dies on a
// Postgres statement timeout (57014) or lock_not_available (55P03).
//
// Prod 2026-10-29 (10:29Z and 12:43-12:45Z): vol/commits and other routes
// failed 57014 across many hosts and orgs at once, and nobody captured which
// transaction held what. Prod has no pg_stat_statements, so the only evidence
// is pg_stat_activity at the moment of failure.
//
// Safety: read-only transaction, its own 3s statement_timeout via SET LOCAL
// (never a session SET: pooled connections must not leak settings), a private
// max-one client so it never competes for the request pool, at most one run per
// 30s per process, never awaited by the request, and it never throws.

import postgres, { type Sql } from 'postgres';
import { egressOption } from './db/egressMeter';
import { BLOCKERS_DB_MAX } from './db/poolSize';
import type { WaitSnapshot } from './dbWaitSampling';

const BLOCKERS_MIN_INTERVAL_MS = 30_000;
const OVERALL_DEADLINE_MS = 5_000;

/** True for SQLSTATE 57014 / 55P03, on the error or any `.cause` link. */
export function isBlockerWorthyError(err: unknown): boolean {
  let e: any = err;
  for (let i = 0; i < 8 && e; i++, e = e.cause) {
    if (e.code === '57014' || e.code === '55P03') return true;
  }
  return false;
}

/** At most one `true` per `intervalMs`. Injectable clock for tests. */
export function makeRateLimiter(intervalMs: number, now: () => number = Date.now): () => boolean {
  let last = -Infinity;
  return () => {
    const t = now();
    if (t - last < intervalMs) return false;
    last = t;
    return true;
  };
}

const BLOCKERS_SQL = `
SELECT w.pid, extract(epoch from now()-w.query_start)::int AS waited_s, w.wait_event_type, w.wait_event, left(w.query,80) AS waiter,
       b.pid AS blocker, extract(epoch from now()-b.xact_start)::int AS blocker_xact_s, b.state AS blocker_state, left(b.query,160) AS blocker_q
  FROM pg_stat_activity w
  LEFT JOIN LATERAL unnest(pg_blocking_pids(w.pid)) bp(pid) ON true
  LEFT JOIN pg_stat_activity b ON b.pid = bp.pid
 WHERE w.datname = current_database() AND w.state <> 'idle' AND w.pid <> pg_backend_pid()
 ORDER BY w.query_start NULLS LAST LIMIT 10`;

const SUMMARY_SQL = `
SELECT count(*) FILTER (WHERE state = 'active')::int AS active,
       count(*) FILTER (WHERE state = 'idle in transaction')::int AS idle_in_tx,
       max(extract(epoch from now()-xact_start))::int AS longest_xact_s,
       (array_agg(left(query,120) ORDER BY xact_start NULLS LAST))[1] AS longest_xact_q
  FROM pg_stat_activity
 WHERE datname = current_database() AND pid <> pg_backend_pid() AND xact_start IS NOT NULL`;

let client: Sql | undefined;
function getClient(): Sql | undefined {
  const url = process.env.DATABASE_URL;
  if (!url) return undefined;
  client ??= postgres(url, {
    max: BLOCKERS_DB_MAX, connect_timeout: 3, idle_timeout: 10, max_lifetime: 600, prepare: false, ...egressOption('blockers'),
    connection: { application_name: `platinum-cp-blockers-${process.pid}` } as any,
  });
  return client;
}

// Both diagnostics share the existing max-one pool and never queue behind each other.
let diagnosticBusy = false;
export async function diagnosticRead<T>(read: (tx: postgres.TransactionSql) => Promise<T>, statementMs: number, deadlineMs: number): Promise<T | undefined> {
  if (diagnosticBusy) return undefined;
  const c = getClient();
  if (!c) return undefined;
  diagnosticBusy = true;
  const run = c.begin('read only', async tx => {
    await tx`SELECT set_config('statement_timeout', ${String(statementMs)}, true)`;
    return { value: await read(tx) };
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const result = await Promise.race([run, new Promise<never>((_, reject) => {
      timer = setTimeout(() => { timedOut = true; reject(new Error('diagnostic deadline')); }, deadlineMs);
    })]);
    return result.value;
  } catch (e) {
    // Terminate only our private socket. No pg_cancel_backend, grants or request pool.
    if (client === c) {
      await c.end({ timeout: 0 });
      await run.catch(() => {});
      // Closing a TCP socket does not cancel an executing backend immediately.
      // Keep admission closed for its server-side budget before a replacement.
      if (timedOut) await new Promise(resolve => setTimeout(resolve, statementMs));
      client = undefined;
    }
    throw e;
  } finally { if (timer) clearTimeout(timer); diagnosticBusy = false; }
}

// Only fixed categories and numeric aggregates cross the SQL boundary. Hidden rows
// remain unknown; do not ask for pg_read_all_stats or query/client identifiers.
export const WAIT_SNAPSHOT_SQL = `
WITH activity AS MATERIALIZED (
 SELECT pid,
   CASE WHEN application_name ~ '^platinum-cp-[0-9]+$' THEN 'request'
        WHEN application_name LIKE 'platinum-cp-ctl-%' THEN 'control'
        WHEN application_name LIKE 'platinum-cp-status%' THEN 'status'
        WHEN application_name LIKE 'platinum-%' THEN 'background' ELSE 'other' END AS pool,
   CASE WHEN state IS NULL THEN 'hidden'
        WHEN state IN ('active', 'idle', 'idle in transaction', 'idle in transaction (aborted)', 'disabled') THEN state ELSE 'other' END AS state,
   CASE WHEN wait_event_type IS NULL THEN 'none'
        WHEN lower(wait_event_type) IN ('lock','lwlock','io','ipc','timeout','client','activity','bufferpin','extension') THEN lower(wait_event_type) ELSE 'other' END AS wait,
   greatest(0, coalesce(extract(epoch FROM clock_timestamp()-query_start)*1000, 0))::bigint AS age_ms,
   CASE WHEN state = 'active' AND wait_event_type = 'Lock' THEN pg_blocking_pids(pid) ELSE ARRAY[]::integer[] END AS blockers
 FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()
), groups AS (
 SELECT pool, state, wait, count(*)::int AS count, max(age_ms)::float8 AS "maxAgeMs"
 FROM activity GROUP BY pool, state, wait
)
SELECT coalesce((SELECT json_agg(g ORDER BY pool,state,wait) FROM groups g), '[]'::json) AS groups,
 (SELECT count(*)::int FROM activity WHERE cardinality(blockers)>0) AS blocked,
 (SELECT count(DISTINCT b)::int FROM activity CROSS JOIN LATERAL unnest(blockers) b) AS blockers,
 (SELECT count(*)::int FROM activity WHERE state='hidden') AS hidden`;

export async function readWaitSnapshot(): Promise<WaitSnapshot | undefined> {
  return diagnosticRead(async tx => {
    const [row] = await tx.unsafe<WaitSnapshot[]>(WAIT_SNAPSHOT_SQL);
    if (!row) throw new Error('missing diagnostic aggregate');
    return row;
  }, 500, 1000);
}

async function snapshot(): Promise<string> {
  const result = await diagnosticRead(async (tx) => {
    const rows = await tx.unsafe(BLOCKERS_SQL);
    const [sum] = await tx.unsafe(SUMMARY_SQL);
    return { rows, sum };
  }, 3000, OVERALL_DEADLINE_MS);
  if (!result) return 'skipped (busy or no DATABASE_URL)';
  const { rows, sum } = result;
  return JSON.stringify({ active: sum?.active ?? 0, idle_in_tx: sum?.idle_in_tx ?? 0,
    longest_xact_s: sum?.longest_xact_s ?? null, longest_xact_q: sum?.longest_xact_q ?? null, waiters: rows });
}

const allow = makeRateLimiter(BLOCKERS_MIN_INTERVAL_MS);

/**
 * Fire-and-forget. Returns immediately; the snapshot runs in the background
 * and logs one `[db-blockers]` line. Safe to call on every error.
 */
export function maybeLogDbBlockers(err: unknown, limiter: () => boolean = allow): void {
  try {
    if (!isBlockerWorthyError(err) || !limiter()) return;
    const code = (err as any)?.code ?? (err as any)?.cause?.code;
    void snapshot()
      .then((s) => console.warn(`[db-blockers] after ${code}: ${s}`))
      .catch((e) => console.warn(`[db-blockers] snapshot failed: ${String((e as any)?.message ?? e).slice(0, 200)}`));
  } catch { /* diagnostics never throw */ }
}
