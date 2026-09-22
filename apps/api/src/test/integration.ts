// Integration-test harness for tests that hit a REAL Postgres.
//
// When a database is reachable the `*.int.test.ts` suites run against it; when
// it isn't, they warn and skip — no throw, on CI or locally. So `bun test` works
// on a laptop with no Postgres, and a transient DB blip never turns the suite red
// on its own.
//
//   • DB reachable          → integration tests run.
//   • DB unreachable         → warn once, skip (returns DB_READY=false).
//   • PT_SKIP_INT_TESTS=1    → explicit opt-out everywhere (skip without probing).
//
// This does NOT create a CI false-green: the `api-int` job in
// .github/workflows/tests.yml runs `bun run db:migrate` against its postgres:16
// service BEFORE these tests, so an unreachable/misconfigured DB fails the migrate
// step and reds the job there — the DB-up guarantee lives at the job level, not in
// this harness. Locally, point DATABASE_URL at a migrated dev DB (or run
// `bun run db:migrate`). Integration files are named `*.int.test.ts` and own their
// fixtures via ./factories — no test reads ambient rows.

import { test } from 'bun:test';
import postgres from 'postgres';
import { url } from '../db/client';

const OPT_OUT = process.env.PT_SKIP_INT_TESTS === '1';

const redact = (u: string) => u.replace(/:\/\/[^@]*@/, '://***@');

/** True when a real Postgres answered `SELECT 1`. Resolved once at load. */
export const DB_READY: boolean = await (async () => {
  if (OPT_OUT) return false;
  try {
    const p = postgres(url, { max: 1, connect_timeout: 5, idle_timeout: 1 });
    await p`SELECT 1`;
    await warnIfMoneyPathUnprotected(p);
    await p.end();
    return true;
  } catch {
    console.warn(
      `[integration] integration DB unreachable at ${redact(url)} — skipping ` +
        '(start Postgres and `bun run db:migrate`, or set PT_SKIP_INT_TESTS=1)',
    );
    return false;
  }
})();

/**
 * SAY IT ONCE, UP FRONT, WHEN THE SECOND MIGRATION LANE WAS NOT APPLIED.
 *
 * `bun run db:migrate` runs apps/api/drizzle/migrations/ only. The uniqueness
 * keys the money path claims through are built CONCURRENTLY from
 * apps/api/migrations/, because a plain CREATE INDEX on credit_ledger blocks
 * writers for the whole build. A database with only the first lane therefore has
 * no replay protection at all.
 *
 * WHY THIS BELONGS IN THE HARNESS. billingLedgerGuards.int.test.ts fails
 * explicitly on that state, but only for someone who runs that file. Everyone
 * else gets a suite that mostly passes and one assertion somewhere else failing
 * with `Expected: false / Received: true` — which reads as a flaky dedup test,
 * not as a missing index. That has now cost two people an afternoon. Worse are
 * the suites that PASS: several exercise idempotent writes without asserting the
 * dedup, so on such a database they go green while proving nothing.
 *
 * A WARNING, NOT A FAILURE. The harness is loaded by every *.int.test.ts,
 * including many that never touch money, and turning a local database's state
 * into a red suite for all of them would be worse than the confusion it
 * prevents. The dedicated guard test is where this is an error.
 *
 * Never throws: a catalogue query failing must not stop the suite from running.
 */
async function warnIfMoneyPathUnprotected(p: ReturnType<typeof postgres>): Promise<void> {
  try {
    const rows = await p`
      SELECT i.relname AS idx, x.indisready AS ready, x.indisunique AS uniq
        FROM pg_index x
        JOIN pg_class i ON i.oid = x.indexrelid
        JOIN pg_class c ON c.oid = x.indrelid
       WHERE c.relname = 'credit_ledger'
         AND i.relname = 'credit_ledger_idempotency_key_key'` as any[];
    const r = rows[0];
    if (r && r.ready === true && r.uniq === true) return;
    console.warn(
      '\n[integration] ******************************************************************\n'
      + `[integration] ${!r ? 'credit_ledger_idempotency_key_key is MISSING'
                            : 'credit_ledger_idempotency_key_key exists but is NOT ENFORCING'} `
      + 'on this database.\n'
      + '[integration] Credit grants and usage debits are NOT idempotent here, so a replay applies\n'
      + '[integration] TWICE. Any dedup assertion will fail, and suites that exercise idempotent\n'
      + '[integration] writes without asserting it will PASS while proving nothing.\n'
      + '[integration] Both migration lanes are required (CLAUDE.md rule 5). Apply the second:\n'
      + '[integration]   cd apps/api && for f in migrations/*.sql; do \\\n'
      + '[integration]     [ "$f" = "migrations/bauth_cutover.sql" ] && continue; \\\n'
      + '[integration]     psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$f"; done\n'
      + '[integration] ******************************************************************\n',
    );
  } catch { /* a catalogue read must never stop the suite */ }
}

/** A fresh max-pooled client for a suite. Remember to `.end()` in afterAll. */
export const intPg = (max = 4) => postgres(url, { max, connect_timeout: 5 });

/**
 * Use in place of `test` in `*.int.test.ts` files. Runs when a DB is reachable;
 * warns and skips when it isn't (see DB_READY above).
 */
/**
 * A database-backed test, skipped when there is no database.
 *
 * `timeoutMs` for the few that are load tests rather than logic tests: bun's
 * default is 5 s, and a suite that drives hundreds of real settlements through
 * a real outage sits close enough to that on a fast machine to fail on a busy
 * CI runner for reasons that have nothing to do with the behaviour it asserts.
 * Give those a budget that matches what they measure, not the default.
 */
export const dbTest = (name: string, fn: () => void | Promise<void>, timeoutMs?: number) =>
  (timeoutMs === undefined
    ? test.skipIf(!DB_READY)(name, fn)
    : test.skipIf(!DB_READY)(name, fn, timeoutMs));

/**
 * Is this connection string OBVIOUSLY a throwaway database?
 *
 * Deliberately a whitelist of two shapes, and deliberately NOT a "does it look
 * like prod" blacklist — a guard against destructive writes has to fail closed,
 * and the first URL nobody thought of is the one that matters:
 *
 *   • a LOOPBACK host (localhost / 127.0.0.1 / ::1), which is where CI's
 *     postgres:16 service container and every dev's local Postgres live, and
 *     which no managed database is ever reachable at; or
 *   • a database NAME that says test — `platinum_test` (the api-int job's DB),
 *     `test_platinum`, plain `test`.
 *
 * A tunnel or a socat forward to a shared server would defeat the loopback arm,
 * which is exactly why the sweeps that use it are also RESTORED (see
 * parkAmbientBackups). Two independent protections, because either one alone has
 * a hole: loopback is not proof of disposability, and a restore does not help if
 * the suite is killed mid-run.
 */
export function isDisposableTestDatabaseUrl(u: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(u);
  } catch {
    return false;                                     // unparsable → not proven safe
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\//, '')).toLowerCase();
  return /(^|[^a-z0-9])test([^a-z0-9]|$)/.test(dbName);
}

/**
 * Opt every AMBIENT sandbox out of continuous backup for the duration of one
 * suite, and hand back the undo.
 *
 * WHY IT IS SHARED. Three suites drive the REAL claimDueBackups() against real
 * Postgres — backup-first, backupwedge and backup-failure-backoff — and none of
 * them can prove "only my fixture came back" while a dev database's pre-existing
 * sandboxes are also due. Parking cannot go through backup_state: that column
 * deliberately gates nothing since 2026-08-13 (see LIVE_BACKUP_CMDS), so
 * backup_interval_min = 0 is the only exclusion that is actually load-bearing.
 * All three therefore ran the same unscoped, unrestored UPDATE, copy-pasted.
 *
 * WHAT IT COST. Against CI that statement is free — the api-int job's postgres:16
 * service is a tmpfs container thrown away with the job (tests.yml). Against a
 * developer's DATABASE_URL it silently disables continuous backup for every
 * sandbox in the database, with no error and no way to notice. It already
 * happened on this repo's local dev Postgres: 456 sandboxes left sitting at
 * backup_interval_min = 0 after a test run, i.e. an entire local fleet quietly
 * opted out of the durability mechanism these very suites exist to protect.
 *
 * So the sweep is now (a) refused outright unless the target is obviously
 * disposable and (b) restorable. THROWS rather than skips on an unrecognised
 * URL: a suite that silently declines to park would go green while asserting
 * nothing, which is how a claim predicate quietly drifts back to the broken one.
 * The prior values are restored per distinct interval and only where the row is
 * still parked at 0, so a test that legitimately sets its own interval is never
 * clobbered on the way out.
 */
export async function parkAmbientBackups(
  pg: ReturnType<typeof postgres>,
): Promise<() => Promise<void>> {
  if (!isDisposableTestDatabaseUrl(url)) {
    throw new Error(
      `[integration] refusing to run: this suite parks EVERY sandbox's backup_interval_min at 0, and `
      + `${redact(url)} is not obviously a throwaway database (expected a loopback host or a *test* database `
      + `name). Point DATABASE_URL at a local/test Postgres, or set PT_SKIP_INT_TESTS=1.`,
    );
  }
  // Capture and park in ONE statement. RETURNING reports the NEW value of a
  // column the same UPDATE wrote (and PG16 has no RETURNING OLD), so the prior
  // value comes from a self-join against the pre-update snapshot. One statement
  // rather than SELECT-then-UPDATE because there is then no ordering in which
  // rows can be parked before their previous values have been read back.
  const parked = await pg`
    UPDATE sandboxes s SET backup_interval_min = 0
      FROM (SELECT id, backup_interval_min FROM sandboxes WHERE backup_interval_min > 0) prev
     WHERE s.id = prev.id
     RETURNING s.id, prev.backup_interval_min AS prev` as Array<{ id: string; prev: number }>;
  return async () => {
    if (!parked.length) return;
    for (const [mins, ids] of byInterval(parked)) {
      await pg`UPDATE sandboxes SET backup_interval_min = ${mins}
                WHERE id IN ${pg(ids)} AND backup_interval_min = 0`;
    }
  };
}

function byInterval(rows: Array<{ id: string; prev: number }>): Map<number, string[]> {
  const out = new Map<number, string[]>();
  for (const r of rows) {
    const list = out.get(r.prev) ?? [];
    list.push(r.id);
    out.set(r.prev, list);
  }
  return out;
}
