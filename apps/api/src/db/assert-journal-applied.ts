// The gate that answers "did the migration actually land?", as opposed to "did
// the migrator exit 0?". Those are different questions and only the second one
// was ever asked.
//
// HOW A MIGRATION GOES MISSING WITHOUT FAILING. drizzle reads ONE watermark,
// once, before it applies anything:
//
//   select id, hash, created_at from drizzle.__drizzle_migrations
//     order by created_at desc limit 1                  -- pg-core/dialect.cjs:59
//   ...
//   if (!lastDbMigration || Number(lastDbMigration.created_at) < migration.folderMillis)
//                                                        -- pg-core/dialect.cjs:64
//
// folderMillis is the entry's `when` in meta/_journal.json. An entry whose
// `when` is at or below that watermark is not an error and not a warning: the
// loop simply does not enter, no row is inserted, and the process exits 0 with
// "[migrate] up to date". The SQL never runs. On prod that is a schema change
// or a data repair that quietly did not happen.
//
// WHY THE SHADOW-DB JOB COULD NOT SEE IT. It migrated an EMPTY postgres:16.
// With an empty ledger `lastDbMigration` is undefined, the `!lastDbMigration`
// arm is taken for every entry, and every entry applies whatever its `when` —
// so the one condition that decides this on prod is never evaluated. The job
// was not failing to catch the bug; it was structurally incapable of seeing it.
// The fix is upstream of this file, in db-migrations.yml: apply the PR's BASE
// tree first so the ledger carries the same watermark prod carries, THEN the
// PR's tree, THEN run this. This file is only meaningful against a non-empty
// ledger — which is why it also refuses to pass on an empty one.
//
// MEASURED, scratch PostgreSQL 15.3, 2026-08-14/15, real bun src/db/migrate.ts
// against a ledger driven to prod's exact watermark (max created_at =
// 1786712919522, 0046):
//
//   base tree, then #663's tree            -> 48 journal entries, 48 ledger rows
//   base, then #663's 0048 (when
//     1786820400000), then the merge that
//     adds #660's 0047 (when 1786712920522)-> 49 journal entries, 48 ledger rows;
//                                             0047 never ran and
//                                             trg_refuse_sandbox_truncate does
//                                             not exist. Migrator exit code: 0.
//   the same three trees on an EMPTY DB    -> 49 of 49. Green. Nothing to see.
//
//   cd apps/api && DATABASE_URL=… bun src/db/assert-journal-applied.ts

import { readMigrationFiles } from 'drizzle-orm/migrator';
import postgres from 'postgres';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Entry = { tag: string; when: number; hash: string };

// EDITING AN APPLIED MIGRATION'S FILE CHANGES ITS IDENTITY. drizzle records a
// migration as sha256 over the file's full text (readMigrationFiles in
// drizzle-orm/migrator.js: `createHash("sha256").update(query)`, where `query`
// is the whole file, before any statement-breakpoint split). Whitespace and SQL
// comments are hashed like everything else, so touching an applied file, even
// just a comment, leaves every existing ledger holding a hash the journal no
// longer produces, and this gate then reports the migration as unapplied.
// Do not edit a file under drizzle/migrations once it has merged.
//
// Previous hashes of journal entries whose file was edited AFTER databases had
// already applied it, keyed by tag. The ledger holding any of these counts as
// that entry being applied.
//
// An entry belongs here ONLY when the old file and the current one execute
// byte-for-byte the same SQL statements (a comment-only or whitespace-only
// edit). Never add one to quiet a migration that genuinely did not run: that
// is exactly the failure this gate exists to refuse.
export const HISTORICAL_HASHES: Readonly<Record<string, readonly string[]>> = {
  // A comment-only edit on 2026-07-06 (#68) to the first line's comment. The
  // statements are unchanged, and both are idempotent. Databases migrated
  // before that commit hold this hash; those created after hold the current one.
  '0004_sandbox_name': ['c85ffe80cbcbcdc25ae800043d823fdc6d6f7762977a2aa24093747b26eca476'],
};
export type LedgerRow = { hash: string; created_at: number };

/**
 * Journal entries with no ledger row, plus the watermark that explains each one.
 *
 * Pure, so the CI-shaped failure is testable without a database. `reason` is
 * 'below-watermark' when drizzle's rule accounts for the absence — that is the
 * silent class, and it names the fix (raise `when` above the watermark). Any
 * other absence is 'unapplied': the migrator did not run, or ran against a
 * different tree, and that needs a human rather than a timestamp.
 */
export function unapplied(
  entries: Entry[],
  ledger: LedgerRow[],
  historical: Readonly<Record<string, readonly string[]>> = HISTORICAL_HASHES,
): { tag: string; when: number; reason: 'below-watermark' | 'unapplied'; watermark: number | null }[] {
  const applied = new Set(ledger.map((r) => r.hash));
  const isApplied = (e: Entry) => applied.has(e.hash) || (historical[e.tag] ?? []).some((h) => applied.has(h));
  // The watermark drizzle reads is over the WHOLE ledger, not over this tree:
  // `order by created_at desc limit 1`. A row from a migration that is not in
  // this journal still raises it, which is exactly the cross-branch case.
  const watermark = ledger.length ? Math.max(...ledger.map((r) => Number(r.created_at))) : null;
  return entries
    .filter((e) => !isApplied(e))
    .map((e) => ({
      tag: e.tag,
      when: e.when,
      reason: watermark !== null && watermark >= e.when ? ('below-watermark' as const) : ('unapplied' as const),
      watermark,
    }));
}

if (import.meta.main) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('[journal] DATABASE_URL is required.');
    process.exit(2);
  }
  const migrationsFolder = join(dirname(fileURLToPath(import.meta.url)), '../../drizzle/migrations');
  const entries: Entry[] = readMigrationFiles({ migrationsFolder }).map((m: any, i: number) => ({
    tag: String(i),
    when: m.folderMillis,
    hash: m.hash,
  }));
  // readMigrationFiles drops the tag, and the tag is the only thing a human can
  // act on. Re-read the journal for names, in the same order.
  const journal = JSON.parse(
    await Bun.file(join(migrationsFolder, 'meta/_journal.json')).text(),
  ) as { entries: { tag: string; when: number }[] };
  entries.forEach((e, i) => (e.tag = journal.entries[i]?.tag ?? `#${i}`));

  const sql = postgres(url, { max: 1, idle_timeout: 5, prepare: false, onnotice: () => {} });
  // to_regclass, not a bare select: on a database the migrator has never touched
  // the table does not exist at all, and a 42P01 stack trace is not a finding —
  // it reads as tooling breakage and gets retried rather than fixed.
  const [{ present }] = await sql<{ present: boolean }[]>`
    select to_regclass('drizzle.__drizzle_migrations') is not null as present`;
  const ledger = present
    ? await sql<LedgerRow[]>`select hash, created_at from drizzle.__drizzle_migrations`
    : [];
  await sql.end({ timeout: 5 });

  // An empty ledger means this ran against a database the migrator never
  // touched, or against the empty shadow DB this gate exists to replace. Either
  // way it proves nothing, so it must not report success. Fail loud: a gate that
  // passes vacuously is the bug, not the guard.
  if (ledger.length === 0) {
    console.error(
      '::error::journal check ran against an EMPTY drizzle ledger, which can never fail — ' +
        'apply the base tree first (see .github/workflows/db-migrations.yml, shadow-db).',
    );
    process.exit(1);
  }

  const missing = unapplied(entries, [...ledger]);
  for (const m of missing) {
    const file = `apps/api/drizzle/migrations/meta/_journal.json`;
    console.log(
      m.reason === 'below-watermark'
        ? `::error file=${file}::${m.tag} was SILENTLY SKIPPED: its "when" (${m.when}) is not above the ` +
          `ledger watermark (${m.watermark}), so drizzle never applied it and still exited 0 ` +
          `(pg-core/dialect.cjs:64). Another branch landed a later "when" first. Raise this entry's ` +
          `"when" above ${m.watermark} — the SQL file and its hash stay untouched.`
        : `::error file=${file}::${m.tag} has no row in drizzle.__drizzle_migrations and the watermark ` +
          `(${m.watermark}) does not explain it — the migrator did not apply this tree.`,
    );
  }
  if (missing.length) {
    console.error(`journal check: ${missing.length} of ${entries.length} entries did not reach the ledger`);
    process.exit(1);
  }
  console.log(`journal check: all ${entries.length} entries applied (ledger watermark ${Math.max(...ledger.map((r) => Number(r.created_at)))})`);
}
