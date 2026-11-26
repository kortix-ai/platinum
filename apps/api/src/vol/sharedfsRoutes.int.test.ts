// A shared volume through the real routes and schema, against a real
// `sharedfs metad` with its file API: create with a bucket (create, connect,
// first import), browse and read the files, write, make a folder, move,
// remove, and export back. The customer's bucket is an in-memory S3 behind
// the bucket client's transport seam.
import { afterAll, beforeAll, expect } from 'bun:test';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();
// Connecting a bucket seals its credentials with the org-secret keyring
// (vol/source/service.ts connectSource): a test key unless one is set.
process.env.PT_SECRETS_ACTIVE_KID ??= 'SFSTEST';
process.env[`PT_SECRETS_KEY_${process.env.PT_SECRETS_ACTIVE_KID}`] ??= 'cd'.repeat(32);

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { loadConfig } = await import('../config');
const svc = await import('./source/service');
const { MemBucket } = await import('./source/testDoubles');
const { SourceError } = await import('./source/providers');
const { hasGo, startTestMetad } = await import('../test/sharedfsMetad');

const pg = intPg();
let orgId = '';
let hostId = '';
let metad: Awaited<ReturnType<typeof startTestMetad>> | null = null;
const bucket = new MemBucket();
bucket.pageSize = 1000;
const BUCKET = 'customer-bucket';
const P = 'data/';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** S3 over a MemBucket: ListObjectsV2, HEAD, GET (If-Match, Range), conditional PUT. */
async function s3(url: string, init: any): Promise<Response> {
  const u = new URL(url);
  const path = decodeURIComponent(u.pathname).replace(/^\/+/, '');
  const key = path.slice(BUCKET.length + 1);
  const h = new Headers(init.headers);
  const unq = (s: string | null) => (s ?? '').replace(/^"|"$/g, '');
  try {
    if (init.method === 'GET' && u.searchParams.get('list-type') === '2') {
      const page = await bucket.list(u.searchParams.get('prefix') ?? '', u.searchParams.get('continuation-token'));
      const xml = `<ListBucketResult><IsTruncated>${page.next ? 'true' : 'false'}</IsTruncated>${page.next ? `<NextContinuationToken>${esc(page.next)}</NextContinuationToken>` : ''}`
        + page.objects.map((o) => `<Contents><Key>${esc(o.key)}</Key><ETag>"${o.etag}"</ETag><Size>${o.size}</Size><LastModified>${o.lastModified!.toISOString()}</LastModified></Contents>`).join('')
        + '</ListBucketResult>';
      return new Response(xml, { status: 200 });
    }
    if (init.method === 'HEAD') {
      const o = await bucket.head(key);
      if (!o) return new Response(null, { status: 404 });
      const hd: Record<string, string> = { etag: `"${o.etag}"`, 'content-length': String(o.size), 'last-modified': o.lastModified!.toUTCString() };
      for (const [k, v] of Object.entries(o.meta)) hd[`x-amz-meta-${k}`] = v;
      return new Response(null, { status: 200, headers: hd });
    }
    if (init.method === 'GET') {
      const r = h.get('range')?.match(/bytes=(\d+)-(\d+)/);
      return await bucket.get(key, { ifMatch: unq(h.get('if-match')) || undefined, range: r ? [Number(r[1]), Number(r[2])] : undefined });
    }
    if (init.method === 'PUT') {
      const meta: Record<string, string> = {};
      h.forEach((v, k) => { if (k.startsWith('x-amz-meta-')) meta[k.slice(11)] = v; });
      const r = await bucket.put(key, init.body, { size: Number(h.get('content-length')), ifMatch: unq(h.get('if-match')) || undefined, ifNoneMatch: h.get('if-none-match') === '*', meta });
      return new Response(null, { status: 200, headers: { etag: `"${r.etag}"` } });
    }
  } catch (e) {
    if (e instanceof SourceError && e.code === 'source_changed') return new Response(null, { status: 412 });
    if (e instanceof SourceError) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    throw e;
  }
  return new Response(null, { status: 405 });
}

beforeAll(async () => {
  if (!DB_READY || !hasGo) return;
  await loadConfig();
  orgId = await makeOrg(pg);
  // A create of a shared volume needs a host that serves them (vol/sharedfs.ts sharedfsServed).
  hostId = await makeHost(pg);
  await pg`UPDATE hosts SET metadata = jsonb_build_object('sharedfsV', 1) WHERE id = ${hostId}`;
  metad = await startTestMetad();
  svc.__setSourceTransportForTests(s3);
}, 120_000);

afterAll(async () => {
  svc.__setSourceTransportForTests(undefined);
  metad?.stop();
  if (!DB_READY) return pg.end();
  if (hostId) await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  if (orgId) {
    await pg`DELETE FROM volume_sources WHERE org_id = ${orgId}`;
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

async function waitRun(a: any, vol: string): Promise<any> {
  for (let i = 0; i < 200; i++) {
    const s = await (await a.request(`/v1/volumes/${vol}/source`)).json() as any;
    if (s.last_run && (s.last_run.state === 'done' || s.last_run.state === 'failed')) return s.last_run;
    await Bun.sleep(50);
  }
  throw new Error('the sync run did not finish');
}

const t = hasGo ? dbTest : (name: string) => dbTest(name, async () => { console.warn(`[sharedfs] skipped (no Go toolchain): ${name}`); });

t('a shared volume: create with a bucket, browse, write, and export back', async () => {
  const a = await app();
  bucket.set(`${P}readme.md`, '# hello');
  bucket.set(`${P}src/main.go`, 'package main');

  // "Yes, connect a bucket" on a new shared volume: created, connected, first import queued
  const cr = await a.request('/v1/volumes', json({
    name: 'shared-from-bucket', type: 'sharedfs',
    source: { provider: 'custom', endpoint: 'https://s3.example.com', bucket: BUCKET, prefix: P, region: 'us-east-1', access_key_id: 'AKIATEST', secret_access_key: 'secret-test-0000' },
  }));
  expect(cr.status).toBe(201);
  const vol = await cr.json() as any;
  expect(vol.type).toBe('sharedfs');
  expect(vol.source).toBeTruthy();
  const imp = await waitRun(a, vol.id);
  expect(imp).toMatchObject({ direction: 'import', state: 'done', copied: 2, conflicts: 0 });

  // the dashboard's Files tab: list, open a folder, read a file
  const root = await (await a.request(`/v1/volumes/${vol.id}/files?path=/`)).json() as any;
  expect(root.entries.map((e: any) => `${e.type}:${e.path}`).sort()).toEqual(['dir:/src', 'file:/readme.md']);
  expect(root.commit_id).toBe(root.stamp); // a shared volume's commit id is its stamp
  const src = await (await a.request(`/v1/volumes/${vol.id}/files?path=/src`)).json() as any;
  expect(src.entries.map((e: any) => e.path)).toEqual(['/src/main.go']);
  const body = await a.request(`/v1/volumes/${vol.id}/files/content?path=/src/main.go`);
  expect(body.status).toBe(200);
  expect(await body.text()).toBe('package main');
  const part = await a.request(`/v1/volumes/${vol.id}/files/content?path=/readme.md`, { headers: { range: 'bytes=2-6' } });
  expect(part.status).toBe(206);
  expect(await part.text()).toBe('hello');
  const st = await (await a.request(`/v1/volumes/${vol.id}/files/stat?path=/readme.md`)).json() as any;
  expect(st).toMatchObject({ type: 'file', size: 7 });

  // upload (a single PUT per file), new folder, a refused overwrite, move, delete
  const up = await a.request(`/v1/volumes/${vol.id}/files/content?path=/notes/today.txt&overwrite=false`, { method: 'PUT', body: 'written from the dashboard', headers: { 'content-length': '26' } });
  expect(up.status).toBe(201);
  const again = await a.request(`/v1/volumes/${vol.id}/files/content?path=/notes/today.txt&overwrite=false`, { method: 'PUT', body: 'x', headers: { 'content-length': '1' } });
  expect(again.status).toBe(409);
  expect((await again.json() as any).code).toBe('path_exists');
  expect((await a.request(`/v1/volumes/${vol.id}/files/folder`, json({ path: '/empty/inside' }))).status).toBe(201);
  expect((await a.request(`/v1/volumes/${vol.id}/files/move`, json({ src: '/empty', dst: '/renamed' }))).status).toBe(200);
  expect((await a.request(`/v1/volumes/${vol.id}/files?path=/renamed/inside`)).status).toBe(200);
  expect((await a.request(`/v1/volumes/${vol.id}/files?path=/renamed&recursive=true`, { method: 'DELETE' })).status).toBe(200);
  const after = await (await a.request(`/v1/volumes/${vol.id}/files?path=/`)).json() as any;
  expect(after.entries.map((e: any) => e.path).sort()).toEqual(['/notes', '/readme.md', '/src']);
  // block-only routes say so
  expect((await a.request(`/v1/volumes/${vol.id}/files/copy`, json({ src: '/readme.md', dst: '/copy.md' }))).status).toBe(422);

  // export: the dashboard's file goes to the bucket; the imported ones are unchanged
  const ex = await a.request(`/v1/volumes/${vol.id}/source/sync`, json({ direction: 'export' }));
  expect(ex.status).toBe(202);
  expect(await waitRun(a, vol.id)).toMatchObject({ direction: 'export', state: 'done', copied: 1, unchanged: 2, conflicts: 0 });
  expect(bucket.text(`${P}notes/today.txt`)).toBe('written from the dashboard');

  // the dashboard's Used and Last change: counted from the files, not 0
  const use = await (await a.request(`/v1/volumes/${vol.id}/usage`)).json() as any;
  expect(use).toMatchObject({ used_bytes: 7 + 12 + 26, file_count: 3, too_large: false });
  expect(Date.parse(use.last_change_at)).toBeGreaterThan(Date.now() - 120_000);
}, 60_000);

t('a bucket connects to an existing shared volume', async () => {
  const a = await app();
  const cr = await a.request('/v1/volumes', json({ name: 'shared-later', type: 'sharedfs' }));
  expect(cr.status).toBe(201);
  const vol = await cr.json() as any;
  const con = await a.request(`/v1/volumes/${vol.id}/source`, json({ provider: 'custom', endpoint: 'https://s3.example.com', bucket: BUCKET, prefix: P, region: 'us-east-1', access_key_id: 'AKIATEST', secret_access_key: 'secret-test-0000' }));
  expect(con.status).toBe(201);
  expect(await waitRun(a, vol.id)).toMatchObject({ direction: 'import', state: 'done', conflicts: 0 });
  const root = await (await a.request(`/v1/volumes/${vol.id}/files?path=/&recursive=true`)).json() as any;
  expect(root.entries.map((e: any) => e.path)).toEqual(expect.arrayContaining(['/readme.md', '/src/main.go', '/notes/today.txt']));
}, 60_000);
