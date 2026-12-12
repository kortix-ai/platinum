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

import { readMigrationFiles } from 'drizzle-orm/migrator';
import { applyEachInItsOwnTransaction, type MigrationClient } from './applyEach';
import { unapplied, type Entry } from './assert-journal-applied';
import { lockHolders, migrateRetrying } from './migrateRetry';
import postgres from 'postgres';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const migrationsFolder = join(dirname(fileURLToPath(import.meta.url)), '../../drizzle/migrations');

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('[migrate] DATABASE_URL is required.');
  process.exit(2);
}

// Two GUCs, set for the migration transaction only, facing opposite ways:
//
// lock_timeout bounds how long a statement WAITS for its lock, never how long
// it HOLDS one. It stops the migrator from parking a lock waiter behind a
// long-running or idle-in-transaction session, because every conflicting query
// on that table then queues behind US, mid-deploy.
//
// statement_timeout = 0 lifts the runaway-query cap for the migration. That cap
// is not ours to inherit: it is set ON THE DATABASE ROLE (ALTER ROLE … SET
// statement_timeout = '30000', see db/client.ts), so every session the role
// opens gets it — this one included, whatever the driver options say. A
// legitimate long migration must not be killed mid-flight by a limit meant for
// request handlers. On 2026-10-27 the same inherited 30 s cancelled prod
// eu-west's index build (run 40597650281). lock_timeout still bounds the only
// wait a migration should give up on.
//
// Both are SET LOCAL inside the migration transaction, see main() below.
// Empty string counts as unset: the deploy passes the variable through
// unconditionally.
const LOCK_TIMEOUT = process.env.PT_MIGRATE_LOCK_TIMEOUT || '10s';
if (!/^[0-9]+(ms|s)$/.test(LOCK_TIMEOUT)) {
  console.error(`[migrate] PT_MIGRATE_LOCK_TIMEOUT must match /^[0-9]+(ms|s)$/, got: ${LOCK_TIMEOUT}`);
  process.exit(2);
}

// Dedicated short-lived connection — not the app pool. max:1 so the ordered
// migrate runs on one session. It carries NO statement_timeout of its own, but
// it does inherit the role's: that is lifted per transaction in main(), never
// by a startup parameter (a transaction pooler rejects those).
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

  // Each pending migration runs in its own transaction (applyEach.ts: one batch
  // transaction deadlocked prod eu-west on 2026-11-21), and the GUCs are the
  // first statements inside each one. `SET LOCAL` inside an explicit transaction
  // is the only form a transaction pooler tolerates: a startup parameter is
  // rejected outright (the 2026-06-18 incident, see db/client.ts) and a plain
  // session-level SET can land on a different backend than the transaction that
  // needs it.
  let said = false;
  const setup = async (tx: { unsafe: (q: string) => PromiseLike<any> }) => {
    const [{ statement_timeout: inherited }] = await tx.unsafe('show statement_timeout');
    await tx.unsafe(`set local lock_timeout = '${LOCK_TIMEOUT}'`);
    await tx.unsafe(`set local statement_timeout = 0`);
    const [{ statement_timeout: now }] = await tx.unsafe('show statement_timeout');
    // The deploy log is where an operator checks this, so say it there (once a run). db-migrations.yml's
    // shadow-db job greps this exact wording on every run, an empty one included.
    if (!said) {
      console.log(`[migrate] statement_timeout=${now} for this migration (the role's ${inherited} lifted), `
        + `lock_timeout=${LOCK_TIMEOUT}; one transaction per migration`);
      said = true;
    }
  };
  await realignRenumberedMigrations();
  const before = await ledgerHashes();
  await migrateRetrying(
    () => applyEachInItsOwnTransaction(sql as unknown as MigrationClient, readMigrationFiles({ migrationsFolder }), setup),
    undefined, undefined, () => lockHolders(sql));
  // Nothing was pending, so no migration transaction ran: prove the lift in one that only sets and reads the
  // GUCs. drizzle's migrate() opened its batch transaction even when empty, and the deploy log and the
  // shadow-db job both rely on the line it printed.
  if (!said) await sql.begin(async (tx) => { await setup(tx as any); });
  await assertNothingWasSkipped();
  // Name what this run applied, so a deploy log shows whether the migration ran.
  const applied = (await journalEntries()).filter((e) => !before.has(e.hash)).map((e) => e.tag);
  console.log(applied.length
    ? `[migrate] applied ${applied.length}: ${applied.join(', ')}; up to date`
    : '[migrate] nothing to apply; up to date');
}

async function ledgerHashes(): Promise<Set<string>> {
  const [{ present }] = await sql<{ present: boolean }[]>`
    select to_regclass('drizzle.__drizzle_migrations') is not null as present`;
  if (!present) return new Set();
  const rows = await sql<{ hash: string }[]>`select hash from drizzle.__drizzle_migrations`;
  return new Set(rows.map((r) => r.hash));
}

// The journal's entries in order, with the hash drizzle records for each.
// readMigrationFiles drops the tag and the tag is the only thing a human can
// act on; the journal has it, in the same order.
async function journalEntries(): Promise<Entry[]> {
  const files = readMigrationFiles({ migrationsFolder });
  const journal = JSON.parse(
    await Bun.file(join(migrationsFolder, 'meta/_journal.json')).text(),
  ) as { entries: { tag: string; when: number }[] };
  return files.map((m: any, i: number) => ({
    tag: journal.entries[i]?.tag ?? `#${i}`,
    when: m.folderMillis,
    hash: m.hash,
  }));
}

// A migration that was RENUMBERED after this database applied it must not be
// applied a second time.
//
// drizzle decides by timestamp and records by hash, and those two do not have
// to agree. Raise an entry's `when` above the ledger watermark — which is the
// only fix for the opposite failure below — and drizzle re-runs it, even though
// the hash of the exact SQL it is about to run is already sitting in the ledger.
// The second run then dies on `relation … already exists`, which reads like a
// broken migration rather than what it is.
//
// The ledger already holds the answer. A hash match is a match on the SHA of
// the SQL text itself, so it cannot mean anything except "this database has
// already run precisely these statements". When such a row's recorded position
// is BELOW the position the journal now gives it, the migration moved; record
// it where it now lives and let drizzle skip it.
//
// Deliberately one-directional. An entry renumbered DOWNWARD would need the
// watermark lowered, and lowering it can make drizzle re-run everything above —
// so that case is left alone and, if it hides an unapplied migration, the check
// below refuses the run rather than guessing.
async function realignRenumberedMigrations(): Promise<void> {
  const [{ present }] = await sql<{ present: boolean }[]>`
    select to_regclass('drizzle.__drizzle_migrations') is not null as present`;
  if (!present) return;
  const ledger = await sql<{ hash: string; created_at: number }[]>`
    select hash, created_at from drizzle.__drizzle_migrations`;
  if (ledger.length === 0) return;
  const at = new Map(ledger.map((r) => [r.hash, Number(r.created_at)]));
  const moved = (await journalEntries())
    .filter((e) => at.has(e.hash) && at.get(e.hash)! < e.when);
  for (const e of moved) {
    await sql`update drizzle.__drizzle_migrations
                 set created_at = ${e.when}
               where hash = ${e.hash} and created_at < ${e.when}`;
    console.log(`[migrate] ${e.tag} was renumbered after this database applied it `
      + `(${at.get(e.hash)} -> ${e.when}); recorded at its new position instead of re-running it`);
  }
}

// "up to date" is a claim about the LEDGER, and drizzle will make it about a
// tree it never applied.
//
// It reads one watermark, once, before applying anything:
//
//   select id, hash, created_at from drizzle.__drizzle_migrations
//     order by created_at desc limit 1                   -- pg-core/dialect.cjs:59
//   if (!lastDbMigration || Number(lastDbMigration.created_at) < migration.folderMillis)
//                                                        -- pg-core/dialect.cjs:64
//
// An entry whose `when` is at or below that watermark is not an error and not a
// warning. The loop does not enter, no row is inserted, the process exits 0 and
// prints "up to date". The SQL never runs.
//
// That is not hypothetical here. Two branches numbered migrations from the same
// base at the same time; whichever lands second carries `when` values below the
// watermark the first one left, and on a database that already has the first,
// every one of the second's migrations is skipped in silence. Reproduced on
// PostgreSQL 16.11: 91 journal entries, 79 ledger rows, exit code 0, and three
// tables the next deploy's code reads simply absent.
//
// db-migrations.yml already catches this on a pull request, by replaying the
// base tree first so the shadow ledger carries a real watermark. What it cannot
// catch is the window AFTER that check passed: main moves, the base a green run
// measured against is no longer the base being merged into, and nothing
// re-evaluates. This is the same check at the only other place that is certain
// to be reached -- the deploy itself, before the code that needs the column.
//
// Refusing here is what makes the failure survivable: the migrate step fails,
// the deploy stops, and the schema and the code stay in step. Shipping code
// against a table that was skipped is the incident; exiting 1 is not.
async function assertNothingWasSkipped(): Promise<void> {
  const entries = await journalEntries();
  const ledger = await sql<{ hash: string; created_at: number }[]>`
    select hash, created_at from drizzle.__drizzle_migrations`;
  const missing = unapplied(entries, [...ledger]);
  if (missing.length === 0) return;

  for (const m of missing) {
    console.error(
      m.reason === 'below-watermark'
        ? `[migrate] ${m.tag} WAS SILENTLY SKIPPED: its "when" (${m.when}) is not above the ledger `
          + `watermark (${m.watermark}), so drizzle never applied it (pg-core/dialect.cjs:64). Another `
          + `branch landed a later "when" first. Raise this entry's "when" in `
          + `apps/api/drizzle/migrations/meta/_journal.json above ${m.watermark} — the SQL file and its `
          + `hash stay untouched, and re-running then applies it.`
        : `[migrate] ${m.tag} has no row in drizzle.__drizzle_migrations and the watermark (${m.watermark}) `
          + `does not explain it — this tree was not applied.`,
    );
  }
  // THIS BLOCKS THE DEPLOY. It used to report and continue, for a reason its own
  // comment stated: the override it named could not be reached, because
  // deploy-bundle.sh builds the migrator's environment explicitly and forwarded
  // only DATABASE_URL and PT_MIGRATE_LOCK_TIMEOUT. A gate whose escape hatch the
  // deploy path drops is a gate that wedges the environment, so it was defanged.
  //
  // The escape hatch is now forwarded (PT_MIGRATE_ALLOW_SKIPPED, see
  // deploy-bundle.sh), so the gate can do its job without being able to strand
  // anyone. It had to: on 2026-09-18 a deploy to us-east printed exactly this
  // warning about main's 0101 and 0102, swapped anyway, and every create on the
  // region failed with `column "billable_since" of relation "sandboxes" does not
  // exist`. Reading a warning is cheaper than losing a deploy — but shipping
  // code onto a schema that cannot serve it is not, and that is the trade this
  // check was actually making.
  console.error(
    `[migrate] ${missing.length} of ${entries.length} migration(s) did not reach the ledger — `
    + `the schema is NOT what this tree describes. Fix the journal entries named above.`,
  );
  if (process.env.PT_MIGRATE_ALLOW_SKIPPED === '1') {
    console.error('[migrate] PT_MIGRATE_ALLOW_SKIPPED=1 — continuing anyway, as asked.');
    return;
  }
  throw new Error(
    `${missing.length} migration(s) did not reach the ledger; refusing to let the deploy swap onto a `
    + 'schema this tree does not describe. Fix the journal, or set PT_MIGRATE_ALLOW_SKIPPED=1 to override.',
  );
}

main()
  .then(() => sql.end({ timeout: 5 }))
  .then(() => process.exit(0))
  .catch(async (err) => {
    if ((err?.code ?? err?.cause?.code) === '55P03') {
      console.error(
        `[migrate] ABORTED: could not acquire a lock within ${LOCK_TIMEOUT} (55P03 lock_not_available).\n` +
          `  The migration that timed out rolled back; any before it in this run are applied and recorded, so a re-run resumes at it.\n` +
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
