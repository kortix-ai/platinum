// Every REGIONAL table must be publishable by logical replication: an EU
// regional database is seeded from the home database by a publication of the
// regional tables (docs/multi-region-db.md, eu-regional-db-plan.md). A table
// without a primary key and with the default replica identity replicates its
// INSERTs, but its UPDATEs and DELETEs then fail on the publisher ("cannot
// update table ... because it does not have a replica identity"). That would
// break the write path the moment a publication includes it.
// sandbox_idempotency_keys was the one such table (2026-10-16).
import { expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from './test/integration';
import { REGIONAL_TABLES } from './db/ownership';

dbTest('every REGIONAL table has a replica identity a publication can use', async () => {
  if (!DB_READY) return;
  const pg = intPg(1);
  try {
    const rows = await pg<{ relname: string; replident: string; has_pk: boolean }[]>`
      SELECT c.relname, c.relreplident::text AS replident,
             EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary) AS has_pk
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
       WHERE c.relkind IN ('r', 'p') AND c.relname = ANY(${[...REGIONAL_TABLES]})`;
    expect(rows.length).toBeGreaterThan(50);  // the list resolved against the real schema
    // 'd' (default) is usable only with a primary key; 'i' (index) and 'f' (full) always are; 'n' never is.
    const unusable = rows.filter((r) => r.replident === 'n' || (r.replident === 'd' && !r.has_pk)).map((r) => r.relname);
    expect(unusable).toEqual([]);
    const idem = rows.find((r) => r.relname === 'sandbox_idempotency_keys');
    expect(idem?.replident).toBe('i');
  } finally {
    await pg.end();
  }
});
