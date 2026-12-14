// The file operations a mount outside our hosts (clients/ptfs) needs on a
// shared volume, through the real routes and schema against a real
// `sharedfs metad`: every listed file carries its version (the read ETag),
// a write's answer names the version it installed, a symbolic link is made,
// and chmod / touch -m change a file's attributes without its bytes.
import { afterAll, beforeAll, expect } from 'bun:test';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { loadConfig } = await import('../config');
const { hasGo, startTestMetad } = await import('../test/sharedfsMetad');

const pg = intPg();
let orgId = '';
let hostId = '';
let metad: Awaited<ReturnType<typeof startTestMetad>> | null = null;

beforeAll(async () => {
  if (!DB_READY || !hasGo) return;
  await loadConfig();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg);
  await pg`UPDATE hosts SET metadata = jsonb_build_object('sharedfsV', 1) WHERE id = ${hostId}`;
  metad = await startTestMetad();
}, 120_000);

afterAll(async () => {
  metad?.stop();
  if (!DB_READY) return pg.end();
  if (hostId) await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  if (orgId) {
    await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
    await pg`DELETE FROM volume_org_usage WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
  await pg.end();
}, 60_000);

async function app() {
  const { Hono } = await import('hono');
  const { volumesRoute } = await import('../api/volumes');
  const a = new Hono();
  a.use('*', async (c: any, next: any) => { c.set('auth', { orgId, apiKeyId: null, userId: `usr_${orgId}`, role: 'org', scopes: ['*'] }); await next(); });
  a.route('/v1/volumes', volumesRoute);
  return a;
}
const json = (body: unknown, method = 'POST') => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

const t = hasGo ? dbTest : (name: string) => dbTest(name, async () => { console.warn(`[sharedfs] skipped (no Go toolchain): ${name}`); });

t('a shared volume: versions in listings, symbolic links, chmod and mtime', async () => {
  const a = await app();
  const cr = await a.request('/v1/volumes', json({ name: 'mount-ops', type: 'sharedfs' }));
  expect(cr.status).toBe(201);
  const vol = (await cr.json() as any).id;

  const put = await a.request(`/v1/volumes/${vol}/files/content?path=/bin/run.sh`, { method: 'PUT', body: '#!/bin/sh\n', headers: { 'content-length': '10' } });
  expect(put.status).toBe(201);
  const w = await put.json() as any;
  expect(typeof w.version).toBe('string');

  // the listing names each file's version: the one the write installed
  const ls = await (await a.request(`/v1/volumes/${vol}/files?path=/&recursive=true`)).json() as any;
  const f = ls.entries.find((e: any) => e.path === '/bin/run.sh');
  expect(f.version).toBe(w.version);
  const read = await a.request(`/v1/volumes/${vol}/files/content?path=/bin/run.sh`);
  expect(read.headers.get('etag')).toBe(`"${w.version}"`);
  await read.text();

  // a link
  const ln = await a.request(`/v1/volumes/${vol}/files/symlink`, json({ path: '/bin/latest', target: 'run.sh' }));
  expect(ln.status).toBe(201);
  expect(await ln.json()).toMatchObject({ outcome: 'created', path: '/bin/latest' });
  const st = await (await a.request(`/v1/volumes/${vol}/files/stat?path=/bin/latest`)).json() as any;
  expect(st).toMatchObject({ type: 'symlink', symlink_target: 'run.sh' });
  expect((await a.request(`/v1/volumes/${vol}/files/symlink`, json({ path: '/bin/empty', target: '' }))).status).toBe(400);

  // chmod +x and touch -m: the bytes and the version stay
  const ch = await a.request(`/v1/volumes/${vol}/files`, json({ path: '/bin/run.sh', mode: '755', mtime_ms: 1_700_000_000_000 }, 'PATCH'));
  expect(ch.status).toBe(200);
  expect(await ch.json()).toMatchObject({ outcome: 'updated', path: '/bin/run.sh', mode: 0o755, mtime: 1_700_000_000_000, version: w.version });
  const after = await (await a.request(`/v1/volumes/${vol}/files/stat?path=/bin/run.sh`)).json() as any;
  expect(after).toMatchObject({ mode: 0o755, mtime: 1_700_000_000_000, version: w.version, size: 10 });
  expect((await a.request(`/v1/volumes/${vol}/files`, json({ path: '/bin/missing', mode: 0o600 }, 'PATCH'))).status).toBe(404);
  expect((await a.request(`/v1/volumes/${vol}/files`, json({ path: '/bin/run.sh' }, 'PATCH'))).status).toBe(400);

  // If-Match: a write from a version another write has replaced is refused
  const stale = await a.request(`/v1/volumes/${vol}/files/content?path=/bin/run.sh`, { method: 'PUT', body: 'x', headers: { 'content-length': '1', 'if-match': `"${w.version}"` } });
  expect(stale.status).toBe(201);
  const again = await a.request(`/v1/volumes/${vol}/files/content?path=/bin/run.sh`, { method: 'PUT', body: 'y', headers: { 'content-length': '1', 'if-match': `"${w.version}"` } });
  expect(again.status).toBe(412);
}, 60_000);

t('a block volume refuses the shared-only file routes', async () => {
  const a = await app();
  // a block volume row as a host-backed create leaves it (no host or object store here)
  const vol = `vol_ptfsblock${orgId.slice(-8)}`;
  await pg`INSERT INTO volumes (id,org_id,name,type,driver,kind,state,size_gb,max_bytes,storage_config_fingerprint,gateway_host_id,vol_format,commit_seq)
    VALUES (${vol},${orgId},'mount-ops-block','vol','vold','volume','available',1,1073741824,${'e'.repeat(64)},${hostId},1,0)`;
  const ln = await a.request(`/v1/volumes/mount-ops-block/files/symlink`, json({ path: '/l', target: 't' }));
  expect(ln.status).toBe(422);
  expect((await ln.json() as any).code).toBe('block_unsupported');
  expect((await a.request(`/v1/volumes/mount-ops-block/files`, json({ path: '/a', mode: 0o644 }, 'PATCH'))).status).toBe(422);
}, 60_000);
