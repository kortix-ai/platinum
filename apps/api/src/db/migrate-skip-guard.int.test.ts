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

test.skipIf(!DB_READY)('a migration skipped below the watermark fails the migrator instead of printing "up to date"', async () => {
  await withScratchDb(async (dbUrl, pg) => {
    const above = await seedForeignWatermark(pg);
    const proc = runMigrator(dbUrl);
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ]);
    expect(code).toBe(1);
    // The old behaviour, and the whole reason this exists.
    expect(out).not.toContain('up to date');
    expect(err).toContain('WAS SILENTLY SKIPPED');
    // The message has to name the watermark, because raising the entry above it
    // is the fix and an operator cannot do that without the number.
    expect(err).toContain(String(above));
    expect(err).toContain('did not reach the ledger');
    // Nothing was applied, which is the state the message describes.
    const [{ n }] = await pg<{ n: number }[]>`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`;
    expect(n).toBe(1);
  });
}, 60_000);

test.skipIf(!DB_READY)('the override is explicit, per-run, and says how much it let through', async () => {
  await withScratchDb(async (dbUrl, pg) => {
    await seedForeignWatermark(pg);
    const proc = runMigrator(dbUrl, { PT_MIGRATE_ALLOW_SKIPPED: '1' });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ]);
    expect(code).toBe(0);
    expect(err).toContain('continuing anyway: PT_MIGRATE_ALLOW_SKIPPED=1');
    expect(err).toContain(`${migrations.length} entries not applied`);
    expect(out).toContain('up to date');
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
  });
}, 120_000);
