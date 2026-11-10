// sandbox_deletions is vacuumed often enough that the watermark close-out's
// candidate scan stays index-only (migrations/2026-11-10-sandbox-deletions-autovacuum.sql).
//
// PROD 2026-11-10: append-only, last autovacuumed five days earlier, 17% of its
// pages not all-visible; the scan's heap fetches took it from 6-9 s to 19-33 s
// in IO/DataFileRead every 5 minutes. The setting lives in the catalogue, so the
// guard is that the migrated database carries it.
//
// Run:
//   DATABASE_URL=... bun test src/sandboxDeletionsVacuum.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';

let pg: ReturnType<typeof postgres> | null = null;
beforeAll(() => { if (DB_READY) pg = intPg(); });
afterAll(async () => { await pg?.end(); });

dbTest('the migrated sandbox_deletions wakes an insert vacuum every 1,000 new rows', async () => {
  const [row] = await pg!`SELECT reloptions FROM pg_class WHERE oid = 'sandbox_deletions'::regclass` as any[];
  const opts = new Map<string, string>((row?.reloptions ?? []).map((o: string) => o.split('=') as [string, string]));
  expect(Number(opts.get('autovacuum_vacuum_insert_scale_factor'))).toBe(0);
  expect(Number(opts.get('autovacuum_vacuum_insert_threshold'))).toBeLessThanOrEqual(1000);
});
