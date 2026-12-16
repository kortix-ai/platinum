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

// A 4 vCPU browser (config.ts browserVcpuFor) is a 4 vCPU, 4 GiB sandbox: the org's per-sandbox caps must
// take it, or every browser create of the org is refused at the sandbox create. Caps: the org's own, else
// its tier's (free 2 vCPU/2048 MB, pro 8/16384, enterprise 16/32768), else the platform's.
dbTest('browserVcpu 4 is taken only with per-sandbox caps that fit it, and the caps then never drop below it', async () => {
  const FREE = `org_override_free_${process.pid}`;
  await patchOrgOverride(FREE, { set: { tier: 'free' } }, 'test');
  await expect(patchOrgOverride(FREE, { set: { browserVcpu: 4 } }, 'test'))
    .rejects.toThrow('browserVcpu 4 needs the org\'s per-sandbox caps at 4 vCPU and 4096 MB or more (they are 2 vCPU, 2048 MB)');
  // An enterprise org whose own maxCpu (3) is below it: its own cap wins over its tier's (16).
  await patchOrgOverride(ORG, { set: { maxCpu: 3 } }, 'test');
  await expect(patchOrgOverride(ORG, { set: { browserVcpu: 4 } }, 'test')).rejects.toThrow('they are 3 vCPU');
  expect(current()[FREE].browserVcpu).toBeUndefined();
  await patchOrgOverride(FREE, { set: { browserVcpu: 4, maxCpu: 4, maxRamMb: 4096 } }, 'test');
  expect([current()[FREE].browserVcpu, current()[FREE].maxCpu, current()[FREE].maxRamMb]).toEqual([4, 4, 4096]);
  await expect(patchOrgOverride(FREE, { set: { maxRamMb: 2048 } }, 'test')).rejects.toThrow('needs the org\'s per-sandbox caps');
  await expect(patchOrgOverride(FREE, { unset: ['maxCpu'] }, 'test')).rejects.toThrow('they are 2 vCPU');
  // A pro org's tier takes it as it is.
  await patchOrgOverride(OTHER, { set: { browserVcpu: 4 } }, 'test');
  expect(current()[OTHER].browserVcpu).toBe(4);
  // Back to 2: the caps are the org's own business again.
  await patchOrgOverride(FREE, { unset: ['browserVcpu', 'maxCpu', 'maxRamMb'] }, 'test');
  await patchOrgOverride(OTHER, { unset: ['browserVcpu'] }, 'test');
  expect([current()[FREE].browserVcpu, current()[OTHER].browserVcpu, current()[ORG].futureField]).toEqual([undefined, undefined, 'must-survive']);
});

// Burst vCPUs (config.ts sandboxBurstVcpusFor) read anything outside 2..8 as off: the PATCH refuses it, so a
// number stored is the burst given, and unsetting it is the way off.
dbTest('sandboxBurstVcpus is taken from 2 to 8 vCPUs only, and unset turns it off', async () => {
  for (const bad of [0, 1, 9, 2.5, '4']) {
    await expect(patchOrgOverride(OTHER, { set: { sandboxBurstVcpus: bad } }, 'test')).rejects.toThrow('sandboxBurstVcpus must be an integer from 2 to 8');
  }
  expect(current()[OTHER].sandboxBurstVcpus).toBeUndefined();
  await patchOrgOverride(OTHER, { set: { sandboxBurstVcpus: 4 } }, 'test');
  expect(current()[OTHER].sandboxBurstVcpus).toBe(4);
  await patchOrgOverride(OTHER, { unset: ['sandboxBurstVcpus'] }, 'test');
  expect([current()[OTHER].sandboxBurstVcpus, current()[ORG].futureField]).toEqual([undefined, 'must-survive']);
});

// Burst RAM (config.ts sandboxBurstRamMbFor) reads anything outside 2048..16384 MiB as off: the PATCH refuses it, so
// a number stored is the guest RAM given, and unsetting it is the way off.
dbTest('sandboxBurstRamMb is taken from 2048 to 16384 MiB only, and unset turns it off', async () => {
  for (const bad of [0, 1024, 2047, 16385, 32768, 4096.5, '16384']) {
    await expect(patchOrgOverride(OTHER, { set: { sandboxBurstRamMb: bad } }, 'test')).rejects.toThrow('sandboxBurstRamMb must be an integer from 2048 to 16384 MiB');
  }
  expect(current()[OTHER].sandboxBurstRamMb).toBeUndefined();
  await patchOrgOverride(OTHER, { set: { sandboxBurstRamMb: 16384 } }, 'test');
  expect(current()[OTHER].sandboxBurstRamMb).toBe(16384);
  await patchOrgOverride(OTHER, { unset: ['sandboxBurstRamMb'] }, 'test');
  expect([current()[OTHER].sandboxBurstRamMb, current()[ORG].futureField]).toEqual([undefined, 'must-survive']);
});

// Browser burst vCPUs (config.ts browserBurstVcpusFor) read anything outside 3..8 as off (2 is a browser's own size):
// the PATCH refuses it, so a number stored is the burst given, and unsetting it is the way off.
dbTest('browserBurstVcpus is taken from 3 to 8 vCPUs only, and unset turns it off', async () => {
  for (const bad of [0, 2, 9, 3.5, '4']) {
    await expect(patchOrgOverride(OTHER, { set: { browserBurstVcpus: bad } }, 'test')).rejects.toThrow('browserBurstVcpus must be an integer from 3 to 8');
  }
  expect(current()[OTHER].browserBurstVcpus).toBeUndefined();
  await patchOrgOverride(OTHER, { set: { browserBurstVcpus: 4 } }, 'test');
  expect(current()[OTHER].browserBurstVcpus).toBe(4);
  // Not above the org's browsers (4 vCPU ones): it would never burst, so it is refused, either order.
  await expect(patchOrgOverride(OTHER, { set: { browserVcpu: 4, maxCpu: 4, maxRamMb: 8192 } }, 'test')).rejects.toThrow('browserBurstVcpus 4 is not above this org\'s 4 vCPU browsers');
  expect(current()[OTHER].browserVcpu).toBeUndefined();
  await patchOrgOverride(OTHER, { set: { browserBurstVcpus: 8, browserVcpu: 4, maxCpu: 4, maxRamMb: 8192 } }, 'test');
  await expect(patchOrgOverride(OTHER, { set: { browserBurstVcpus: 3 } }, 'test')).rejects.toThrow('browserBurstVcpus 3 is not above this org\'s 4 vCPU browsers');
  expect(current()[OTHER].browserBurstVcpus).toBe(8);
  await patchOrgOverride(OTHER, { unset: ['browserBurstVcpus', 'browserVcpu', 'maxCpu', 'maxRamMb'] }, 'test');
  expect([current()[OTHER].browserBurstVcpus, current()[OTHER].browserVcpu, current()[ORG].futureField]).toEqual([undefined, undefined, 'must-survive']);
});
