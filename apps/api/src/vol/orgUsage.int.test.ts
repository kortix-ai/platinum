// The stored-bytes budget reads the org's unique_bytes from volume_org_usage,
// kept by triggers on volumes. A counter that drifts either refuses an org's
// writes or lets it past its budget, so it must equal the sum it replaced
// through every kind of write to volumes.
import { afterAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

const pg = intPg();
let org = '';
afterAll(async () => {
  if (DB_READY && org) {
    await pg`DELETE FROM volumes WHERE org_id = ${org}`;
    await pg`DELETE FROM volume_org_usage WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});

const counted = async () => Number((await pg`SELECT COALESCE(max(unique_bytes), 0)::bigint AS b FROM volume_org_usage WHERE org_id = ${org}`)[0]!.b);
const summed = async () => Number((await pg`SELECT COALESCE(sum(unique_bytes), 0)::bigint AS b FROM volumes
  WHERE org_id = ${org} AND driver = 'vold' AND deleted_at IS NULL AND mount_path IS DISTINCT FROM '/'`)[0]!.b);

dbTest('volume_org_usage equals the live sum through inserts, batched updates, deletes and excluded rows', async () => {
  org = await makeOrg(pg);
  const vol = (i: number) => `vol_${String(i).padStart(26, '0')}`;
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, unique_bytes, mount_path)
           SELECT 'vol_' || lpad(g::text, 26, '0'), ${org}, 'v' || g, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, g * 1000,
                  CASE WHEN g = 5 THEN '/' ELSE '/data' END
             FROM generate_series(1, 20) g`;
  expect(await counted()).toBe(await summed());
  expect(await counted()).toBe((210 - 5) * 1000);

  // The sweep's bill: a page of volumes in one statement.
  await pg`UPDATE volumes v SET unique_bytes = x.b
             FROM unnest(${[vol(1), vol(2), vol(5)]}::text[], ${['7', '0', '999']}::bigint[]) AS x(id, b)
            WHERE v.id = x.id AND v.unique_bytes IS DISTINCT FROM x.b`;
  expect(await counted()).toBe(await summed());

  // Soft delete, hard delete, a root volume and a column the sum ignores.
  await pg`UPDATE volumes SET deleted_at = now(), state = 'deleted' WHERE id = ${vol(3)}`;
  await pg`DELETE FROM volumes WHERE id = ${vol(4)}`;
  await pg`UPDATE volumes SET mount_path = '/' WHERE id = ${vol(6)}`;
  await pg`UPDATE volumes SET generation = generation + 1 WHERE org_id = ${org}`;
  expect(await counted()).toBe(await summed());

  // The budget refuses on the counted sum.
  const { assertStoredBudget } = await import('./service');
  const { volLimits } = await import('../config');
  const [row] = await pg`SELECT * FROM volumes WHERE id = ${vol(7)}`;
  const v = { id: row!.id, orgId: org, name: row!.name, maxBytes: Number(row!.max_bytes), sizeGb: 1, uniqueBytes: Number(row!.unique_bytes) } as any;
  await expect(assertStoredBudget(v, 1)).resolves.toBeUndefined();
  const l = volLimits(org);
  // Past any factor the config allows (vol.stored_bytes_factor max 100).
  const orgCap = l.volMaxCount * l.volMaxGiB * 1024 ** 3 * 100;
  await pg`UPDATE volume_org_usage SET unique_bytes = ${orgCap} WHERE org_id = ${org}`;
  await expect(assertStoredBudget(v, 1)).rejects.toMatchObject({ code: 'quota_exceeded' });
});
