// POST /v1/volumes on a fleet where no host serves shared volumes (every
// region until hosts run the shared-volume client): a create that names no
// type is a block volume, as it was before shared volumes, and only an
// explicit "sharedfs" answers 503 sharedfs_unavailable. Once a host serves
// them, the untyped create is sharedfs.
import { afterAll, beforeAll, expect } from 'bun:test';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();
const { Hono } = await import('hono');
const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { makeHost, makeOrg, cleanupOrg } = await import('../test/factories');
const { loadConfig } = await import('../config');
const { volumesRoute } = await import('./volumes');

const pg = intPg();
let org = '';
let host = '';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, apiKeyId: 'key_create_type', userId: null, scopes: null }); await next(); });
app.route('/v1/volumes', volumesRoute);
const put = (name: string, body: unknown) => app.request(`/v1/volumes/${name}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const post = (body: unknown) => app.request('/v1/volumes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  org = await makeOrg(pg);
});
afterAll(async () => {
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volumes WHERE org_id = ${org}`;
  if (host) await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg, org);
  await pg.end();
});

dbTest('no host serves shared volumes: untyped create goes the block way, explicit sharedfs is 503', async () => {
  const [served] = await pg`SELECT count(*)::int AS n FROM hosts WHERE (metadata->>'sharedfsV') ~ '^[0-9]+$'
    AND (metadata->>'sharedfsV')::int >= 1 AND last_heartbeat > now() - interval '2 minutes'`;
  expect(served.n).toBe(0);
  const untyped = await post({ name: `plain-${process.pid}` });
  const ub = await untyped.json() as any;
  // The block path: 201 block where a gateway host exists, its own 503
  // otherwise; never the shared-volume refusal.
  expect(ub.code).not.toBe('sharedfs_unavailable');
  if (untyped.status === 201) expect(ub.type).toBe('block');
  const explicit = await post({ name: `shared-${process.pid}`, type: 'sharedfs' });
  expect(explicit.status).toBe(503);
  expect((await explicit.json() as any).code).toBe('sharedfs_unavailable');
  const [n] = await pg`SELECT count(*)::int AS n FROM volumes WHERE org_id = ${org} AND fs_type = 'sharedfs'`;
  expect(n.n).toBe(0);
});

dbTest('a host serving shared volumes: untyped create is sharedfs', async () => {
  host = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET metadata = jsonb_build_object('sharedfsV', 1), last_heartbeat = now() WHERE id = ${host}`;
  const r = await post({ name: `default-${process.pid}` });
  expect(r.status, await r.clone().text()).toBe(201);
  expect((await r.json() as any).type).toBe('sharedfs');
});

dbTest('a host serving shared volumes: open-or-create (PUT) picks the type as POST does', async () => {
  const r = await put(`open-${process.pid}`, {});
  expect(r.status, await r.clone().text()).toBe(201);
  expect((await r.json() as any).type).toBe('sharedfs');
  const again = await put(`open-${process.pid}`, { sync_mode: 'drive' });
  expect(again.status).toBe(200);
  const drive = await put(`open-drive-${process.pid}`, { sync_mode: 'drive' });
  expect(drive.status, await drive.clone().text()).toBe(201);
  expect((await drive.json() as any).type).toBe('sharedfs');
  const git = await put(`open-git-${process.pid}`, { sync_mode: 'git' });
  expect(git.status).not.toBe(400);
  if (git.status === 201) expect((await git.json() as any).type).toBe('block');
  const b = await put(`open-block-${process.pid}`, { type: 'block' });
  expect(b.status, await b.clone().text()).not.toBe(400);
  if (b.status === 201) expect((await b.json() as any).type).toBe('block');
});
