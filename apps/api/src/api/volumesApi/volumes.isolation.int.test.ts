// Tenant isolation over the whole volumes route table: every route that
// addresses a volume, called by ANOTHER organization with the owner's volume
// id or name, answers 404 not_found and changes nothing. The loop reads the
// live route table, so a route added later is covered without editing this.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { ulid } from 'ulid';
import type postgres from 'postgres';
import { cfgBool, K, loadConfig, setConfig } from '../../config';
import { cleanupOrg, makeOrg } from '../../test/factories';
import { DB_READY, dbTest, intPg } from '../../test/integration';
import type { AuthCtx } from '../../auth';
import { volumesApiRoute } from './volumes';

let pg: ReturnType<typeof postgres> | null = null;
let owner = '';
let other = '';
const volumeId = `vol_${ulid()}`;
const volumeName = `iso-${Date.now()}`;
const snapshotId = `vsnap_${ulid()}`;
const uploadId = `vbu_${ulid()}`;
let originalEnabled = false;
const originalLane = process.env.PT_JUICEFS_ENVIRONMENT;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  originalEnabled = cfgBool(K.VOLUMES_ENABLED);
  await setConfig(K.VOLUMES_ENABLED, true, 'volumes.isolation.int.test');
  await loadConfig();
  process.env.PT_JUICEFS_ENVIRONMENT = 'development';
  owner = await makeOrg(pg);
  other = await makeOrg(pg);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, size_gb, inode_quota, state, backing_type, storage_config_fingerprint)
           VALUES (${volumeId}, ${owner}, ${volumeName}, 'shared', 'juicefs', 'volume', 1, 1000000, 'available', 'juicefs', ${'a'.repeat(64)})`;
  await pg`INSERT INTO volume_snapshots (id, volume_id, org_id, type, driver, state, name)
           VALUES (${snapshotId}, ${volumeId}, ${owner}, 'shared', 'juicefs', 'ready', 'snap')`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM volume_snapshots WHERE volume_id = ${volumeId}`;
  await pg`DELETE FROM volumes WHERE id = ${volumeId}`;
  await cleanupOrg(pg, owner);
  await cleanupOrg(pg, other);
  await setConfig(K.VOLUMES_ENABLED, originalEnabled, 'volumes.isolation.int.test.restore');
  await loadConfig();
  if (originalLane === undefined) delete process.env.PT_JUICEFS_ENVIRONMENT;
  else process.env.PT_JUICEFS_ENVIRONMENT = originalLane;
  await pg.end();
});

function appAs(orgId: string) {
  const auth: AuthCtx = { orgId, apiKeyId: null, role: 'org', sessionId: 'sess_isolation' };
  const app = new Hono<{ Variables: { auth: AuthCtx } }>();
  app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
  app.route('/v1/volumes', volumesApiRoute as any);
  return app;
}

function concrete(path: string, ref: string): string {
  return `/v1/volumes${path}`
    .replace(':id', encodeURIComponent(ref))
    .replace(':sandboxId', 'sbx_isolation')
    .replace(':snapshotId', snapshotId)
    .replace(':uploadId', uploadId);
}

dbTest('another organization gets not_found from every volume route, by id and by name', async () => {
  const routes = volumesApiRoute.routes.filter((r) => r.path.startsWith('/:id') && r.method !== 'ALL');
  // Guard against a loop that matches nothing.
  expect(routes.length).toBeGreaterThanOrEqual(18);
  const intruder = appAs(other);
  const checked: string[] = [];
  for (const ref of [volumeId, volumeName]) {
    for (const route of routes) {
      const url = concrete(route.path, ref) + '?path=a&mount_path=/mnt/x&n=0&size=1';
      const res = await intruder.request(url, {
        method: route.method,
        headers: { 'content-type': 'application/json', 'content-length': '2' },
        body: route.method === 'GET' ? undefined : '{}',
      });
      const body = await res.json().catch(() => ({})) as { code?: string };
      expect({ route: `${route.method} ${route.path}`, ref, status: res.status, code: body.code })
        .toEqual({ route: `${route.method} ${route.path}`, ref, status: 404, code: 'not_found' });
      checked.push(`${route.method} ${route.path}`);
    }
  }
  expect(checked.length).toBe(routes.length * 2);
  // Nothing about the owner's volume moved.
  const [row] = await pg!`SELECT name, state, size_gb, gateway_op, deletion_started_at FROM volumes WHERE id = ${volumeId}`;
  expect(row).toEqual({ name: volumeName, state: 'available', size_gb: 1, gateway_op: null, deletion_started_at: null });
  const [snap] = await pg!`SELECT state, deleted_at FROM volume_snapshots WHERE id = ${snapshotId}`;
  expect(snap).toEqual({ state: 'ready', deleted_at: null });
  const [leases] = await pg!`SELECT count(*)::int AS n FROM volume_write_leases WHERE volume_id = ${volumeId}`;
  expect(leases!.n).toBe(0);
  // The owner reaches the same volume through the same routes.
  const mine = await appAs(owner).request(`/v1/volumes/${volumeName}`);
  expect(mine.status).toBe(200);
  expect(((await mine.json()) as { id: string }).id).toBe(volumeId);
});
