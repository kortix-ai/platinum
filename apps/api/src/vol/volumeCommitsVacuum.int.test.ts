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

// volume_commit_uploads carries the growth-since-sweep read of every stored-bytes
// budget (migrations/2026-11-14-volume-commit-uploads-autovacuum.sql). PROD
// 2026-11-14: untuned, it went 35 h without a vacuum, one volume's read made
// 411,793 heap fetches, and Kortix's org read passed the 30 s timeout (limits
// and uploads 503). The guard: a fixed insert trigger, not a share of the table.
dbTest('the migrated volume_commit_uploads wakes autovacuum every 5,000 inserted rows', async () => {
  const [row] = await pg!`SELECT reloptions FROM pg_class WHERE oid = 'volume_commit_uploads'::regclass` as any[];
  const opts = new Map<string, string>((row?.reloptions ?? []).map((o: string) => o.split('=') as [string, string]));
  expect(Number(opts.get('autovacuum_vacuum_insert_scale_factor'))).toBe(0);
  expect(Number(opts.get('autovacuum_vacuum_insert_threshold'))).toBeLessThanOrEqual(5000);
  expect(Number(opts.get('autovacuum_vacuum_scale_factor'))).toBeLessThanOrEqual(0.02);
});

// volume_chunks is vacuumed in small, frequent passes
// (migrations/2026-11-22-volume-chunks-autovacuum.sql). PROD 2026-11-22: at the
// default 20% scale factor it waited for 37.8M dead tuples on a 170M-row,
// 89 GB table; that autovacuum started at 10:00:52 UTC and the request pool
// stalled for six minutes. The guard: the migrated table wakes autovacuum at
// 1% dead or inserted rows.
dbTest('the migrated volume_chunks wakes autovacuum at 1% dead or inserted rows', async () => {
  const [row] = await pg!`SELECT reloptions FROM pg_class WHERE oid = 'volume_chunks'::regclass` as any[];
  const opts = new Map<string, string>((row?.reloptions ?? []).map((o: string) => o.split('=') as [string, string]));
  expect(Number(opts.get('autovacuum_vacuum_scale_factor'))).toBeLessThanOrEqual(0.01);
  expect(Number(opts.get('autovacuum_vacuum_insert_scale_factor'))).toBeLessThanOrEqual(0.01);
  expect(Number(opts.get('autovacuum_vacuum_threshold'))).toBeLessThanOrEqual(100000);
});
