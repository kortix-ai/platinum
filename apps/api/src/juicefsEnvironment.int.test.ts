import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { DB_READY, dbTest, intPg } from './test/integration';
import { readyJuicefsConfigFingerprint, juicefsRecoveryHostSqlGate } from './juicefsHostCapability';
import { db } from './db/client';
import { hosts } from './db/schema';
import { makeHost } from './test/factories';
import { and, eq } from 'drizzle-orm';
import { cfgBool, cfgJson, K, loadConfig, setConfig, juicefsVolumesEnabled, juicefsVolumeEnabledOrgIds } from './config';
import { Hono } from 'hono';
import { juicefsRecoveryAdminRoute } from './api/juicefsRecoveryAdmin';

const lanes = ['development', 'staging', 'production'] as const;
const bootstrap = 'e'.repeat(64);
const fingerprints = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)];
const prior = { PT_JUICEFS_ENVIRONMENT: process.env.PT_JUICEFS_ENVIRONMENT,
  PT_JUICEFS_FILESYSTEM_NAME: process.env.PT_JUICEFS_FILESYSTEM_NAME,
  PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: process.env.PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT };
let pg: ReturnType<typeof postgres>;
const hostIds: string[] = [];
beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  for (const [i, lane] of lanes.entries()) {
    const host = await makeHost(pg, { state: 'ready' }); hostIds.push(host);
    await pg`INSERT INTO juicefs_filesystem_bootstraps
      (namespace, bootstrap_config_fingerprint, config_fingerprint, storage_identity_hash, filesystem_name, filesystem_uuid, state)
      VALUES (${lane}, ${bootstrap}, ${fingerprints[i]}, ${'d'.repeat(64)}, ${`test-${lane}`}, '550e8400-e29b-41d4-a716-446655440000', 'ready')`;
    await pg`INSERT INTO juicefs_host_enrollments (namespace, host_id, operation_id, state)
      VALUES (${lane}, ${host}, ${`environment-test-${host}`}, 'succeeded')`;
  }
  process.env.PT_JUICEFS_FILESYSTEM_NAME = 'test-lane';
  process.env.PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT = bootstrap;
});
afterAll(async () => {
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  if (!pg) return;
  await pg`DELETE FROM juicefs_host_enrollments WHERE host_id = ANY(${hostIds})`;
  await pg`DELETE FROM hosts WHERE id = ANY(${hostIds})`;
  await pg`DELETE FROM juicefs_filesystem_bootstraps WHERE bootstrap_config_fingerprint = ${bootstrap}`;
  await pg.end();
});
for (const [i, lane] of lanes.entries()) {
  dbTest(`${lane} selects only its bootstrap and enrolled recovery hosts`, async () => {
    process.env.PT_JUICEFS_ENVIRONMENT = lane;
    expect(await readyJuicefsConfigFingerprint()).toBe(fingerprints[i]);
    for (const [j, hostId] of hostIds.entries()) {
      const rows = await db.select({ id: hosts.id }).from(hosts)
        .where(and(eq(hosts.id, hostId), juicefsRecoveryHostSqlGate(fingerprints[j])));
      expect(rows.length).toBe(i === j ? 1 : 0);
    }
  });
}
dbTest('missing/invalid lane cannot fall back to an existing Development bootstrap', async () => {
  for (const lane of ['', 'prod', 'Production']) {
    process.env.PT_JUICEFS_ENVIRONMENT = lane;
    expect(await readyJuicefsConfigFingerprint()).toBeNull();
    const rows = await db.select({ id: hosts.id }).from(hosts)
      .where(and(eq(hosts.id, hostIds[0]), juicefsRecoveryHostSqlGate(fingerprints[0])));
    expect(rows).toHaveLength(0);
  }
});
dbTest('database constraints reject unknown deployment namespaces', async () => {
  await expect(pg`INSERT INTO juicefs_filesystem_bootstraps
    (namespace, bootstrap_config_fingerprint, filesystem_name, state)
    VALUES ('prod', ${bootstrap}, 'invalid', 'uninitialized')`.execute()).rejects.toThrow();
});

dbTest('production admission still requires both flags; the org grant comes from the tier unless withheld', async () => {
  await loadConfig();
  const priorFlags: Array<[string, unknown]> = [[K.VOLUMES_ENABLED, cfgBool(K.VOLUMES_ENABLED)],
    [K.JUICEFS_VOLUMES_ENABLED, cfgBool(K.JUICEFS_VOLUMES_ENABLED)], [K.ORG_OVERRIDES, cfgJson(K.ORG_OVERRIDES)]];
  process.env.PT_JUICEFS_ENVIRONMENT = 'production';
  try {
    await setConfig(K.VOLUMES_ENABLED, true, 'lane-test');
    await setConfig(K.JUICEFS_VOLUMES_ENABLED, true, 'lane-test');
    await setConfig(K.ORG_OVERRIDES, {
      org_lane_canary: { juicefsVolumes: true },
      org_withheld: { juicefsVolumes: false },
    }, 'lane-test');
    expect(juicefsVolumesEnabled('org_lane_canary', false)).toBe(true);
    // An organization with no override inherits the grant from its tier.
    expect(juicefsVolumesEnabled('org_other', false)).toBe(true);
    // An explicit withhold still wins, and an admin request cannot bypass it.
    expect(juicefsVolumesEnabled('org_withheld', true)).toBe(false);
    expect(juicefsVolumeEnabledOrgIds()).toEqual(['org_lane_canary']);
    await setConfig(K.JUICEFS_VOLUMES_ENABLED, false, 'lane-test');
    expect(juicefsVolumesEnabled('org_lane_canary', true)).toBe(false);
    await setConfig(K.JUICEFS_VOLUMES_ENABLED, true, 'lane-test');
    await setConfig(K.VOLUMES_ENABLED, false, 'lane-test');
    expect(juicefsVolumesEnabled('org_lane_canary', true)).toBe(false);
    await setConfig(K.VOLUMES_ENABLED, true, 'lane-test');
    delete process.env.PT_JUICEFS_ENVIRONMENT;
    expect(juicefsVolumesEnabled('org_lane_canary', true)).toBe(false);
    expect(juicefsVolumeEnabledOrgIds()).toEqual([]);
  } finally {
    for (const [key, value] of priorFlags) await setConfig(key, value, 'lane-test-restore');
  }
});
dbTest('staging and production recovery routes retain their authorization and input fences', async () => {
  for (const lane of ['staging', 'production']) {
    process.env.PT_JUICEFS_ENVIRONMENT = lane;
    for (const role of ['admin', 'owner']) {
      const app = new Hono();
      app.use('*', async (c: any, next) => { c.set('auth', { role }); await next(); });
      app.route('/admin', juicefsRecoveryAdminRoute);
      const response = await app.request('/admin/juicefs/filesystem-recovery');
      expect(response.status).toBe(role === 'admin' ? 200 : 403);
      const invalidResume = await app.request('/admin/juicefs/filesystem-recovery/resume', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      });
      expect(invalidResume.status).toBe(role === 'admin' ? 400 : 403);
    }
  }
});
