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

async function snapshot(): Promise<string> {
  const c = getClient();
  if (!c) return 'skipped (no DATABASE_URL)';
  const run = c.begin('read only', async (tx) => {
    await tx`SET LOCAL statement_timeout = '3s'`;
    const rows = await tx.unsafe(BLOCKERS_SQL);
    const [sum] = await tx.unsafe(SUMMARY_SQL);
    return { rows, sum };
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error('deadline')), OVERALL_DEADLINE_MS); });
  try {
    const { rows, sum } = await Promise.race([run, deadline]);
    return JSON.stringify({ active: sum?.active ?? 0, idle_in_tx: sum?.idle_in_tx ?? 0,
      longest_xact_s: sum?.longest_xact_s ?? null, longest_xact_q: sum?.longest_xact_q ?? null, waiters: rows });
  } catch (e) {
    // A hung snapshot must not pin the private socket for the next one.
    if (client === c) { client = undefined; try { void c.end({ timeout: 0 }); } catch { /* best effort */ } }
    throw e;
  } finally { if (timer) clearTimeout(timer); run.catch(() => {}); }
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
