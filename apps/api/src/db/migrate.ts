// Versioned, expand-only schema migrator. Replaces `drizzle-kit push`
// (diff-and-apply, destructive, untracked) — see UPGRADE.md "cardinal rule".
//
// Applies the committed SQL files in apps/api/drizzle/migrations/ in order,
// tracking what's applied in drizzle.__drizzle_migrations. Safe to run on
// every deploy: already-applied migrations are skipped.
//
// Baseline adoption: production was built with `push` + hand-run SQL, so it
// already has every table the 0000 baseline would CREATE — re-running 0000's
// ADD CONSTRAINT/CREATE INDEX (not IF-NOT-EXISTS) would error. So on a DB that
// is already provisioned but has never been tracked, we INSERT the baseline's
// ledger row WITHOUT executing it, then apply 0001+ normally. A genuinely
// fresh DB (no `sandboxes` table) skips adoption and gets 0000 run in full.
//
//   cd apps/api && DATABASE_URL=… bun src/db/migrate.ts

import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import postgres from 'postgres';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const migrationsFolder = join(dirname(fileURLToPath(import.meta.url)), '../../drizzle/migrations');

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('[migrate] DATABASE_URL is required.');
  process.exit(2);
}

// lock_timeout bounds how long a statement WAITS for its lock, never how long
// it HOLDS one. It stops the migrator from parking a lock waiter behind a
// long-running or idle-in-transaction session, because every conflicting query
// on that table then queues behind US, mid-deploy. Deliberately NOT
// statement_timeout: those two knobs face opposite ways, and a legitimate
// 40-minute index build must not be killed mid-flight. Applied as a SET LOCAL
// inside the migration transaction, see main() below.
// Empty string counts as unset: the deploy passes the variable through
// unconditionally.
const LOCK_TIMEOUT = process.env.PT_MIGRATE_LOCK_TIMEOUT || '10s';
if (!/^[0-9]+(ms|s)$/.test(LOCK_TIMEOUT)) {
  console.error(`[migrate] PT_MIGRATE_LOCK_TIMEOUT must match /^[0-9]+(ms|s)$/, got: ${LOCK_TIMEOUT}`);
  process.exit(2);
}

// Dedicated short-lived connection — not the app pool. max:1 so the ordered
// migrate runs on one session; no statement_timeout so a large CREATE INDEX
// on a populated table isn't killed mid-flight.
const sql = postgres(url, {
  max: 1,
  idle_timeout: 5,
  // Match the app pool (db/client.ts): PlanetScale's PSBouncer transaction
  // pooler does not keep prepared statements across checkouts, so postgres-js's
  // default prepared-statement protocol errors mid-migration. Plain (unprepared)
  // queries are required — harmless on a direct connection too.
  prepare: false,
  // Silence "schema already exists, skipping" IF-NOT-EXISTS notices so the
  // deploy log shows only the real migrate result.
  onnotice: () => {},
  connection: { application_name: 'platinum-migrate' } as any,
});

async function main() {
  // Sentinel: `sandboxes` exists ⇒ this DB predates versioned migrations and
  // already holds the baseline schema. to_regclass returns NULL when absent.
  const [{ provisioned }] = await sql<{ provisioned: boolean }[]>`
    select to_regclass('public.sandboxes') is not null as provisioned`;

  if (provisioned) {
    // Ensure the ledger exists (drizzle's own DDL), then baseline-mark 0000 if
    // and only if nothing has been recorded yet — i.e. first adoption.
    await sql.unsafe('create schema if not exists drizzle');
    await sql.unsafe(
      'create table if not exists drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)',
    );
    const [{ count }] = await sql<{ count: number }[]>`
      select count(*)::int as count from drizzle.__drizzle_migrations`;
    if (count === 0) {
      const baseline = readMigrationFiles({ migrationsFolder })[0];
      if (!baseline) throw new Error('no baseline migration found to adopt');
      await sql`insert into drizzle.__drizzle_migrations (hash, created_at)
                values (${baseline.hash}, ${baseline.folderMillis})`;
      console.log(`[migrate] adopted existing DB: baselined ${baseline.hash.slice(0, 12)} without re-running it`);
    }
  }

  // drizzle calls client.begin() for the single transaction that wraps every
  // pending migration (drizzle-orm/pg-core/dialect.cjs:62). Intercept it so the
  // GUC is the first statement inside that transaction. `SET LOCAL` inside an
  // explicit transaction is the only form a transaction pooler tolerates: a
  // startup parameter is rejected outright (the 2026-06-18 incident, see
  // db/client.ts) and a plain session-level SET can land on a different backend
  // than the transaction that needs it. Do NOT hand drizzle a transaction-scoped
  // postgres-js handle instead: scoped handles have no .begin and drizzle throws.
  const lockBoundClient = new Proxy(sql, {
    get(target, prop, recv) {
      if (prop === 'begin') {
        return (fn: any) =>
          (target as any).begin(async (tx: any) => {
            await tx.unsafe(`set local lock_timeout = '${LOCK_TIMEOUT}'`);
            return fn(tx);
          });
      }
      return Reflect.get(target, prop, recv);
    },
  });
  const db = drizzle(lockBoundClient as any);
  await migrate(db, { migrationsFolder });
  console.log('[migrate] up to date');
}

main()
  .then(() => sql.end({ timeout: 5 }))
  .then(() => process.exit(0))
  .catch(async (err) => {
    if (err?.code === '55P03') {
      console.error(
        `[migrate] ABORTED: could not acquire a lock within ${LOCK_TIMEOUT} (55P03 lock_not_available).\n` +
          `  Nothing was applied: the whole batch rolled back and the ledger is unchanged, so a re-run is a clean retry.\n` +
          `  Find the blocker:\n` +
          `    select pid, state, wait_event_type, now()-xact_start as xact_age, left(query,120)\n` +
          `      from pg_stat_activity where state <> 'idle' or xact_start is not null order by xact_start;\n` +
          `  Usual suspects: a psql session left idle in transaction, or autovacuum-to-prevent-wraparound.\n` +
          `  To retry with a larger budget: PT_MIGRATE_LOCK_TIMEOUT=60s bun src/db/migrate.ts`,
      );
    }
    console.error('[migrate] FAILED:', err?.message ?? err);
    await sql.end({ timeout: 5 }).catch(() => {});
    process.exit(1);
  });
