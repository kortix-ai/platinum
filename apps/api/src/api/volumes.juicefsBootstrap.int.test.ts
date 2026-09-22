import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { cfgJson, cfgBool, K, loadConfig, setConfig } from '../config';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { makeHost, makeOrg, cleanupOrg } from '../test/factories';
import { flushAudit } from '../audit';
import { volumesAdminRoute } from './volumes';

const fingerprint = 'b'.repeat(64);
const env = {
  PT_JUICEFS_ENVIRONMENT: process.env.PT_JUICEFS_ENVIRONMENT,
  PT_JUICEFS_FILESYSTEM_NAME: process.env.PT_JUICEFS_FILESYSTEM_NAME,
  PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: process.env.PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT,
};
let pg: ReturnType<typeof intPg>;
let org: string, oldHost: string, newHost: string;
let prior: Array<[string, unknown]> = [];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await loadConfig();
  prior = [[K.VOLUMES_ENABLED, cfgBool(K.VOLUMES_ENABLED)],
    [K.JUICEFS_VOLUMES_ENABLED, cfgBool(K.JUICEFS_VOLUMES_ENABLED)],
    [K.ORG_OVERRIDES, cfgJson(K.ORG_OVERRIDES)]];
  org = await makeOrg(pg);
  oldHost = await makeHost(pg, { state: 'ready', lastHeartbeat: new Date(Date.now() - 30_000) });
  newHost = await makeHost(pg, { state: 'ready', lastHeartbeat: new Date() });
  await pg`UPDATE hosts SET juicefs_bootstrap_v=1, juicefs_bootstrap_config_fingerprint=${fingerprint}
    WHERE id IN (${oldHost}, ${newHost})`;
  process.env.PT_JUICEFS_ENVIRONMENT = 'development';
  process.env.PT_JUICEFS_FILESYSTEM_NAME = 'bootstrap-regression';
  process.env.PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT = fingerprint;
  await setConfig(K.VOLUMES_ENABLED, true, 'bootstrap-test');
  await setConfig(K.JUICEFS_VOLUMES_ENABLED, true, 'bootstrap-test');
  await setConfig(K.ORG_OVERRIDES, { ...cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES), [org]: { juicefsVolumes: true } }, 'bootstrap-test');
});

afterAll(async () => {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  if (!pg) return;
  await flushAudit();
  for (const [key, value] of prior) await setConfig(key, value, 'bootstrap-test-cleanup');
  await pg`DELETE FROM juicefs_volume_operations WHERE org_id=${org}`;
  await pg`DELETE FROM juicefs_filesystem_bootstraps WHERE bootstrap_config_fingerprint=${fingerprint}`;
  await pg`DELETE FROM hosts WHERE id IN (${oldHost},${newHost})`;
  await cleanupOrg(pg, org);
  await pg.end();
});

dbTest('expired bootstrap lease keeps the operation, command and replacement owner on the same host', async () => {
  await pg`INSERT INTO juicefs_filesystem_bootstraps
    (namespace,bootstrap_config_fingerprint,filesystem_name,state,bootstrap_owner_host_id,lease_id,lease_expires_at)
    VALUES ('development',${fingerprint},'bootstrap-regression','formatting',${oldHost},'jflease_expired',now()-interval '1 minute')`;
  const app = new Hono();
  app.use('*', async (c: any, next) => { c.set('auth', { orgId: org, role: 'admin', apiKeyId: null }); await next(); });
  app.route('/internal/admin/volumes', volumesAdminRoute);
  const request = (key: string) => app.request('/internal/admin/volumes/bootstrap', {
    method: 'POST', headers: { 'idempotency-key': key, 'content-type': 'application/json' }, body: '{}',
  });
  const first = await request('expired-bootstrap-host-regression');
  expect(first.status).toBe(202);
  const body: any = await first.json();
  const [row] = await pg`SELECT o.host_id AS operation_host,c.host_id AS command_host,
      b.bootstrap_owner_host_id AS lease_host,o.state
    FROM juicefs_volume_operations o JOIN host_commands c ON c.id=o.command_id
    JOIN juicefs_filesystem_bootstraps b ON b.namespace='development' WHERE o.id=${body.operation_id}`;
  expect(row).toEqual({ operation_host: newHost, command_host: newHost, lease_host: newHost, state: 'dispatched' });

  const replay = await request('expired-bootstrap-host-regression');
  expect(replay.status).toBe(202);
  expect((await replay.json() as any).operation_id).toBe(body.operation_id);
  const competing = await request('different-key-while-lease-live');
  expect(competing.status).toBe(409);
  const [count] = await pg`SELECT count(*)::int AS count FROM juicefs_volume_operations WHERE org_id=${org}`;
  expect(count.count).toBe(1);
});
