import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';
import { selectSharedVolumeUsageOrgIds } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
const ORGS = [
  'org_sv_reconcile_fair_a',
  'org_sv_reconcile_fair_b',
  'org_sv_reconcile_fair_c',
  'org_sv_reconcile_fair_d',
] as const;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  for (const orgId of ORGS) {
    await makeOrg(pg, { id: orgId });
    await pg`
      INSERT INTO volumes (id, org_id, name, type, size_gb, state, created_at)
      VALUES (${`vol_${orgId}`}, ${orgId}, ${`volume-${orgId}`}, 'shared', 1, 'available', NOW())
    `;
  }

  await pg`
    INSERT INTO shared_volume_usage_reconciliation (org_id, checked_at)
    VALUES
      (${ORGS[0]}, NOW() - INTERVAL '1 hour'),
      (${ORGS[1]}, NOW() - INTERVAL '2 hours')
  `;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM volumes WHERE org_id IN ${pg(ORGS)}`;
  await pg`DELETE FROM shared_volume_usage_reconciliation WHERE org_id IN ${pg(ORGS)}`;
  for (const orgId of ORGS) await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('usage reconciliation prioritizes never-checked orgs then rotates by oldest checked time', async () => {
  const firstOrder = (await selectSharedVolumeUsageOrgIds(10_000)).map((row) => row.org_id);
  expect(firstOrder.indexOf(ORGS[2])).toBeLessThan(firstOrder.indexOf(ORGS[1]));
  expect(firstOrder.indexOf(ORGS[3])).toBeLessThan(firstOrder.indexOf(ORGS[1]));
  expect(firstOrder.indexOf(ORGS[1])).toBeLessThan(firstOrder.indexOf(ORGS[0]));

  await pg!`
    INSERT INTO shared_volume_usage_reconciliation (org_id, checked_at)
    VALUES (${ORGS[2]}, NOW()), (${ORGS[3]}, NOW())
  `;

  const secondOrder = (await selectSharedVolumeUsageOrgIds(10_000)).map((row) => row.org_id);
  expect(secondOrder.indexOf(ORGS[1])).toBeLessThan(secondOrder.indexOf(ORGS[0]));
  expect(secondOrder.indexOf(ORGS[0])).toBeLessThan(secondOrder.indexOf(ORGS[2]));
  expect(secondOrder.indexOf(ORGS[0])).toBeLessThan(secondOrder.indexOf(ORGS[3]));
});
