import { expect, test } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { DB_READY } from '../test/integration';
import { url } from './client';
import { unapplied } from './assert-journal-applied';

const folder = new URL('../../drizzle/migrations/', import.meta.url).pathname;
const migrations = readMigrationFiles({ migrationsFolder: folder });
const old = migrations.findIndex(m => m.folderMillis === 1788735610822);
test.skipIf(!DB_READY)('main through 0069 upgrades directly to request policy schema without shared-volume draft migrations', async () => {
  const name = `request_main_upgrade_test_${process.pid}_${Date.now()}`;
  const admin = postgres(url, { max: 1 });
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  const u = new URL(url); u.pathname = '/' + name;
  const pg = postgres(u.toString(), { max: 1, onnotice() {} });
  try {
    await pg.unsafe('CREATE SCHEMA drizzle');
    await pg.unsafe('CREATE TABLE drizzle.__drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint)');
    await pg.begin(async tx => {
      for (const m of migrations.slice(0, old)) {
        for (const statement of m.sql) await tx.unsafe(statement);
        await tx`INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES (${m.hash}, ${m.folderMillis})`;
      }
    });
    expect(migrations[old - 1]!.folderMillis).toBe(1788546609147);
    await migrate(drizzle(pg), { migrationsFolder: folder });
    await migrate(drizzle(pg), { migrationsFolder: folder });
    const ledger = await pg`SELECT hash, created_at FROM drizzle.__drizzle_migrations`;
    expect(ledger.length).toBe(migrations.length);
    expect(unapplied(migrations.map((m, i) => ({ tag: String(i), when: m.folderMillis, hash: m.hash })),
      ledger.map(r => ({ hash: r.hash, created_at: Number(r.created_at) })))).toEqual([]);
    await pg`INSERT INTO billing_request_watermarks
      VALUES ('new', 'org', 'sandbox', NULL, '2026-09-01T00:00:00Z', 7, false, 5, true, true)`;
    const [receipt] = await pg`SELECT quantity, enforced FROM billing_request_watermarks WHERE id = 'new'`;
    expect(Number(receipt.quantity)).toBe(5);
    expect(receipt.enforced).toBe(true);
  } finally {
    await pg.end();
    await admin.unsafe(`DROP DATABASE "${name}"`);
    await admin.end();
  }
}, 30_000);

for (const policyAlreadyApplied of [false, true]) {
test.skipIf(!DB_READY)(`applied request receipts survive ${policyAlreadyApplied ? 'original 0082 draft rename' : 'forward policy migration'} and rerun`, async () => {
  expect(migrations[old]!.hash).toBe('4974eed9edf2db5f642b76b8d81f04af944a15533e12988ecc8410a23a676172');
  const policy = migrations[old + 1]!;
  expect(policy.folderMillis).toBe(1788814428259);
  expect(policy.hash).toBe('0b93a6b3f1be054743e5050a5c03aaa3e9b63086ceeb923a8a0a80e7662cb640');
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
      if (policyAlreadyApplied) {
        // Drizzle records only hash and timestamp, not the old 0082 filename.
        // Apply its exact original bytes to prove the renamed 0071 is skipped.
        for (const statement of policy.sql) await tx.unsafe(statement);
        await tx`INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES (${policy.hash}, ${policy.folderMillis})`;
        await tx`UPDATE billing_request_watermarks SET accumulators_enabled = true, enforced = false WHERE id = 'legacy'`;
      }
    });
    await migrate(drizzle(pg), { migrationsFolder: folder });
    await migrate(drizzle(pg), { migrationsFolder: folder });
    const [receipt] = await pg`SELECT * FROM billing_request_watermarks WHERE id = 'legacy'`;
    expect(Number(receipt.quantity)).toBe(123);
    expect(Number(receipt.unit_price_micros)).toBe(7);
    expect(receipt.org_id).toBe('deleted-org');
    expect(receipt.accumulators_enabled).toBe(policyAlreadyApplied ? true : null);
    expect(receipt.enforced).toBe(policyAlreadyApplied ? false : null);
    const [count] = await pg`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`;
    expect(count.n).toBe(migrations.length);
  } finally {
    await pg.end();
    await admin.unsafe(`DROP DATABASE "${name}"`);
    await admin.end();
  }
}, 30_000);
}
