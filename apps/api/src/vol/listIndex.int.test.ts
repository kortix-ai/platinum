// The volume list pages by id within an org. Without an (org_id, id) index the
// planner either sorts the whole org per page or walks the primary key across
// every org's rows; with 10k volumes in one org that is the difference between
// a page and the table.
import { afterAll, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

const pg = intPg();
let org = '', other = '';
afterAll(async () => {
  if (DB_READY && org) {
    await pg`DELETE FROM volumes WHERE org_id IN (${org}, ${other})`;
    await cleanupOrg(pg, org);
    await cleanupOrg(pg, other);
  }
  await pg.end();
});

dbTest('a page of the volume list is read from the (org_id, id) index, never a whole-org sort', async () => {
  org = await makeOrg(pg);
  other = await makeOrg(pg);
  // Another org's volumes sort after this one's: a primary-key walk would
  // have to step over all of them.
  const ins = (o: string, lead: string, n: number) => pg`
    INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format)
    SELECT 'vol_' || ${lead} || lpad(upper(to_hex(g)), 25, '0'), ${o}, 'v' || g, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1
      FROM generate_series(1, ${n}::int) g`;
  await ins(org, '0', 300);
  await ins(other, 'Z', 5000);
  // The index is built by the hand lane, CONCURRENTLY; apply that file as
  // written (idempotent) so the test exercises the shipped statement.
  await pg.unsafe(readFileSync(
    new URL('../../migrations/2026-10-08-volumes-org-live-id-index.sql', import.meta.url), 'utf8'));
  await pg`ANALYZE volumes`;
  const plan = await pg.begin(async (tx) => {
    await tx`SET LOCAL enable_seqscan = off`;
    await tx`SET LOCAL enable_bitmapscan = off`;
    const [r] = await tx`EXPLAIN (FORMAT JSON) SELECT * FROM volumes
       WHERE org_id = ${org} AND driver = 'vold' AND deleted_at IS NULL AND temporary = false
       ORDER BY id DESC LIMIT 101`;
    return JSON.stringify((r as any)['QUERY PLAN']);
  });
  expect(plan).toContain('"Index Name":"volumes_vold_org_live_id_idx"');
  expect(plan).not.toContain('"Node Type":"Sort"');
});
