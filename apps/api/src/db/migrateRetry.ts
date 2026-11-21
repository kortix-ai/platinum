// A deadlock or a lock timeout during migrate rolls the migration it hit back (each
// pending migration has its own transaction since 2026-11-21, applyEach.ts), so the
// deploy retries instead of failing; a retry resumes at that migration.
//
// Prod 2026-10-18: "[migrate] FAILED: deadlock detected" on EU. Migrations
// 0138-0140 lock volume_drive_log and volume_mounts plus an FK on volumes while
// the live control plane writes those tables. drizzle runs every pending
// migration in ONE transaction, so Postgres rolled all of it back, the ledger
// was unchanged, and the deploy failed before the swap. Re-running it by hand
// succeeded. Both codes mean "nothing was applied, try again":
//   40P01 deadlock_detected   Postgres chose this transaction as the victim
//   55P03 lock_not_available  lock_timeout (PT_MIGRATE_LOCK_TIMEOUT) expired
const RETRYABLE_MIGRATE_CODES = new Set(['40P01', '55P03']);
const MIGRATE_RETRY_DELAYS_MS = [3_000, 10_000];

// Idle this long inside a transaction, a session is waiting on nothing the
// database can see, so a retry in seconds meets the same lock. Prod 2026-11-07:
// a stuck catalog backend held AccessShareLock on volume_mounts, the migration
// timed out behind it three times, and every try queued the table's readers
// behind the migration for its whole lock_timeout (13 GETs over 5 s, max 10 s).
const STUCK_IDLE_S = 60;

export type LockHolder = { pid: number; app: string; state: string; xactS: number; idleS: number; tables: string };

type HolderClient = { unsafe: (query: string, params?: any[]) => PromiseLike<any> };

// Who holds a table lock and has been in a transaction for a while. The timeout
// rolled the waiter back, so pg_blocking_pids has nothing left to answer; an old
// holder is the evidence that remains, and it may hold a different table than
// the one the migration wanted. Ages and names only: this goes to the deploy log,
// and a query's text can carry values.
export async function lockHolders(client: HolderClient, minAgeS = 5): Promise<LockHolder[]> {
  const rows = await client.unsafe(`
    select a.pid::int as pid, coalesce(a.application_name, '') as app, coalesce(a.state, '') as state,
           extract(epoch from now() - a.xact_start)::int as xact_s,
           extract(epoch from now() - a.state_change)::int as idle_s,
           string_agg(distinct c.relname::text, ',' order by c.relname::text) as tables
      from pg_locks l
      join pg_class c on c.oid = l.relation and c.relkind in ('r', 'p')
      join pg_stat_activity a on a.pid = l.pid
     where l.granted
       and a.pid <> pg_backend_pid()
       and a.xact_start < now() - make_interval(secs => $1::double precision)
     group by a.pid, a.application_name, a.state, a.xact_start, a.state_change
     order by a.xact_start
     limit 5`, [minAgeS]);
  return [...rows].map((r: any) => ({
    pid: r.pid, app: r.app, state: r.state, xactS: r.xact_s, idleS: r.idle_s, tables: r.tables,
  }));
}

const isStuck = (h: LockHolder) => h.state === 'idle in transaction' && h.idleS >= STUCK_IDLE_S;

function codeOf(e: any): string {
  return String(e?.code ?? e?.cause?.code ?? '');
}

export async function migrateRetrying<T>(
  run: () => Promise<T>,
  delays: number[] = MIGRATE_RETRY_DELAYS_MS,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  holders: () => Promise<LockHolder[]> = async () => [],
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (e: any) {
      const code = codeOf(e);
      if (!RETRYABLE_MIGRATE_CODES.has(code)) throw e;
      // Naming them is a courtesy to the operator: a failed lookup costs nothing.
      const held = code === '55P03' ? await holders().catch(() => []) : [];
      for (const h of held) {
        console.warn(`[migrate] lock holder: pid=${h.pid} app=${h.app} state=${h.state} `
          + `xact_s=${h.xactS} idle_s=${h.idleS} tables=${h.tables}`);
      }
      if (attempt > delays.length) throw e;
      const stuck = held.filter(isStuck);
      if (stuck.length) {
        console.error(`[migrate] not retrying: pid ${stuck.map((h) => h.pid).join(', ')} has sat idle in a transaction `
          + `for over ${STUCK_IDLE_S}s, so another try would only queue those tables' queries behind this migration `
          + 'again. End that session, then rerun.');
        throw e;
      }
      console.warn(
        `[migrate] ${code} (${String(e?.message ?? e).slice(0, 80)}): that migration rolled back (any before it in this run stay applied); ` +
        `retry ${attempt}/${delays.length} in ${delays[attempt - 1] / 1000}s`,
      );
      await sleep(delays[attempt - 1]);
    }
  }
}
