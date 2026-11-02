// The migrator must not report success for a tree it did not apply.
//
// drizzle reads ONE watermark, once — `select … order by created_at desc limit
// 1` — and applies an entry only when its `when` is strictly greater
// (pg-core/dialect.cjs:59-64). An entry at or below it is skipped with no error
// and exit 0, and "[migrate] up to date" is then a claim about a schema that
// does not exist. On a deploy that means the next step ships code against a
// table that was never created.
//
// The ledger here is seeded WITHOUT running any SQL on purpose. What is being
// tested is the guard's reading of ledger against journal, and a watermark row
// from another branch is exactly a row whose SQL this tree never contained.

import { expect, test } from 'bun:test';
import postgres from 'postgres';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { DB_READY } from '../test/integration';
import { url } from './client';

const folder = new URL('../../drizzle/migrations/', import.meta.url).pathname;
const migrations = readMigrationFiles({ migrationsFolder: folder });
const apiDir = new URL('../../', import.meta.url).pathname;

async function withScratchDb(fn: (dbUrl: string, pg: postgres.Sql) => Promise<void>) {
  const name = `migrate_skip_guard_${process.pid}_${Date.now()}`;
  const admin = postgres(url, { max: 1 });
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  const u = new URL(url); u.pathname = '/' + name;
  const pg = postgres(u.toString(), { max: 1, onnotice() {} });
  try { await fn(u.toString(), pg); } finally {
    await pg.end();
    await admin.unsafe(`DROP DATABASE "${name}"`);
    await admin.end();
  }
}

/** A ledger carrying a watermark ABOVE this tree — what a database has after
 *  another branch's migrations landed first. */
async function seedForeignWatermark(pg: postgres.Sql) {
  const above = Math.max(...migrations.map((m) => m.folderMillis)) + 1;
  await pg.unsafe('CREATE SCHEMA drizzle');
  await pg.unsafe('CREATE TABLE drizzle.__drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint)');
  await pg`INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
           VALUES ('a-migration-from-another-branch', ${above})`;
  return above;
}

/** The real entry point, as a deploy runs it: a process, with an exit code. */
const runMigrator = (dbUrl: string, extraEnv: Record<string, string> = {}) =>
  Bun.spawn(['bun', 'src/db/migrate.ts'], {
    cwd: apiDir,
    env: { ...process.env, DATABASE_URL: dbUrl, ...extraEnv },
    stdout: 'pipe', stderr: 'pipe',
  });

test.skipIf(!DB_READY)('a migration skipped below the watermark is named, and the deploy is BLOCKED', async () => {
  await withScratchDb(async (dbUrl, pg) => {
    const above = await seedForeignWatermark(pg);
    const proc = runMigrator(dbUrl);
    const [, err, code] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ]);
    // BLOCKS. This asserted 0 — report and continue — because the override the
    // gate named could not be reached: deploy-bundle.sh builds the migrator's
    // environment explicitly and forwarded only DATABASE_URL and
    // PT_MIGRATE_LOCK_TIMEOUT, so a blocking gate could strand an environment.
    //
    // It now forwards PT_MIGRATE_ALLOW_SKIPPED, so the gate can block and still
    // be overridable. It had to: on 2026-09-18 a deploy to us-east printed this
    // exact warning about main's 0101 and 0102, swapped anyway, and every create
    // on the region failed with `column "billable_since" ... does not exist`.
    // A warning nobody reads is worse than a stopped deploy when what continues
    // is code its own schema cannot serve.
    expect(code).not.toBe(0);
    // And it must say how to proceed deliberately, or the block is a dead end.
    expect(err).toContain('PT_MIGRATE_ALLOW_SKIPPED');
    // The visibility is the point, and it is what must not regress: before this,
    // drizzle said "up to date" about entries it had silently skipped.
    expect(err).toContain('WAS SILENTLY SKIPPED');
    // The message names the watermark, because raising the entry above it is the
    // fix and an operator cannot do that without the number.
    expect(err).toContain(String(above));
    expect(err).toContain('did not reach the ledger');
    // Still skipped — reporting it does not apply it. The schema really is behind.
    const [{ n }] = await pg<{ n: number }[]>`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`;
    expect(n).toBe(1);
  });
}, 60_000);

test.skipIf(!DB_READY)('the override is reachable, and it still says what it let through', async () => {
  // The escape hatch has to work from a deploy, which is the whole reason the
  // gate was allowed to block again — deploy-bundle.sh forwards this variable.
  // It must let the deploy proceed WITHOUT going quiet: an operator who
  // overrode a schema mismatch deliberately still needs the list in the log.
  await withScratchDb(async (dbUrl, pg) => {
    await seedForeignWatermark(pg);
    const proc = runMigrator(dbUrl, { PT_MIGRATE_ALLOW_SKIPPED: '1' });
    const [, err, code] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ]);
    expect(code).toBe(0);
    expect(err).toContain('WAS SILENTLY SKIPPED');
    expect(err).toContain('continuing anyway');
  });
}, 60_000);

test.skipIf(!DB_READY)('a fresh database still migrates and still reports success', async () => {
  // The guard must not turn a normal deploy into a failure. A genuinely empty
  // ledger has no watermark, every entry applies, and nothing is missing.
  await withScratchDb(async (dbUrl, pg) => {
    const proc = runMigrator(dbUrl);
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(code).toBe(0);
    expect(out).toContain('up to date');
    const [{ n }] = await pg<{ n: number }[]>`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`;
    expect(n).toBe(migrations.length);
    // It names what it applied, so a deploy log shows the migration ran.
    expect(out).toContain(`[migrate] applied ${migrations.length}: `);
    const again = runMigrator(dbUrl);
    const [out2, code2] = await Promise.all([new Response(again.stdout).text(), again.exited]);
    expect(code2).toBe(0);
    expect(out2).toContain('[migrate] nothing to apply; up to date');
  });
}, 120_000);


test.skipIf(!DB_READY)('a migration renumbered after this database applied it is recorded, not re-run', async () => {
  // The other half of the same disagreement: drizzle decides by timestamp and
  // records by hash. Raising an entry's `when` -- the only fix when another
  // branch landed a later one first -- makes drizzle re-run SQL whose hash is
  // already in the ledger, and the second run dies on "already exists", which
  // reads like a broken migration rather than a moved one.
  await withScratchDb(async (dbUrl, pg) => {
    const first = runMigrator(dbUrl);
    expect(await first.exited).toBe(0);
    // The entry the journal places last in time, whatever order the files are
    // read in.
    const last = migrations.reduce((a, b) => (a.folderMillis > b.folderMillis ? a : b));
    const before = await pg<{ created_at: string }[]>`
      SELECT created_at FROM drizzle.__drizzle_migrations WHERE hash = ${last.hash}`;
    expect(Number(before[0]!.created_at)).toBe(last.folderMillis);

    // Put the ledger BELOW the journal for that entry, which is the state a
    // renumber leaves behind: same SQL, same hash, a later `when`.
    await pg`UPDATE drizzle.__drizzle_migrations SET created_at = ${last.folderMillis - 1000}
              WHERE hash = ${last.hash}`;
    const proc = runMigrator(dbUrl);
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(code).toBe(0);
    expect(out).toContain('was renumbered after this database applied it');
    expect(out).toContain('recorded at its new position instead of re-running it');
    // Recorded at the journal's position, and still exactly one row for it.
    const after = await pg<{ n: number; created_at: string }[]>`
      SELECT count(*)::int AS n, max(created_at) AS created_at FROM drizzle.__drizzle_migrations
       WHERE hash = ${last.hash}`;
    expect(after[0]!.n).toBe(1);
    expect(Number(after[0]!.created_at)).toBe(last.folderMillis);
  });
}, 120_000);
