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

/** A fresh max-pooled client for a suite. Remember to `.end()` in afterAll. */
export const intPg = (max = 4) => postgres(url, { max, connect_timeout: 5 });

/**
 * Use in place of `test` in `*.int.test.ts` files. Runs when a DB is reachable;
 * warns and skips when it isn't (see DB_READY above).
 */
export const dbTest = (name: string, fn: () => void | Promise<void>) => test.skipIf(!DB_READY)(name, fn);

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
