import { expect, test } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { DB_READY } from '../test/integration';
import { url } from './client';

const folder = new URL('../../drizzle/migrations/', import.meta.url).pathname;
const migrations = readMigrationFiles({ migrationsFolder: folder });
const old = migrations.findIndex(m => m.folderMillis === 1788735610822);
test.skipIf(!DB_READY)('applied legacy request receipts survive forward policy migration and rerun', async () => {
  expect(migrations[old]!.hash).toBe('4974eed9edf2db5f642b76b8d81f04af944a15533e12988ecc8410a23a676172');
  const name = `request_upgrade_test_${process.pid}_${Date.now()}`;
  const admin = postgres(url, { max: 1 });
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  const u = new URL(url); u.pathname = '/' + name;
  const pg = postgres(u.toString(), { max: 1, onnotice() {} });
  try {
    await pg.unsafe('CREATE SCHEMA drizzle');
    await pg.unsafe('CREATE TABLE drizzle.__drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint)');
    await pg.begin(async tx => {
      for (const m of migrations.slice(0, old + 1)) {
        for (const statement of m.sql) await tx.unsafe(statement);
        await tx`INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES (${m.hash}, ${m.folderMillis})`;
      }
      await tx`INSERT INTO billing_request_watermarks
        VALUES ('legacy', 'deleted-org', 'deleted-sandbox', 'deleted-user', '2026-08-31T23:00:00Z', 7, false, 123)`;
    });
    await migrate(drizzle(pg), { migrationsFolder: folder });
    await migrate(drizzle(pg), { migrationsFolder: folder });
    const [receipt] = await pg`SELECT * FROM billing_request_watermarks WHERE id = 'legacy'`;
    expect(Number(receipt.quantity)).toBe(123);
    expect(Number(receipt.unit_price_micros)).toBe(7);
    expect(receipt.org_id).toBe('deleted-org');
    expect(receipt.accumulators_enabled).toBeNull();
    expect(receipt.enforced).toBeNull();
    const [count] = await pg`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`;
    expect(count.n).toBe(migrations.length);
  } finally {
    await pg.end();
    await admin.unsafe(`DROP DATABASE "${name}"`);
    await admin.end();
  }
}, 30_000);
