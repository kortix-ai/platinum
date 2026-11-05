// volume_commits is vacuumed often enough that the retention read stays
// index-only (migrations/2026-11-03-volume-commits-autovacuum.sql).
//
// PROD 2026-11-03: with the default 20% scale factor the visibility map was
// half stale and one volume's retention read made 27,150 heap fetches (8.4 s);
// each hourly pass ended with the request pool stalled. The setting lives in
// the catalogue, so the guard is that the migrated database carries it.
//
// Run:
//   DATABASE_URL=... bun test src/vol/volumeCommitsVacuum.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';

let pg: ReturnType<typeof postgres> | null = null;
beforeAll(() => { if (DB_READY) pg = intPg(); });
afterAll(async () => { await pg?.end(); });

dbTest('the migrated volume_commits wakes autovacuum at 2% dead or 1% inserted rows', async () => {
  const [row] = await pg!`SELECT reloptions FROM pg_class WHERE oid = 'volume_commits'::regclass` as any[];
  const opts = new Map<string, string>((row?.reloptions ?? []).map((o: string) => o.split('=') as [string, string]));
  expect(Number(opts.get('autovacuum_vacuum_scale_factor'))).toBeLessThanOrEqual(0.02);
  expect(Number(opts.get('autovacuum_vacuum_insert_scale_factor'))).toBeLessThanOrEqual(0.01);
  expect(Number(opts.get('autovacuum_vacuum_threshold'))).toBeLessThanOrEqual(1000);
  expect(Number(opts.get('autovacuum_vacuum_insert_threshold'))).toBeLessThanOrEqual(1000);
});
