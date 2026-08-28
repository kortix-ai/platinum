// Real PostgreSQL coverage for Admin's per-organization limits patch.  The
// important property is not that a JSON spread looks right in source: two
// concurrent writers must retain each other's fields under a database lock.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';
import { cfgJson, K, loadConfig, patchOrgOverride, setConfig } from './config';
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
      tier: 'enterprise', volumes: true, localVolumes: true,
      localVolumeMaxCount: 3, sharedVolumeMaxCount: 7,
      futureField: 'must-survive',
    },
    [OTHER]: { tier: 'pro', sharedVolumes: true },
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
  await patchOrgOverride(ORG, { set: { sharedVolumes: true } }, 'test');
  expect(current()[ORG]).toMatchObject({ tier: 'enterprise', volumes: true, localVolumes: true, sharedVolumes: true, localVolumeMaxCount: 3, sharedVolumeMaxCount: 7, futureField: 'must-survive' });

  await patchOrgOverride(ORG, { set: { sharedVolumeMaxTotalGiB: 42 } }, 'test');
  await patchOrgOverride(ORG, { unset: ['sharedVolumeMaxCount', 'sharedVolumeMaxTotalGiB'] }, 'test');
  expect(current()[ORG]).toMatchObject({ tier: 'enterprise', volumes: true, localVolumes: true, sharedVolumes: true, localVolumeMaxCount: 3, futureField: 'must-survive' });

  await patchOrgOverride(ORG, { set: { sharedVolumes: false } }, 'test');
  expect(current()[ORG]).toMatchObject({ tier: 'enterprise', volumes: true, localVolumes: true, sharedVolumes: false, localVolumeMaxCount: 3, futureField: 'must-survive' });
  expect(current()[OTHER]).toEqual({ tier: 'pro', sharedVolumes: true });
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
    patchOrgOverride(ORG, { set: { sharedVolumes: true, sharedVolumeMaxCount: 9 } }, 'writer-shared'),
    patchOrgOverride(ORG, { set: { localVolumeMaxTotalGiB: 20 } }, 'writer-local'),
    patchOrgOverride(ORG, { set: { tier: 'pro' }, unset: ['inflight', 'templates'] }, 'writer-tier'),
  ]);
  expect(current()[ORG]).toMatchObject({
    tier: 'pro', sharedVolumes: true, localVolumes: true, sharedVolumeMaxCount: 9,
    localVolumeMaxCount: 3, localVolumeMaxTotalGiB: 20, futureField: 'must-survive',
  });
});

dbTest('malformed or unowned patches are refused without changing the stored map', async () => {
  const before = JSON.parse(JSON.stringify(current()));
  await expect(patchOrgOverride(ORG, { set: { sharedVolumes: 'yes' as any } }, 'test')).rejects.toThrow(/boolean/);
  await expect(patchOrgOverride(ORG, { set: { futureField: 'overwrite' } }, 'test')).rejects.toThrow(/not patchable/);
  await expect(patchOrgOverride(ORG, { set: { tier: 'pro' }, unset: ['tier'] }, 'test')).rejects.toThrow(/only once/);
  expect(current()).toEqual(before);
});

dbTest('Admin endpoint rejects stale whole-map saves and exposes raw grant state', async () => {
  const stale = await adminApp.request('/a/config/limits.org_overrides', {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: {} }),
  });
  expect(stale.status).toBe(409);
  const wholeReset = await adminApp.request('/a/config/limits.org_overrides', { method: 'DELETE' });
  expect(wholeReset.status).toBe(409);
  expect(current()[ORG]?.futureField).toBe('must-survive');
  expect(current()[OTHER]).toEqual({ tier: 'pro', sharedVolumes: true });
  const grant = await adminApp.request(`/a/org-overrides/${ORG}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ set: { sharedVolumes: true } }),
  });
  expect(grant.status).toBe(200);
  const effective = await adminApp.request(`/a/shared-volume-limits.json?org_id=${ORG}`);
  expect(effective.status).toBe(200);
  expect((await effective.json() as any).granted).toBe(true);
  const malformed = await adminApp.request(`/a/org-overrides/${ORG}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ set: { sharedVolumes: 'yes' } }),
  });
  expect(malformed.status).toBe(400);
});
