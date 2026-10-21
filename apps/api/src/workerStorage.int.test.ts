import { test, expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { AwsClient } from 'aws4fetch';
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
const { handleWorkerStorage, _setKeyStatusForTests, _setSpoolHoldForTests, OBJECT_BUFFER_MAX, workerStorageServeOptions } = await import('./api/workerStorage');
const { MAX_REQUEST_BODY_BYTES } = await import('./limits');
const { _setFileUploadSpoolDirForTests, _setFileUploadSpoolLimitsForTests, _resetFileUploadSpoolForTests, FILE_UPLOAD_SPOOL_DIR } = await import('./fileUploadSpool');
const { mintWorkerStorageCredential, WORKER_STORAGE_REGION } = await import('./workerStorage');
const { s3Cfg, makeClient } = await import('./s3');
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
});
afterAll(async () => {
  if (!pg) return;
  if (S3) { const c = makeClient(s3Cfg()!); const l = await c.list({ prefix: `orgs/${orgId}/` }); for (const o of (l.contents ?? []) as { key: string }[]) await c.delete(o.key).catch(() => {}); }
  await cleanupOrg(pg, orgId);
  await pg.end();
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
