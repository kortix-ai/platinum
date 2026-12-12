import { test, expect, beforeAll, afterAll, spyOn } from 'bun:test';
import type postgres from 'postgres';
import { AwsClient } from 'aws4fetch';
import { Hono } from 'hono';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';

// THE WORKER STORAGE ENDPOINT, end to end against a real S3 (MinIO; the CI job
// provides PT_INT_S3_*). Requests are signed exactly as celld's object_store
// client signs them; the proof that stock `celld deploy` itself works through
// it is verify/workers-parity (it needs the celld binary, which CI does not
// carry). What is claimed here: each operation celld uses reaches the
// provider fenced under the worker's folder and comes back in the caller's
// namespace, and every credential that should not work does not.
const S3 = process.env.PT_INT_S3_ENDPOINT ?? '';
if (S3) {
  process.env.PT_S3_ENDPOINT = S3;
  process.env.PT_S3_BUCKET = process.env.PT_INT_S3_BUCKET ?? 'pt-int';
  process.env.PT_S3_ACCESS_KEY = process.env.PT_INT_S3_ACCESS_KEY ?? '';
  process.env.PT_S3_SECRET_KEY = process.env.PT_INT_S3_SECRET_KEY ?? '';
  process.env.PT_S3_REGION = process.env.PT_INT_S3_REGION ?? 'us-east-1';
}
const { handleWorkerStorage, _setKeyStatusForTests, _clearMemberCacheForTests, _setSpoolHoldForTests, OBJECT_BUFFER_MAX, workerStorageServeOptions } = await import('./api/workerStorage');
const { MAX_REQUEST_BODY_BYTES } = await import('./limits');
const { _setFileUploadSpoolDirForTests, _setFileUploadSpoolLimitsForTests, _resetFileUploadSpoolForTests, FILE_UPLOAD_SPOOL_DIR } = await import('./fileUploadSpool');
const { mintWorkerStorageCredential, WORKER_STORAGE_REGION } = await import('./workerStorage');
const { s3Cfg, makeClient } = await import('./s3');
const { patchOrgOverride, recordWorkerDeletion, workerDeletedAt, loadConfig, K, WORKER_DELETIONS_MAX } = await import('./config');
const { workersRoute, __setWorkerStoreForTests, __setWorkerUploadsClient } = await import('./api/workers');
const { grantPredatesDeletion, CREDENTIAL_TTL_MAX_S } = await import('./workerStorage');
const { dbGlobal } = await import('./db/global');
const { appConfig } = await import('./db/schema');
const { eq } = await import('drizzle-orm');
const s3Test = S3 ? dbTest : ((name: string, _fn: any) => test.skip(`SKIP: PT_INT_S3_ENDPOINT not set — ${name}`, () => {}));

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
const BASE = 'http://cp.test/v1/worker-storage';
const exp = () => Math.floor(Date.now() / 1000) + 600;
const cred = (worker: string, apiKeyId: string | null = 'key_live') =>
  mintWorkerStorageCredential({ orgId, worker, expiresAt: exp(), apiKeyId, userId: null });
async function call(c: { accessKeyId: string; secretAccessKey: string }, method: string, path: string, init: { body?: string | Uint8Array; headers?: Record<string, string> } = {}) {
  const aws = new AwsClient({ ...c, region: WORKER_STORAGE_REGION, service: 's3' });
  // A server-side Request carries Content-Length; a constructed one does not,
  // and S3 (so the endpoint) needs it on a PUT. celld always sends it.
  const headers: Record<string, string> = { ...init.headers };
  if (init.body !== undefined) headers['content-length'] = String(typeof init.body === 'string' ? Buffer.byteLength(init.body) : init.body.byteLength);
  const req = await aws.sign(BASE + path, { method, body: init.body, headers });
  return handleWorkerStorage(req);
}
const raw = (k: string) => `orgs/${orgId}/workers/shop/${k}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  _setKeyStatusForTests(async (id) => id === 'key_live');
  await patchOrgOverride(orgId, { set: { cell: true } }, 'workerStorage.int');
});
// Cleanup is real I/O (every object the tests left in MinIO, then the org's
// rows), not a unit's few milliseconds: under bun's default 5 s hook timeout it
// timed out on a loaded CI runner and failed the Dev deploy-hosts run of
// a9a8827f5 (2026-11-19, "(unnamed) a beforeEach/afterEach hook timed out").
// The objects go in parallel, and the hook gets the minute the other int files' cleanups get.
afterAll(async () => {
  if (!pg) return;
  if (S3) {
    const c = makeClient(s3Cfg()!);
    const l = await c.list({ prefix: `orgs/${orgId}/` });
    await Promise.all(((l.contents ?? []) as { key: string }[]).map((o) => c.delete(o.key).catch(() => {})));
  }
  await patchOrgOverride(orgId, { unset: ['cell'] }, 'workerStorage.int');
  await cleanupOrg(pg, orgId);
  await pg.end();
}, 60_000);

dbTest('a credential stops working the moment its org loses Workers', async () => {
  const c = cred('shop');
  await patchOrgOverride(orgId, { set: { cell: false } }, 'workerStorage.int');
  try {
    const r = await call(c, 'GET', '/shop/deploy/current.json');
    expect(r.status).toBe(403);
    expect(await r.text()).toContain('AccessDenied');
  } finally {
    await patchOrgOverride(orgId, { set: { cell: true } }, 'workerStorage.int');
  }
});

// DELETE /v1/workers/:name revokes the credentials minted for that Worker
// before the delete. They are stateless and lived up to 12 h past it: one in a
// CI secret kept writing, and the folder the delete had erased came back.
s3Test('a credential minted before its Worker was deleted stops working; one minted after works, and the delete records nothing on a 404', async () => {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => { c.set('auth', { orgId, apiKeyId: 'key_live', role: 'org' }); await next(); });
  app.route('/', workersRoute);
  const before = cred('gonew');
  expect((await call(before, 'PUT', '/gonew/data/a.json', { body: '{"v":1}' })).status).toBe(200);
  expect(workerDeletedAt(orgId, 'gonew')).toBeNull();

  const del = await app.request('/gonew', { method: 'DELETE' });
  expect(del.status, await del.clone().text()).toBe(200);
  expect(workerDeletedAt(orgId, 'gonew')).not.toBeNull();

  // Every operation of the old credential is refused, the same answer as any bad credential.
  for (const [m, path, body] of [['PUT', '/gonew/data/b.json', '{"v":2}'], ['GET', '/gonew/data/a.json', undefined], ['GET', '/gonew?list-type=2', undefined], ['DELETE', '/gonew/data/a.json', undefined]] as const) {
    const r = await call(before, m, path, body === undefined ? {} : { body });
    expect(r.status, `${m} ${path}`).toBe(403);
    expect(await r.text()).toContain('AccessDenied');
  }
  const c = makeClient(s3Cfg()!);
  expect(((await c.list({ prefix: raw('').replace('/shop/', '/gonew/') })).contents ?? []).length).toBe(0);

  // The Worker can be made again, with a credential minted after the delete.
  const after = cred('gonew');
  expect((await call(after, 'PUT', '/gonew/data/c.json', { body: '{"v":3}' })).status).toBe(200);
  expect((await call(after, 'GET', '/gonew/data/c.json')).status).toBe(200);

  // A delete of a Worker that never existed is a 404 and revokes nothing.
  expect((await app.request('/never-was-here', { method: 'DELETE' })).status).toBe(404);
  expect(workerDeletedAt(orgId, 'never-was-here')).toBeNull();
});

s3Test('the deletion record keeps only what a live credential could still need, and a bounded number of entries', async () => {
  const saved = await dbGlobal.select().from(appConfig).where(eq(appConfig.key, K.WORKER_DELETIONS));
  try {
    const keepMs = 12 * 3600_000, now = Date.now();
    await recordWorkerDeletion(orgId, 'old', { at: now - keepMs - 1, keepMs });
    await recordWorkerDeletion(orgId, 'recent', { at: now - 1_000, keepMs });
    expect(workerDeletedAt(orgId, 'old')).toBe(now - keepMs - 1);       // the newest entry is always kept
    await recordWorkerDeletion(orgId, 'newest', { at: now, keepMs });
    expect(workerDeletedAt(orgId, 'old')).toBeNull();                   // older than any live credential: pruned
    expect(workerDeletedAt(orgId, 'recent')).toBe(now - 1_000);
    expect(workerDeletedAt(orgId, 'newest')).toBe(now);
    // Past the cap, the oldest go first; the new one always lands.
    await recordWorkerDeletion(orgId, 'capped', { at: now + 1, keepMs, max: 2 });
    expect(workerDeletedAt(orgId, 'capped')).toBe(now + 1);
    expect(workerDeletedAt(orgId, 'newest')).toBe(now);
    expect(workerDeletedAt(orgId, 'recent')).toBeNull();
  } finally {
    if (saved[0]) await dbGlobal.insert(appConfig).values(saved[0]).onConflictDoUpdate({ target: appConfig.key, set: { value: saved[0].value } });
    else await dbGlobal.delete(appConfig).where(eq(appConfig.key, K.WORKER_DELETIONS));
  }
});

s3Test('a credential minted from a dashboard session dies with the membership, not at its expiry', async () => {
  // A session mint carries the user and no API key. It used to be accepted
  // outright, so a member removed from the org kept read, write and delete on
  // the Worker folder until expiry (up to 12 h).
  const userId = `u_wsmember_${Date.now()}`;
  const memberId = `mem_${userId}`;
  await pg!`INSERT INTO bauth_user (id, email) VALUES (${userId}, ${`${userId}@test.invalid`})`;
  await pg!`INSERT INTO bauth_member (id, organization_id, user_id, role) VALUES (${memberId}, ${orgId}, ${userId}, 'member')`;
  try {
    const c = mintWorkerStorageCredential({ orgId, worker: 'shop', expiresAt: exp(), apiKeyId: null, userId });
    expect((await call(c, 'GET', '/shop?list-type=2')).status).toBe(200);
    await pg!`DELETE FROM bauth_member WHERE id = ${memberId}`;
    _clearMemberCacheForTests();   // drop the 30 s cache, as waiting it out would
    const r = await call(c, 'GET', '/shop?list-type=2');
    expect(r.status).toBe(403);
    expect(await r.text()).toContain('AccessDenied');
  } finally {
    await pg!`DELETE FROM bauth_member WHERE id = ${memberId}`.catch(() => {});
    await pg!`DELETE FROM bauth_user WHERE id = ${userId}`.catch(() => {});
  }
});

s3Test('a PUT lands under orgs/<org>/workers/<worker>/ and reads back through the endpoint', async () => {
  const c = cred('shop');
  expect((await call(c, 'PUT', '/shop/deploy-blobs/assets/sha256/aa/abc', { body: 'asset-bytes', headers: { 'content-type': 'text/plain' } })).status).toBe(200);
  expect(await makeClient(s3Cfg()!).file(raw('deploy-blobs/assets/sha256/aa/abc')).text()).toBe('asset-bytes');
  const g = await call(c, 'GET', '/shop/deploy-blobs/assets/sha256/aa/abc');
  expect(g.status).toBe(200);
  expect(await g.text()).toBe('asset-bytes');
  const h = await call(c, 'HEAD', '/shop/deploy-blobs/assets/sha256/aa/abc');
  expect(h.status).toBe(200);
  expect(h.headers.get('etag')).toBeTruthy();                       // celld treats a write without one as ambiguous
});

s3Test('an S3 sub-resource (?tagging, ?acl, ?retention, ?policy) never reaches the shared bucket', async () => {
  // 2026-11-18 review: the method was checked, the query was not, so `PUT k?acl`
  // could make an object of the platform's bucket public and `?retention` lock
  // it past deletion. MinIO answers PutObjectTagging with 200, which is what a
  // forwarded request looks like here.
  const c = cred('shop');
  expect((await call(c, 'PUT', '/shop/subres/k', { body: 'v' })).status).toBe(200);
  const tagging = '<Tagging><TagSet><Tag><Key>a</Key><Value>b</Value></Tag></TagSet></Tagging>';
  for (const [method, path, body] of [
    ['PUT', '/shop/subres/k?tagging', tagging],
    ['PUT', '/shop/subres/k?acl', '<AccessControlPolicy/>'],
    ['PUT', '/shop/subres/k?retention', '<Retention><Mode>COMPLIANCE</Mode></Retention>'],
    ['GET', '/shop/subres/k?tagging', undefined],
    ['GET', '/shop?policy', undefined],
    ['GET', '/shop?acl', undefined],
  ] as const) {
    const r = await call(c, method, path, body === undefined ? {} : { body });
    expect(r.status, `${method} ${path}`).toBe(403);
    expect(await r.text(), `${method} ${path}`).toContain('AccessDenied');
  }
  // The object-lock headers, on an otherwise ordinary PUT.
  const locked = await call(c, 'PUT', '/shop/subres/k2', { body: 'v', headers: { 'x-amz-object-lock-mode': 'COMPLIANCE', 'x-amz-object-lock-retain-until-date': '2099-01-01T00:00:00Z' } });
  expect(locked.status).toBe(501);
  expect(await makeClient(s3Cfg()!).file(raw('subres/k2')).exists()).toBe(false);
  // What celld sends still goes through.
  const g = await call(c, 'GET', '/shop/subres/k?x-id=GetObject&response-content-type=text%2Fplain');
  expect(g.status).toBe(200);
  expect(await g.text()).toBe('v');
  expect((await call(c, 'GET', '/shop?list-type=2&prefix=subres%2F&max-keys=10')).status).toBe(200);
});

s3Test('a GET ON THE WIRE carries Content-Length — celld refuses an object without one', async () => {
  // Every redeploy of a script failed on dev: celld reads the previous
  // version's manifest back, its S3 client requires Content-Length, and Bun
  // sent the streamed body chunked. In-process a Response keeps whatever
  // headers it was built with, so only a real server shows what goes out.
  const srv = Bun.serve({ port: 0, fetch: (req) => handleWorkerStorage(req) });
  try {
    const c = cred('shop');
    const manifest = 'm'.repeat(577);
    const big = new Uint8Array(3 << 20).fill(7);
    await call(c, 'PUT', '/shop/deploy/shop/v1/manifest.json', { body: manifest, headers: { 'content-type': 'application/json' } });
    await call(c, 'PUT', '/shop/deploy-blobs/big', { body: big });
    const aws = new AwsClient({ ...c, region: WORKER_STORAGE_REGION, service: 's3' });
    for (const [key, n] of [['deploy/shop/v1/manifest.json', 577], ['deploy-blobs/big', 3 << 20]] as const) {
      const res = await aws.fetch(`http://127.0.0.1:${srv.port}/v1/worker-storage/shop/${key}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-length'), `${key} went out without a length`).toBe(String(n));
      expect((await res.arrayBuffer()).byteLength).toBe(n);
    }
    // A range is sized by the range.
    const r = await aws.fetch(`http://127.0.0.1:${srv.port}/v1/worker-storage/shop/deploy-blobs/big`, { headers: { range: 'bytes=100-1048675' } });
    expect(r.status).toBe(206);
    expect(r.headers.get('content-length')).toBe(String(1 << 20));
    expect((await r.arrayBuffer()).byteLength).toBe(1 << 20);
  } finally { srv.stop(true); }
});

s3Test('an object over OBJECT_BUFFER_MAX goes out whole WITH its length, from a spool that is then removed', async () => {
  // Bun sends any streamed body chunked and celld refuses a GET without a
  // length: `celld r2 get` of a 100 MB object failed on dev (2026-10-21).
  const dir = mkdtempSync(join(tmpdir(), 'ws-spool-'));
  _setFileUploadSpoolDirForTests(dir);
  _setSpoolHoldForTests(200);
  const srv = Bun.serve({ port: 0, fetch: (req) => handleWorkerStorage(req) });
  try {
    const c = cred('shop');
    const n = OBJECT_BUFFER_MAX + 70_001;
    const obj = new Uint8Array(n);
    for (let i = 0; i < n; i++) obj[i] = i % 251;
    expect((await call(c, 'PUT', '/shop/r2/b/huge.bin', { body: obj })).status).toBe(200);
    const aws = new AwsClient({ ...c, region: WORKER_STORAGE_REGION, service: 's3', retries: 0 });
    const url = `http://127.0.0.1:${srv.port}/v1/worker-storage/shop/r2/b/huge.bin`;
    const res = await aws.fetch(url);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe(String(n));
    expect(Bun.hash(await res.arrayBuffer())).toBe(Bun.hash(obj));
    // A range is sent as the provider cut it: Bun cuts a file body by the
    // request's Range itself, unless the answer already says 206.
    const from = 1_000_003;
    const r = await aws.fetch(url, { headers: { range: `bytes=${from}-` } });
    expect(r.status).toBe(206);
    expect(r.headers.get('content-range')).toBe(`bytes ${from}-${n - 1}/${n}`);
    expect(r.headers.get('content-length')).toBe(String(n - from));
    expect(Bun.hash(await r.arrayBuffer())).toBe(Bun.hash(obj.subarray(from)));
    await Bun.sleep(1000);
    expect(readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith('.upload'))).toEqual([]);
    // A full spool is a SlowDown celld retries, never a chunked body it refuses.
    _setFileUploadSpoolLimitsForTests({ capacityBytes: 1 });
    const full = await aws.fetch(url);
    expect(full.status).toBe(503);
    expect(await full.text()).toContain('SlowDown');
  } finally {
    srv.stop(true);
    _resetFileUploadSpoolForTests();
    _setFileUploadSpoolDirForTests(FILE_UPLOAD_SPOOL_DIR);
    _setSpoolHoldForTests(60_000);
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

s3Test('a body past the API listener cap (a container image) PUTs through the worker-storage listener', async () => {
  // `celld deploy` PUTs an image whole; the Sandbox SDK's is a 593 MB tar, and
  // the API listener answered it 413 on dev (2026-10-21).
  const own = Bun.serve({ port: 0, ...workerStorageServeOptions({ fetch: handleWorkerStorage }) });
  const api = Bun.serve({ port: 0, maxRequestBodySize: MAX_REQUEST_BODY_BYTES, fetch: handleWorkerStorage });
  try {
    const c = cred('shop');
    const n = MAX_REQUEST_BODY_BYTES + 4096;
    const body = new Uint8Array(n).fill(9);
    const aws = new AwsClient({ ...c, region: WORKER_STORAGE_REGION, service: 's3', retries: 0 });
    const put = (port: number) => aws.fetch(`http://127.0.0.1:${port}/v1/worker-storage/shop/deploy/images/big.tar`,
      { method: 'PUT', body, headers: { 'content-length': String(n) } });
    expect((await put(api.port!)).status).toBe(413);
    expect((await put(own.port!)).status).toBe(200);
    expect((await call(c, 'HEAD', '/shop/deploy/images/big.tar')).headers.get('content-length')).toBe(String(n));
    // It serves worker storage and nothing else.
    expect((await fetch(`http://127.0.0.1:${own.port}/v1/sandboxes`)).status).toBe(404);
  } finally { own.stop(true); api.stop(true); }
}, 60_000);

s3Test('an object stored gzip-encoded goes out as stored: its bytes, its Content-Encoding, its length', async () => {
  // R2's httpMetadata.contentEncoding is S3's Content-Encoding. Bun's fetch
  // gunzips an answer that says gzip unless told not to, so `celld r2 get` of
  // such an object returned other bytes (dev, 2026-10-20: 9 for the 29 stored).
  const srv = Bun.serve({ port: 0, fetch: (req) => handleWorkerStorage(req) });
  try {
    const c = cred('shop');
    const gz = Bun.gzipSync(new TextEncoder().encode('hello gz\n'.repeat(20)));
    await call(c, 'PUT', '/shop/r2/b/enc.gz', { body: gz, headers: { 'content-encoding': 'gzip', 'content-type': 'text/plain' } });
    const aws = new AwsClient({ ...c, region: WORKER_STORAGE_REGION, service: 's3' });
    const signed = await aws.sign(`http://127.0.0.1:${srv.port}/v1/worker-storage/shop/r2/b/enc.gz`);
    const res = await fetch(signed, { decompress: false } as RequestInit);   // celld's client never decodes
    expect(res.status).toBe(200);
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(res.headers.get('content-length')).toBe(String(gz.byteLength));
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(gz);
  } finally { srv.stop(true); }
});

s3Test('through Cloudflare, a gzip-encoded object is decoded HERE and sent with its exact length', async () => {
  // Cloudflare gunzips an answer that says gzip for a client that did not ask
  // for gzip — celld never does — no-transform or not, and drops the length
  // celld requires (dev, 2026-10-20: celld r2 get wrote an empty file, head
  // failed). Decoding before it does leaves Cloudflare nothing to change.
  const srv = Bun.serve({ port: 0, fetch: (req) => handleWorkerStorage(req) });
  try {
    const c = cred('shop');
    const plain = new TextEncoder().encode('hello gz\n'.repeat(20));
    await call(c, 'PUT', '/shop/r2/b/enc-cf.gz', { body: Bun.gzipSync(plain), headers: { 'content-encoding': 'gzip' } });
    const aws = new AwsClient({ ...c, region: WORKER_STORAGE_REGION, service: 's3' });
    const signed = await aws.sign(`http://127.0.0.1:${srv.port}/v1/worker-storage/shop/r2/b/enc-cf.gz`, { headers: { 'cf-ray': 'a4d982b96a9bdfc0-BEG' } });
    const res = await fetch(signed, { decompress: false } as RequestInit);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(res.headers.get('content-length')).toBe(String(plain.byteLength));
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(plain);
  } finally { srv.stop(true); }
});

s3Test('a decoded GET reserves the body budget for what it may hold, not its compressed length', async () => {
  // A small gzip inflates to up to OBJECT_BUFFER_MAX when decoded here. Reserving
  // the compressed length let one org's concurrent GETs of a gzip bomb hold GiBs
  // against a budget that saw MBs. The decode path keys on cf-ray, which any
  // client can send.
  const budget = await import('./bodyBudget');
  const real = budget.acquireBodyBudget;
  const asked: number[] = [];
  const spy = spyOn(budget, 'acquireBodyBudget').mockImplementation(((n: number, ...rest: any[]) => { asked.push(n); return (real as any)(n, ...rest); }) as any);
  try {
    const c = cred('shop');
    const plain = new Uint8Array(1 << 20);   // 1 MiB of zeros: about 1 KB of gzip
    const gz = Bun.gzipSync(plain);
    expect(gz.byteLength).toBeLessThan(16 * 1024);
    await call(c, 'PUT', '/shop/r2/b/bomb.gz', { body: gz, headers: { 'content-encoding': 'gzip' } });
    asked.length = 0;
    const res = await call(c, 'GET', '/shop/r2/b/bomb.gz', { headers: { 'cf-ray': 'a4d982b96a9bdfc0-BEG' } });
    expect(res.status).toBe(200);
    expect((await res.arrayBuffer()).byteLength).toBe(plain.byteLength);
    expect(asked.length, 'the GET took a budget lease').toBeGreaterThan(0);
    expect(Math.max(...asked), `reserved ${asked.join(',')} B for a ${gz.byteLength} B gzip of ${plain.byteLength} B`).toBeGreaterThanOrEqual(plain.byteLength);
    // A plain (not decoded) GET still reserves its exact length.
    await call(c, 'PUT', '/shop/r2/b/plain', { body: 'abc' });
    asked.length = 0;
    expect((await call(c, 'GET', '/shop/r2/b/plain')).status).toBe(200);
    expect(asked).toEqual([3]);
  } finally { spy.mockRestore(); }
});

s3Test('through Cloudflare every answer is no-transform; a direct answer keeps the Cache-Control it was stored with', async () => {
  // Cloudflare asks the origin for gzip, so Caddy's `encode zstd gzip`
  // compresses and Cloudflare decodes for a client that did not ask — without
  // the length. Both skip a no-transform response. Off that path (a DNS-only
  // PT_WORKER_STORAGE_URL) nothing re-encodes, and the header is R2 metadata:
  // celld r2 head reported "no-transform" as an object's cacheControl.
  const c = cred('shop');
  const CF = { 'cf-ray': 'a4d982b96a9bdfc0-BEG' };
  await call(c, 'PUT', '/shop/deploy/shop/v2/manifest.json', { body: '{}', headers: { 'content-type': 'application/json' } });
  await call(c, 'PUT', '/shop/r2/b/cached', { body: 'x', headers: { 'cache-control': 'max-age=60' } });
  for (const [what, res] of [
    ['object GET', await call(c, 'GET', '/shop/deploy/shop/v2/manifest.json', { headers: CF })],
    ['HEAD', await call(c, 'HEAD', '/shop/deploy/shop/v2/manifest.json', { headers: CF })],
    ['listing', await call(c, 'GET', '/shop?list-type=2', { headers: CF })],
    ['missing key', await call(c, 'GET', '/shop/nope', { headers: CF })],
    ['bad signature', await handleWorkerStorage(new Request(BASE + '/shop/x', { headers: CF }))],
  ] as const) {
    expect(res.headers.get('cache-control') ?? '', what).toContain('no-transform');
  }
  expect((await call(c, 'GET', '/shop/r2/b/cached', { headers: CF })).headers.get('cache-control')).toBe('max-age=60, no-transform');
  expect((await call(c, 'GET', '/shop/r2/b/cached')).headers.get('cache-control')).toBe('max-age=60');
  expect((await call(c, 'HEAD', '/shop/deploy/shop/v2/manifest.json')).headers.get('cache-control')).toBeNull();
});

s3Test('conditional writes keep the compare-and-swap contract celld deploys with', async () => {
  const c = cred('shop');
  const ptr = JSON.stringify({ script_name: 'shop', version: '0123456789abcdef', prefix: 'deploy/shop/0123456789abcdef', rollout: { percent: 100 } });
  expect((await call(c, 'PUT', '/shop/deploy/shop/current.json', { body: ptr, headers: { 'if-none-match': '*' } })).status).toBe(200);
  expect((await call(c, 'PUT', '/shop/deploy/shop/current.json', { body: ptr, headers: { 'if-none-match': '*' } })).status).toBe(412);
  const etag = (await call(c, 'HEAD', '/shop/deploy/shop/current.json')).headers.get('etag')!;
  expect((await call(c, 'PUT', '/shop/deploy/shop/current.json', { body: ptr, headers: { 'if-match': '"stale"' } })).status).toBe(412);
  expect((await call(c, 'PUT', '/shop/deploy/shop/current.json', { body: ptr, headers: { 'if-match': etag } })).status).toBe(200);
});

s3Test('a ranged GET answers 206 — celld refuses to start on a store that does not', async () => {
  const c = cred('shop');
  await call(c, 'PUT', '/shop/probe/range-x', { body: '0123456789abcdef' });
  const r = await call(c, 'GET', '/shop/probe/range-x', { headers: { range: 'bytes=6-10' } });
  expect(r.status).toBe(206);
  expect(r.headers.get('content-range')).toBe('bytes 6-10/16');
  expect(await r.text()).toBe('6789a');
});

s3Test('a listing is fenced to the worker and answered in its own namespace', async () => {
  const c = cred('shop');
  await call(c, 'PUT', '/shop/nodes/n1.json', { body: '{}' });
  // Another worker's object in the same org must not appear.
  await makeClient(s3Cfg()!).write(`orgs/${orgId}/workers/other/nodes/n2.json`, '{}');
  const l = await call(c, 'GET', '/shop?list-type=2&prefix=nodes%2F&max-keys=128');
  expect(l.status).toBe(200);
  const xml = await l.text();
  expect(xml).toContain('<Key>nodes/n1.json</Key>');
  expect(xml).not.toContain('n2.json');
  expect(xml).not.toContain('orgs/');
  // No prefix at all is the worker root, not the bucket.
  const all = await (await call(c, 'GET', '/shop?list-type=2')).text();
  expect(all).toContain('<Key>nodes/n1.json</Key>');
  expect(all).not.toContain('orgs/');
});

s3Test('HTTP lifecycle preserves orgs/ inside owned keys without crossing an org or worker', async () => {
  // PUT/GET worked for these keys, but LIST and DeleteObjects answered 502:
  // the XML backstop mistook a validated caller-owned suffix for a namespace
  // leak. The delete had already committed despite its error response.
  const otherOrg = await makeOrg(pg!);
  const worker = 'namespace';
  const objectName = 'r2/b/orgs/quarterly & 年.bin';
  const escapedKey = objectName.replace('&', '&amp;');
  const ownKey = `orgs/${orgId}/workers/${worker}/${objectName}`;
  const foreignKeys = [`orgs/${orgId}/workers/namespace-other/${objectName}`, `orgs/${otherOrg}/workers/${worker}/${objectName}`];
  const bytes = Uint8Array.from({ length: 4099 }, (_, i) => (i * 37 + 11) % 251);
  const sentinel = Uint8Array.of(19, 0, 255, 71, 83);
  const cfg = s3Cfg()!;
  const provider = new AwsClient({ accessKeyId: cfg.access, secretAccessKey: cfg.secret, region: cfg.region, service: 's3', retries: 0 });
  const direct = (method: string, k: string, body?: Uint8Array) =>
    provider.fetch(`${cfg.endpoint}/${encodeURIComponent(cfg.bucket)}/${k.split('/').map(encodeURIComponent).join('/')}`,
      { method, body, headers: body ? { 'content-length': String(body.byteLength) } : {} });
  const app = new Hono().all('/v1/worker-storage/*', (c) => handleWorkerStorage(c.req.raw));
  const srv = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
  const caller = new AwsClient({ ...cred(worker), region: WORKER_STORAGE_REGION, service: 's3', retries: 0 });
  const endpoint = `http://127.0.0.1:${srv.port}/v1/worker-storage/${worker}`;
  const objectUrl = `${endpoint}/${objectName.split('/').map(encodeURIComponent).join('/')}`;
  try {
    for (const k of foreignKeys) {
      const put = await direct('PUT', k, sentinel);
      expect(put.status).toBe(200);
      await put.arrayBuffer();
    }
    const put = await caller.fetch(objectUrl, { method: 'PUT', body: bytes, headers: { 'content-length': String(bytes.byteLength) } });
    expect(put.status).toBe(200);
    await put.arrayBuffer();
    expect(new Uint8Array(await (await direct('GET', ownKey)).arrayBuffer())).toEqual(bytes);
    const get = await caller.fetch(objectUrl);
    expect(get.status).toBe(200);
    expect(get.headers.get('content-length')).toBe(String(bytes.length));
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(bytes);
    const range = await caller.fetch(objectUrl, { headers: { range: 'bytes=31-180' } });
    expect(range.status).toBe(206);
    expect(range.headers.get('content-range')).toBe(`bytes 31-180/${bytes.length}`);
    expect(new Uint8Array(await range.arrayBuffer())).toEqual(bytes.subarray(31, 181));
    for (const [query, expected] of [
      ['list-type=2&prefix=r2%2Fb%2Forgs%2F', `<Key>${escapedKey}</Key>`],
      ['list-type=2&prefix=r2%2Fb%2F&delimiter=%2F', '<CommonPrefixes><Prefix>r2/b/orgs/</Prefix></CommonPrefixes>'],
    ]) {
      const listed = await caller.fetch(`${endpoint}?${query}`);
      expect(listed.status).toBe(200);
      const xml = await listed.text();
      expect(xml).toContain(expected!);
      expect(xml).not.toContain(orgId);
      expect(xml).not.toContain(otherOrg);
      expect(xml).not.toContain('namespace-other');
    }
    const deleted = await caller.fetch(`${endpoint}?delete`, {
      method: 'POST', body: `<Delete><Object><Key>${escapedKey}</Key></Object></Delete>`, headers: { 'content-type': 'application/xml' },
    });
    expect(deleted.status).toBe(200);
    const xml = await deleted.text();
    expect(xml).toContain(`<Key>${escapedKey}</Key>`);
    expect(xml).not.toContain(orgId);
    expect((await direct('HEAD', ownKey)).status).toBe(404);
    for (const k of foreignKeys) expect(new Uint8Array(await (await direct('GET', k)).arrayBuffer())).toEqual(sentinel);
  } finally {
    srv.stop(true);
    try {
      const cleanup = await Promise.allSettled([ownKey, ...foreignKeys].map(async (k) => {
        const deleted = await direct('DELETE', k);
        expect(deleted.ok).toBe(true);
        await deleted.arrayBuffer();
        expect((await direct('HEAD', k)).status).toBe(404);
      }));
      expect(cleanup.filter((r) => r.status === 'rejected')).toEqual([]);
    } finally {
      await cleanupOrg(pg!, otherOrg);
      expect(await pg!`SELECT id FROM bauth_organization WHERE id = ${otherOrg}`).toHaveLength(0);
    }
  }
});

s3Test('DeleteObjects deletes the named keys inside the worker, and only those', async () => {
  const c = cred('shop');
  for (const k of ['r2/b/a.txt', 'r2/b/b.txt']) await call(c, 'PUT', `/shop/${k}`, { body: k });
  const body = '<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>false</Quiet><Object><Key>r2/b/a.txt</Key></Object><Object><Key>r2/b/b.txt</Key></Object></Delete>';
  const md5 = new Bun.CryptoHasher('md5').update(body).digest('base64');
  const r = await call(c, 'POST', '/shop?delete', { body, headers: { 'content-md5': md5, 'content-type': 'application/xml' } });
  expect(r.status).toBe(200);
  const out = await r.text();
  expect(out).toContain('<Key>r2/b/a.txt</Key>');
  expect(out).not.toContain('orgs/');
  expect(await makeClient(s3Cfg()!).file(raw('r2/b/a.txt')).exists()).toBe(false);
  // A body naming a key outside the worker is refused whole, nothing deleted.
  await call(c, 'PUT', '/shop/keep.txt', { body: 'k' });
  const bad = '<Delete><Object><Key>keep.txt</Key></Object><Object><Key>../other/nodes/n2.json</Key></Object></Delete>';
  expect((await call(c, 'POST', '/shop?delete', { body: bad })).status).toBe(403);
  expect(await makeClient(s3Cfg()!).file(raw('keep.txt')).exists()).toBe(true);
});

s3Test('multipart upload round-trips — R2 puts over 8 MiB and every LTX file over 5 MiB use it', async () => {
  const c = cred('shop');
  const init = await call(c, 'POST', '/shop/r2/b/big.bin?uploads');
  expect(init.status).toBe(200);
  const initXml = await init.text();
  expect(initXml).toContain('<Key>r2/b/big.bin</Key>');
  const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(initXml)![1];
  const part = new Uint8Array(5 * 1024 * 1024).fill(3);
  const p1 = await call(c, 'PUT', `/shop/r2/b/big.bin?partNumber=1&uploadId=${encodeURIComponent(uploadId)}`, { body: part });
  expect(p1.status).toBe(200);
  const done = await call(c, 'POST', `/shop/r2/b/big.bin?uploadId=${encodeURIComponent(uploadId)}`,
    { body: `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${p1.headers.get('etag')}</ETag></Part></CompleteMultipartUpload>` });
  expect(done.status).toBe(200);
  expect(await done.text()).not.toContain('orgs/');
  expect((await call(c, 'HEAD', '/shop/r2/b/big.bin')).headers.get('content-length')).toBe(String(part.length));
});

// The same lifecycle for a key with orgs/ inside it. The provider answers
// CompleteMultipartUpload with the key in <Location> and a NoSuchKey with it in
// <Resource>; both were read whole by the backstop, so the upload answered 502
// after MinIO had written the object, and a missing key 502 instead of 404.
s3Test('a multipart upload and a NoSuchKey for a key with orgs/ inside it answer as for any key', async () => {
  const c = cred('shop');
  const key = 'r2/b/orgs/big.bin';
  const init = await call(c, 'POST', `/shop/${key}?uploads`);
  expect(init.status).toBe(200);
  const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(await init.text())![1];
  const part = new Uint8Array(5 * 1024 * 1024).fill(5);
  const p1 = await call(c, 'PUT', `/shop/${key}?partNumber=1&uploadId=${encodeURIComponent(uploadId)}`, { body: part });
  expect(p1.status).toBe(200);
  const done = await call(c, 'POST', `/shop/${key}?uploadId=${encodeURIComponent(uploadId)}`,
    { body: `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${p1.headers.get('etag')}</ETag></Part></CompleteMultipartUpload>` });
  const doneXml = await done.text();
  expect(done.status, doneXml).toBe(200);
  expect(doneXml).toContain(`<Key>${key}</Key>`);
  expect(doneXml).not.toContain(orgId);
  expect((await call(c, 'HEAD', `/shop/${key}`)).headers.get('content-length')).toBe(String(part.length));

  const gone = await call(c, 'GET', '/shop/r2/b/orgs/gone.bin');
  const goneXml = await gone.text();
  expect(gone.status, goneXml).toBe(404);
  expect(goneXml).not.toContain(orgId);
});

s3Test('an object whose own metadata says orgs/ reads back with it, by GET, HEAD and a response override', async () => {
  const c = cred('shop');
  const key = 'r2/b/users/orgs/a.json';
  const own = { 'x-amz-meta-path': 'users/orgs/a.json', 'content-disposition': 'attachment; filename="orgs/q3.pdf"' };
  expect((await call(c, 'PUT', `/shop/${key}`, { body: '{"a":1}', headers: { 'content-type': 'application/json', ...own } })).status).toBe(200);
  for (const method of ['GET', 'HEAD']) {
    const res = await call(c, method, `/shop/${key}`);
    expect(res.status, `${method}: ${res.status === 200 ? '' : await res.text()}`).toBe(200);
    for (const [k, v] of Object.entries(own)) expect(res.headers.get(k), `${method} ${k}`).toBe(v);
  }
  const over = await call(c, 'GET', `/shop/${key}?response-content-disposition=${encodeURIComponent('inline; filename="orgs/x.json"')}`);
  expect(over.status).toBe(200);
  expect(over.headers.get('content-disposition')).toBe('inline; filename="orgs/x.json"');
  expect(await over.text()).toBe('{"a":1}');
});

s3Test('a version celld uploads appears in the Workers version index', async () => {
  const c = cred('shop');
  const manifest = JSON.stringify({ schema_version: 2, version: 'fedcba9876543210', script_name: 'shop', main_module: 'index.js', do_classes: [], sqlite_classes: [],
    modules: [{ name: 'index.js', bytes: 42, sha256: 'x' }], raw_metadata: {} });
  expect((await call(c, 'PUT', '/shop/deploy/shop/fedcba9876543210/manifest.json', { body: manifest })).status).toBe(200);
  const idx = JSON.parse(await makeClient(s3Cfg()!).file(raw('versions/fedcba9876543210.json')).text());
  expect(idx.script_name).toBe('shop');
  expect(idx.bytes).toBe(42);
});

s3Test('every credential that should not work does not', async () => {
  // Another worker's credential, naming this worker's bucket.
  expect((await call(cred('other'), 'GET', '/shop/nodes/n1.json')).status).toBe(403);
  // A credential whose API key was revoked.
  expect((await call(cred('shop', 'key_revoked'), 'GET', '/shop/nodes/n1.json')).status).toBe(403);
  // An expired one.
  const old = mintWorkerStorageCredential({ orgId, worker: 'shop', expiresAt: Math.floor(Date.now() / 1000) - 5, apiKeyId: 'key_live', userId: null });
  expect((await call(old, 'GET', '/shop/nodes/n1.json')).status).toBe(403);
  // A traversal out of the worker, however it is spelled.
  for (const p of ['/shop/..%2Fother%2Fnodes%2Fn2.json', '/shop/a%2F..%2F..%2Fother%2Fx']) {
    expect((await call(cred('shop'), 'GET', p)).status, p).toBe(403);
  }
  // A header that names a second key.
  expect((await call(cred('shop'), 'PUT', '/shop/x', { body: 'x', headers: { 'x-amz-copy-source': `/pt-int/orgs/${orgId}/workers/other/nodes/n2.json` } })).status).toBe(501);
});

// A credential minted from a session (no API key) is alive only while its user
// is an unbanned member of the org: member removal and bans revoke keys and
// sessions, and this stateless credential used to outlive both for its 12 h
// TTL (review 2026-11-16). One user per case: the verdict is cached 30 s.
dbTest('a session-minted credential dies with its user\'s membership or a ban', async () => {
  const stamp = `${process.pid}_${Date.now().toString(36)}`;
  const users: string[] = [];
  const user = async (tag: string, member: boolean, banned = false) => {
    const id = `user_ws_${tag}_${stamp}`;
    users.push(id);
    await pg!`INSERT INTO bauth_user (id, name, email, email_verified, banned, created_at, updated_at)
              VALUES (${id}, 'ws', ${id + '@example.com'}, true, ${banned}, now(), now())`;
    if (member) await pg!`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at) VALUES (${'mem_' + id}, ${orgId}, ${id}, 'member', now())`;
    return id;
  };
  const status = async (userId: string) => (await call(
    mintWorkerStorageCredential({ orgId, worker: 'shop', expiresAt: exp(), apiKeyId: null, userId }), 'GET', '/shop/deploy/current.json')).status;
  try {
    const removed = await user('removed', false);
    const banned = await user('banned', true, true);
    const member = await user('member', true);
    expect(await status(removed)).toBe(403);
    expect(await status(banned)).toBe(403);
    expect(await status(member)).not.toBe(403);
  } finally {
    for (const id of users) {
      await pg!`DELETE FROM bauth_member WHERE user_id = ${id}`;
      await pg!`DELETE FROM bauth_user WHERE id = ${id}`;
    }
  }
});

// ── one org's deletions never push out another org's ──────────────────────────
//
// The record was one map of the newest WORKER_DELETIONS_MAX entries across ALL
// orgs, oldest out first. An org with Workers that created and deleted ~2000 of
// its own pushed out another org's entry, and a leaked storage credential of
// that org's deleted Worker worked again until its own expiry (up to 12 h).
// No S3 here: the record, the grant check, and the route with a fake bucket.

/** Replace the record with exactly `entries`, for one test; restored after. */
async function withDeletionRecord(entries: Record<string, number>, fn: () => Promise<void>) {
  const saved = await dbGlobal.select().from(appConfig).where(eq(appConfig.key, K.WORKER_DELETIONS));
  try {
    await dbGlobal.insert(appConfig).values({ key: K.WORKER_DELETIONS, value: entries as any, updatedBy: 'workerStorage.int', updatedAt: new Date() })
      .onConflictDoUpdate({ target: appConfig.key, set: { value: entries as any } });
    await loadConfig();
    await fn();
  } finally {
    if (saved[0]) await dbGlobal.insert(appConfig).values(saved[0]).onConflictDoUpdate({ target: appConfig.key, set: { value: saved[0].value } });
    else await dbGlobal.delete(appConfig).where(eq(appConfig.key, K.WORKER_DELETIONS));
    await loadConfig();
  }
}
const KEEP_MS = CREDENTIAL_TTL_MAX_S * 1000;

dbTest('a create/delete loop in one org cannot push another org\'s deletion out of the record', async () => {
  const now = Date.now();
  const victimAt = now - 60_000;                       // the oldest entry, deleted a minute ago
  const entries: Record<string, number> = { [`org_victim_${orgId}/shop`]: victimAt };
  for (let i = 0; i < WORKER_DELETIONS_MAX - 1; i++) entries[`${orgId}/loop-${i}`] = now - 30_000 + i;
  await withDeletionRecord(entries, async () => {
    // The victim's credential, minted before its Worker was deleted, is dead.
    const grant = { orgId: `org_victim_${orgId}`, worker: 'shop', issuedAt: victimAt - 1000, expiresAt: Math.floor(now / 1000) + 3600 } as any;
    expect(grantPredatesDeletion(grant, workerDeletedAt(`org_victim_${orgId}`, 'shop'))).toBe(true);
    // One more delete in the looping org.
    await recordWorkerDeletion(orgId, 'loop-next', { at: now, keepMs: KEEP_MS });
    expect(workerDeletedAt(`org_victim_${orgId}`, 'shop')).toBe(victimAt);
    expect(grantPredatesDeletion(grant, workerDeletedAt(`org_victim_${orgId}`, 'shop'))).toBe(true);
    // The looping org's newest deletion landed; its own oldest made room.
    expect(workerDeletedAt(orgId, 'loop-next')).toBe(now);
    expect(workerDeletedAt(orgId, 'loop-0')).toBeNull();
  });
}, 60_000);

dbTest('a record full of other orgs\' live deletions refuses a new one instead of pushing theirs out', async () => {
  const now = Date.now();
  const entries: Record<string, number> = {};
  for (let i = 0; i < WORKER_DELETIONS_MAX; i++) entries[`org_other_${i % 40}/w-${i}`] = now - 1000 + (i % 500);
  await withDeletionRecord(entries, async () => {
    await expect(recordWorkerDeletion(orgId, 'mine', { at: now, keepMs: KEEP_MS })).rejects.toThrow();
    expect(workerDeletedAt('org_other_0', 'w-0')).toBe(entries['org_other_0/w-0']);
    expect(workerDeletedAt(orgId, 'mine')).toBeNull();
  });
}, 60_000);

dbTest('DELETE /v1/workers/:name answers 503 and aborts nothing when the deletion cannot be recorded, for a folder of unfinished uploads too', async () => {
  // It used to abort the uploads, swallow the failed record and answer 200:
  // the credential that started them stayed live.
  const now = Date.now();
  const entries: Record<string, number> = {};
  for (let i = 0; i < WORKER_DELETIONS_MAX; i++) entries[`org_other_${i % 40}/w-${i}`] = now - 1000;
  const prefix = `orgs/${orgId}/workers/uploads-only/`;
  const aborted: string[] = [];
  __setWorkerStoreForTests({ list: async () => ({ contents: [] }), file: () => ({ text: async () => { throw Object.assign(new Error('no'), { code: 'NoSuchKey' }); } }) });
  __setWorkerUploadsClient({
    list: async () => ({ uploads: [{ key: `${prefix}data/big.bin`, uploadId: 'u1', initiated: now - 1000 }] }),
    partBytes: async () => 0,
    abort: async (key: string) => { aborted.push(key); },
  } as any);
  try {
    await withDeletionRecord(entries, async () => {
      const app = new Hono();
      app.use('*', async (c: any, next: any) => { c.set('auth', { orgId, apiKeyId: 'key_live', role: 'org' }); await next(); });
      app.route('/', workersRoute);
      const r = await app.request('/uploads-only', { method: 'DELETE' });
      expect(r.status, await r.clone().text()).toBe(503);
      expect(((await r.json()) as any).code).toBe('delete_not_recorded');
      expect(aborted).toEqual([]);
    });
  } finally {
    __setWorkerStoreForTests(null);
    __setWorkerUploadsClient(null);
  }
}, 60_000);
