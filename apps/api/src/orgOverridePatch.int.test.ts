// Real PostgreSQL coverage for Admin's per-organization limits patch.  The
// important property is not that a JSON spread looks right in source: two
// concurrent writers must retain each other's fields under a database lock.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';
import { cfgJson, K, loadConfig, orgMayUseRegion, patchOrgOverride, setConfig } from './config';
import { adminRoute } from './api/admin';

let pg: ReturnType<typeof postgres> | null = null;
let saved: Array<{ key: string; value: unknown; updated_by: string | null }> = [];
let ORG = '';
const OTHER = `org_override_other_${process.pid}`;

const current = () => cfgJson<Record<string, Record<string, unknown>>>(K.ORG_OVERRIDES) || {};
const adminApp = new Hono<{ Variables: { auth: any } }>();
adminApp.use('*', async (c, next) => {
  c.set('auth', { role: 'admin', orgId: ORG, userId: 'usr_org_override_patch', apiKeyId: 'key_org_override_patch' });
  await next();
});
adminApp.route('/a', adminRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  saved = await pg`SELECT key, value, updated_by FROM app_config WHERE key = ${K.ORG_OVERRIDES}` as any;
  await setConfig(K.ORG_OVERRIDES, {
    [ORG]: {
      tier: 'enterprise', apps: true,
      maxCpu: 3, maxTotalDiskGb: 70,
      futureField: 'must-survive',
    },
    [OTHER]: { tier: 'pro', apps: true },
  }, 'orgOverridePatch.int.test');
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM app_config WHERE key = ${K.ORG_OVERRIDES}`;
  for (const row of saved) {
    await pg`INSERT INTO app_config (key, value, updated_at, updated_by)
      VALUES (${row.key}, ${pg.json(row.value as any)}, NOW(), ${row.updated_by})`;
  }
  if (ORG) await cleanupOrg(pg, ORG);
  await loadConfig();
  await pg.end();
});

dbTest('grant, revoke, quota patch, and resets preserve every unrelated field', async () => {
  await patchOrgOverride(ORG, { set: { apps: false } }, 'test');
  expect(current()[ORG]).toMatchObject({ tier: 'enterprise', apps: false, maxCpu: 3, maxTotalDiskGb: 70, futureField: 'must-survive' });

  await patchOrgOverride(ORG, { set: { maxTotalRamMb: 42 } }, 'test');
  await patchOrgOverride(ORG, { unset: ['maxTotalDiskGb', 'maxTotalRamMb'] }, 'test');
  expect(current()[ORG]).toMatchObject({ tier: 'enterprise', apps: false, maxCpu: 3, futureField: 'must-survive' });
  expect(current()[ORG]?.maxTotalDiskGb).toBeUndefined();

  await patchOrgOverride(ORG, { set: { apps: true } }, 'test');
  expect(current()[ORG]).toMatchObject({ tier: 'enterprise', apps: true, maxCpu: 3, futureField: 'must-survive' });
  expect(current()[OTHER]).toEqual({ tier: 'pro', apps: true });
});

dbTest('an unknown historical field can be removed but cannot be written', async () => {
  const before = current();
  await patchOrgOverride(ORG, { unset: ['futureField'] }, 'cleanup');
  expect(current()[ORG]?.futureField).toBeUndefined();
  await expect(patchOrgOverride(ORG, { set: { futureField: 'overwrite' } }, 'test')).rejects.toThrow(/not patchable/);
  await setConfig(K.ORG_OVERRIDES, before, 'test-restore');
});

dbTest('concurrent product and tier writes serialize and retain both changes', async () => {
  await Promise.all([
    patchOrgOverride(ORG, { set: { apps: false, maxCpu: 9 } }, 'writer-apps'),
    patchOrgOverride(ORG, { set: { maxTotalDiskGb: 20 } }, 'writer-disk'),
    patchOrgOverride(ORG, { set: { tier: 'pro' }, unset: ['inflight', 'templates'] }, 'writer-tier'),
  ]);
  expect(current()[ORG]).toMatchObject({
    tier: 'pro', apps: false, maxCpu: 9, maxTotalDiskGb: 20, futureField: 'must-survive',
  });
});

dbTest('malformed or unowned patches are refused without changing the stored map', async () => {
  const before = JSON.parse(JSON.stringify(current()));
  await expect(patchOrgOverride(ORG, { set: { apps: 'yes' as any } }, 'test')).rejects.toThrow(/boolean/);
  await expect(patchOrgOverride(ORG, { set: { futureField: 'overwrite' } }, 'test')).rejects.toThrow(/not patchable/);
  await expect(patchOrgOverride(ORG, { set: { tier: 'pro' }, unset: ['tier'] }, 'test')).rejects.toThrow(/only once/);
  expect(current()).toEqual(before);
});

dbTest('Admin endpoint rejects stale whole-map saves and patches one organization', async () => {
  const stale = await adminApp.request('/a/config/limits.org_overrides', {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: {} }),
  });
  expect(stale.status).toBe(409);
  const wholeReset = await adminApp.request('/a/config/limits.org_overrides', { method: 'DELETE' });
  expect(wholeReset.status).toBe(409);
  expect(current()[ORG]?.futureField).toBe('must-survive');
  expect(current()[OTHER]).toEqual({ tier: 'pro', apps: true });
  const grant = await adminApp.request(`/a/org-overrides/${ORG}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ set: { apps: true } }),
  });
  expect(grant.status).toBe(200);
  expect(current()[ORG]?.apps).toBe(true);
  const malformed = await adminApp.request(`/a/org-overrides/${ORG}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ set: { apps: 'yes' } }),
  });
  expect(malformed.status).toBe(400);
});

dbTest('region grant and revocation preserve EU access, other orgs and concurrent quotas', async () => {
  const beforeOther = structuredClone(current()[OTHER]);
  const patch = (regions: unknown) => adminApp.request(`/a/org-overrides/${ORG}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ set: { regions } }),
  });
  const [grant] = await Promise.all([
    patch(['us-east']), patchOrgOverride(ORG, { set: { maxCpu: 7 } }, 'concurrent-quota'),
  ]);
  expect(grant.status).toBe(200);
  expect(current()[ORG]).toMatchObject({ regions: ['us-east'], maxCpu: 7, futureField: 'must-survive' });
  expect(orgMayUseRegion(ORG, 'eu-west')).toBe(true);
  expect(orgMayUseRegion(ORG, 'us-east')).toBe(true);
  expect(orgMayUseRegion(OTHER, 'us-east')).toBe(false);
  expect((await patch([])).status).toBe(200);
  expect(orgMayUseRegion(ORG, 'us-east')).toBe(false);
  expect(orgMayUseRegion(ORG, 'eu-west')).toBe(true);
  expect(current()[OTHER]).toEqual(beforeOther);
  for (const invalid of ['us-east', ['unknown'], [null]]) expect((await patch(invalid)).status).toBe(400);
});

// Each writer awaits a reload of this node's cache after it commits. Two
// reloads in flight at once used to race: whichever FINISHED last won, even
// when it had read the older snapshot, so a writer could return with the cache
// missing its own write (or a concurrent one) until the next refresh tick.
dbTest('every writer returns with this node\'s cache holding its write and every write before it', async () => {
  const mine = (field: string, value: number) =>
    patchOrgOverride(ORG, { set: { [field]: value } }, `reload-order-${field}`)
      .then(() => expect(current()[ORG]?.[field]).toBe(value));
  for (let i = 1; i <= 25; i++) {
    await Promise.all([mine('maxCpu', i), mine('maxTotalDiskGb', 100 + i), mine('maxTotalRamMb', 1000 + i)]);
    expect(current()[ORG]).toMatchObject({ maxCpu: i, maxTotalDiskGb: 100 + i, maxTotalRamMb: 1000 + i });
  }
  await patchOrgOverride(ORG, { unset: ['maxTotalRamMb'] }, 'reload-order-cleanup');
});
