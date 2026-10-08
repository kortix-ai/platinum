// The dashboard loads the newest volumes and finds the rest through `q`: a
// volume past the loaded pages must be findable, or it is silently hidden.
import { afterAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

const pg = intPg();
let org = '';
afterAll(async () => {
  if (DB_READY && org) {
    await pg`DELETE FROM volumes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});

dbTest('q finds a volume past the first pages by part of its name or the start of its id, and pages', async () => {
  const { listVolumes } = await import('./service');
  org = await makeOrg(pg);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format)
           SELECT 'vol_' || lpad(upper(to_hex(g)), 26, '0'), ${org}, 'data-' || g, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1
             FROM generate_series(1, 250) g`;
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format)
           VALUES ('vol_00000000000000000000000000', ${org}, 'Old_Archive', 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1)`;

  // The oldest id is on the last page of the full list.
  const first = await listVolumes(org, { limit: 100, includeTemporary: false });
  expect(first.volumes.map((v: any) => v.name)).not.toContain('Old_Archive');
  expect(first.next_cursor).not.toBeNull();

  const byName = await listVolumes(org, { limit: 100, includeTemporary: false, q: 'old_arch' });
  expect(byName.volumes.map((v: any) => v.name)).toEqual(['Old_Archive']);
  const byId = await listVolumes(org, { limit: 100, includeTemporary: false, q: 'vol_00000000000000000000000000' });
  expect(byId.volumes.map((v: any) => v.name)).toContain('Old_Archive');
  // LIKE wildcards in q are literal: '_' does not match any character.
  expect((await listVolumes(org, { limit: 100, includeTemporary: false, q: 'data_1' })).volumes).toHaveLength(0);

  // A search pages like the list.
  const p1 = await listVolumes(org, { limit: 50, includeTemporary: false, q: 'data-' });
  const p2 = await listVolumes(org, { limit: 200, includeTemporary: false, q: 'data-', before: p1.next_cursor });
  expect(p1.volumes.length + p2.volumes.length).toBe(250);
  expect(p2.next_cursor).toBeNull();
});
