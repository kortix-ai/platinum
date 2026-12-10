// The volume S3 API under an app's own S3 client (the JavaScript SDK v3, as
// an app's object store drives it, and a raw socket for what the wire
// carries): a presigned PUT made with the SDK's defaults, a bucket asked for
// Object Lock, a GET's Content-Length, and what a 500 logs. The S3 front
// and the real files-API routes, a real `sharedfs metad`, a real Postgres.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import net from 'node:net';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();

const { Hono } = await import('hono');
const { AwsClient } = await import('aws4fetch');
const { S3Client, PutObjectCommand, GetObjectCommand, GetObjectLockConfigurationCommand } = await import('@aws-sdk/client-s3');
const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner');
const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { loadConfig } = await import('../config');
const { hasGo, startTestMetad } = await import('../test/sharedfsMetad');
const { volumesRoute } = await import('./volumes');
const { volumeS3Front, volumeS3Credential, GET_BUFFER_MAX_BYTES } = await import('./volumeS3');
const { internalAuth } = await import('../internalRequest');
const { checksumOf } = await import('../s3Checksum');

const pg = intPg();
const orgs: string[] = [];
let hostId = '';
let metad: Awaited<ReturnType<typeof startTestMetad>> | null = null;

/** A files-API answer the next matching dispatched call gets in place of the real one. */
let injected: { match: (req: Request) => boolean; res: () => Response } | null = null;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', volumeS3Front((req) => {
  const i = injected;
  if (i && i.match(req)) { injected = null; return i.res(); }
  return app.fetch(req);
}));
app.use('/v1/*', async (c, next) => {
  const a = internalAuth(c.req.raw);
  if (!a) return c.json({ error: 'unauthorized' }, 401);
  c.set('auth', a);
  await next();
});
app.route('/v1/volumes', volumesRoute);
let server: ReturnType<typeof Bun.serve> | null = null;

type Cred = { accessKeyId: string; secretAccessKey: string };
async function orgWithKey(): Promise<{ s3: InstanceType<typeof AwsClient>; cred: Cred }> {
  const org = await makeOrg(pg);
  orgs.push(org);
  const keyId = `key_s3cmp${randomBytes(8).toString('hex')}`;
  const prefix = `pt_live_${randomBytes(6).toString('hex')}`;
  const token = `${prefix}_${randomBytes(16).toString('hex')}`;
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name)
           VALUES (${keyId}, ${org}, ${prefix}, ${createHash('sha256').update(token).digest('hex')}, ${pg.json(['*'])}, 's3 compat test')`;
  const c = (await volumeS3Credential(keyId))!;
  const cred = { accessKeyId: c.access_key_id, secretAccessKey: c.secret_access_key };
  return { cred, s3: new AwsClient({ ...cred, service: 's3', region: 'auto' }) };
}
/** The SDK as an app configures it: defaults (checksums WHEN_SUPPORTED), path-style, on the served port. */
const sdk = (cred: Cred, endpoint = `http://127.0.0.1:${server!.port}/v1/s3`) =>
  new S3Client({ region: 'auto', endpoint, forcePathStyle: true, credentials: cred });

const S3 = 'http://s3.platinum.test';
async function call(c: InstanceType<typeof AwsClient>, method: string, path: string, init: { body?: string | Uint8Array; headers?: Record<string, string> } = {}) {
  const req = await c.sign(`${S3}${path}`, { method, body: init.body, headers: init.headers });
  if (init.body === undefined) return app.fetch(req);
  const h = new Headers(req.headers);
  h.set('content-length', String(typeof init.body === 'string' ? Buffer.byteLength(init.body) : init.body.byteLength));
  return app.fetch(new Request(req.url, { method, headers: h, body: init.body }));
}
const code = async (r: Response) => /<Code>([^<]*)<\/Code>/.exec(await r.text())?.[1];
const bucket = async (s3: InstanceType<typeof AwsClient>, name: string) => { expect((await call(s3, 'PUT', `/${name}`)).status).toBe(200); return name; };

/** A GET over a raw socket: the response head exactly as sent, and how many body bytes followed it. */
function rawGet(port: number, req: Request): Promise<{ head: string; bodyBytes: number; sha: string }> {
  const u = new URL(req.url);
  const lines = [`GET ${u.pathname}${u.search} HTTP/1.1`, `Host: ${u.host}`, 'Connection: close'];
  for (const [k, v] of req.headers) if (k !== 'host') lines.push(`${k}: ${v}`);
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(`${lines.join('\r\n')}\r\n\r\n`));
    const parts: Buffer[] = [];
    s.on('data', (d: Buffer) => parts.push(d));
    s.on('error', reject);
    s.on('close', () => {
      const all = Buffer.concat(parts);
      const i = all.indexOf('\r\n\r\n');
      const body = all.subarray(i + 4);
      resolve({ head: all.subarray(0, i).toString('latin1'), bodyBytes: body.byteLength, sha: createHash('sha256').update(body).digest('hex') });
    });
  });
}
const header = (head: string, name: string) => head.split('\r\n').find((l) => l.toLowerCase().startsWith(`${name}:`))?.slice(name.length + 1).trim() ?? null;

beforeAll(async () => {
  if (!DB_READY || !hasGo) return;
  await loadConfig();
  hostId = await makeHost(pg);
  await pg`UPDATE hosts SET metadata = jsonb_build_object('sharedfsV', 1), last_heartbeat = now() + interval '1 hour' WHERE id = ${hostId}`;
  metad = await startTestMetad();
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => app.fetch(req) });
}, 120_000);
afterAll(async () => {
  server?.stop(true);
  metad?.stop();
  if (DB_READY) {
    for (const o of orgs) {
      await pg`DELETE FROM api_keys WHERE org_id = ${o}`;
      await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${o}`;
      await pg`DELETE FROM volume_s3_objects WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${o})`;
      await pg`DELETE FROM volumes WHERE org_id = ${o}`;
      await pg`DELETE FROM volume_org_usage WHERE org_id = ${o}`;
      await cleanupOrg(pg, o);
    }
    if (hostId) await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  }
  await pg.end();
}, 60_000);

dbTest('a presigned PUT made with the SDK\'s defaults takes a body: the preset empty-body CRC32 is not held against it; real checksums still are', async () => {
  if (!hasGo) return;
  const { s3, cred } = await orgWithKey();
  const b = await bucket(s3, `s3cmp-psn-${process.pid}`);
  const client = sdk(cred, S3);
  const url = await getSignedUrl(client, new PutObjectCommand({ Bucket: b, Key: 'up/report.pdf', ContentType: 'application/pdf' }), { expiresIn: 300 });
  // What the SDK (3.729 on) signs: the CRC32 of the empty body it had when presigning.
  expect(new URL(url).searchParams.get('x-amz-checksum-crc32')).toBe('AAAAAA==');
  const body = randomBytes(3000);
  // Before: 400 BadDigest, the body checked against the empty body's CRC32.
  const put = await app.fetch(new Request(url, { method: 'PUT', body, headers: { 'content-type': 'application/pdf', 'content-length': String(body.byteLength) } }));
  expect(put.status, await put.clone().text()).toBe(200);
  // Nothing was verified, so no checksum is kept or claimed.
  expect(put.headers.get('x-amz-checksum-crc32')).toBeNull();
  const got = await call(s3, 'GET', `/${b}/up/report.pdf`, { headers: { 'x-amz-checksum-mode': 'ENABLED' } });
  expect([got.status, got.headers.get('x-amz-checksum-crc32'), Buffer.from(await got.arrayBuffer()).equals(body)]).toEqual([200, null, true]);
  // An empty body under it is the one the value names: verified, and kept.
  const emptyUrl = await getSignedUrl(client, new PutObjectCommand({ Bucket: b, Key: 'up/empty' }), { expiresIn: 300 });
  const empty = await app.fetch(new Request(emptyUrl, { method: 'PUT', body: '', headers: { 'content-length': '0' } }));
  expect([empty.status, empty.headers.get('x-amz-checksum-crc32')]).toEqual([200, 'AAAAAA==']);
  // A real checksum in the query is held to the bytes.
  const real = await getSignedUrl(client, new PutObjectCommand({ Bucket: b, Key: 'up/real', ChecksumCRC32: checksumOf('crc32', Buffer.from('other bytes')) }), { expiresIn: 300 });
  const wrong = await app.fetch(new Request(real, { method: 'PUT', body: 'real bytes', headers: { 'content-length': '10' } }));
  expect([wrong.status, await code(wrong)]).toEqual([400, 'BadDigest']);
  // As is the empty-body value as a header: only the presign's query value is the SDK's preset.
  const hdr = await call(s3, 'PUT', `/${b}/up/hdr`, { body: 'real bytes', headers: { 'x-amz-checksum-crc32': 'AAAAAA==' } });
  expect([hdr.status, await code(hdr)]).toEqual([400, 'BadDigest']);
  expect((await call(s3, 'HEAD', `/${b}/up/hdr`)).status).toBe(404);
}, 60_000);

dbTest('a presigned PUT is bound to the content-length and content-type it signed: other bytes or another type are refused; an unbound one is unchanged', async () => {
  if (!hasGo) return;
  const { s3, cred } = await orgWithKey();
  const b = await bucket(s3, `s3cmp-bound-${process.pid}`);
  const client = sdk(cred, S3);
  // The SDK signs content-length when given ContentLength; content-type when asked to.
  const url = await getSignedUrl(client, new PutObjectCommand({ Bucket: b, Key: 'up/avatar.png', ContentLength: 10, ContentType: 'image/png' }), { expiresIn: 300, signableHeaders: new Set(['content-type']) });
  expect(new URL(url).searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host');
  const put = (headers: Record<string, string>, body: string) => app.fetch(new Request(url, { method: 'PUT', headers, body }));
  const png = (n: number) => ({ 'content-type': 'image/png', 'content-length': String(n) });

  for (const [headers, body, want] of [
    [{ ...png(10), 'content-type': 'text/html' }, 'x'.repeat(10), 'SignatureDoesNotMatch'],   // another type
    [png(11), 'x'.repeat(11), 'SignatureDoesNotMatch'],                                       // another length
    [{ 'content-length': '10' }, 'x'.repeat(10), 'AccessDenied'],                             // a signed header missing
  ] as const) {
    const r = await put(headers, body);
    expect([r.status, await code(r)]).toEqual([403, want]);
  }
  // The signed length, with other bytes behind it: counted as they stream, not taken from the header.
  const longer = await put(png(10), 'x'.repeat(5000));
  expect([longer.status, await code(longer)]).toEqual([400, 'InvalidRequest']);
  const shorter = await put(png(10), 'x'.repeat(3));
  expect([shorter.status, await code(shorter)]).toEqual([400, 'IncompleteBody']);
  expect((await call(s3, 'HEAD', `/${b}/up/avatar.png`)).status).toBe(404);

  const ok = await put(png(10), '0123456789');
  expect(ok.status, await ok.clone().text()).toBe(200);
  const got = await call(s3, 'GET', `/${b}/up/avatar.png`);
  expect([got.status, got.headers.get('content-type'), await got.text()]).toEqual([200, 'image/png', '0123456789']);

  // A URL that signs neither takes any length and type, as before.
  const open = await getSignedUrl(client, new PutObjectCommand({ Bucket: b, Key: 'up/any' }), { expiresIn: 300 });
  expect(new URL(open).searchParams.get('X-Amz-SignedHeaders')).toBe('host');
  const any = await app.fetch(new Request(open, { method: 'PUT', body: 'x'.repeat(5000), headers: { 'content-type': 'text/plain', 'content-length': '5000' } }));
  expect(any.status, await any.clone().text()).toBe(200);
}, 60_000);

dbTest('Object Lock: a bucket has no configuration (404 as S3 answers it), and a PUT asking for a lock is refused, not written unlocked', async () => {
  if (!hasGo) return;
  const { s3, cred } = await orgWithKey();
  const b = await bucket(s3, `s3cmp-lock-${process.pid}`);
  // Before: 501 NotImplemented for ?object-lock.
  const get = await call(s3, 'GET', `/${b}?object-lock`);
  expect([get.status, await code(get)]).toEqual([404, 'ObjectLockConfigurationNotFoundError']);
  const err = await sdk(cred).send(new GetObjectLockConfigurationCommand({ Bucket: b })).catch((e) => e);
  expect([err?.name, err?.$metadata?.httpStatusCode]).toEqual(['ObjectLockConfigurationNotFoundError', 404]);
  expect(await code(await call(s3, 'GET', `/s3cmp-none-${process.pid}?object-lock`))).toBe('NoSuchBucket');
  const set = await call(s3, 'PUT', `/${b}?object-lock`, { body: '<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled></ObjectLockConfiguration>' });
  expect([set.status, await code(set)]).toEqual([409, 'InvalidBucketState']);
  // Before: 200, and the object written with no lock at all.
  for (const h of [
    { 'x-amz-object-lock-mode': 'COMPLIANCE', 'x-amz-object-lock-retain-until-date': '2030-01-01T00:00:00Z' },
    { 'x-amz-object-lock-legal-hold': 'ON' },
  ] as Array<Record<string, string>>) {
    const put = await call(s3, 'PUT', `/${b}/locked`, { body: 'x', headers: h });
    expect([put.status, await code(put)]).toEqual([400, 'InvalidRequest']);
    const mp = await call(s3, 'POST', `/${b}/locked?uploads`, { headers: h });
    expect([mp.status, await code(mp)]).toEqual([400, 'InvalidRequest']);
  }
  expect((await call(s3, 'HEAD', `/${b}/locked`)).status).toBe(404);
  // Hoisted into a presigned URL's query, the same refusal (not 501 for an unknown parameter).
  const url = await getSignedUrl(sdk(cred, S3), new PutObjectCommand({ Bucket: b, Key: 'locked', ObjectLockLegalHoldStatus: 'ON' }), { expiresIn: 300 });
  expect(new URL(url).searchParams.get('x-amz-object-lock-legal-hold')).toBe('ON');
  const pre = await app.fetch(new Request(url, { method: 'PUT', body: '', headers: { 'content-length': '0' } }));
  expect([pre.status, await code(pre)]).toEqual([400, 'InvalidRequest']);
  // A PUT without one is untouched.
  expect((await call(s3, 'PUT', `/${b}/plain`, { body: 'x' })).status).toBe(200);
}, 60_000);

dbTest('a GET up to the in-memory buffer sends its exact Content-Length on the wire (whole and ranged), and the SDK reads ContentLength; a larger one streams its bytes whole', async () => {
  if (!hasGo) return;
  const { s3, cred } = await orgWithKey();
  const b = await bucket(s3, `s3cmp-len-${process.pid}`);
  const port = server!.port!;
  const sha = (x: Uint8Array) => createHash('sha256').update(x).digest('hex');
  // Up to GET_BUFFER_MAX_BYTES: read whole, sent with its length.
  const size = GET_BUFFER_MAX_BYTES;
  const body = randomBytes(size);
  expect((await call(s3, 'PUT', `/${b}/fits.bin`, { body })).status).toBe(200);
  const at = `http://127.0.0.1:${port}/v1/s3/${b}/fits.bin`;
  const whole = await rawGet(port, await s3.sign(at, { method: 'GET' }));
  expect([whole.head.split('\r\n')[0], header(whole.head, 'content-length'), header(whole.head, 'transfer-encoding')]).toEqual(['HTTP/1.1 200 OK', String(size), null]);
  expect([whole.bodyBytes, whole.sha]).toEqual([size, sha(body)]);
  const from = 100, to = size - 200;
  const ranged = await rawGet(port, await s3.sign(at, { method: 'GET', headers: { range: `bytes=${from}-${to}` } }));
  expect([header(ranged.head, 'content-length'), header(ranged.head, 'content-range'), header(ranged.head, 'transfer-encoding')])
    .toEqual([String(to - from + 1), `bytes ${from}-${to}/${size}`, null]);
  expect([ranged.bodyBytes, ranged.sha]).toEqual([to - from + 1, sha(body.subarray(from, to + 1))]);
  const got = await sdk(cred).send(new GetObjectCommand({ Bucket: b, Key: 'fits.bin' }));
  expect(got.ContentLength).toBe(size);
  expect(sha(await got.Body!.transformToByteArray())).toBe(sha(body));
  // Past it the body streams (Bun sends a streamed body chunked, without its
  // length: a large GET's Content-Length is not served yet); its bytes arrive whole.
  const big = randomBytes(GET_BUFFER_MAX_BYTES + 1024 * 1024 + 7);
  expect((await call(s3, 'PUT', `/${b}/big.bin`, { body: big })).status).toBe(200);
  const gotBig = await sdk(cred).send(new GetObjectCommand({ Bucket: b, Key: 'big.bin' }));
  expect(sha(await gotBig.Body!.transformToByteArray())).toBe(sha(big));
}, 120_000);

dbTest('a 500 logs its cause: the files-API call that failed, and a thrown error\'s name, code and frames', async () => {
  if (!hasGo) return;
  const { s3 } = await orgWithKey();
  const b = await bucket(s3, `s3cmp-log-${process.pid}`);
  expect((await call(s3, 'PUT', `/${b}/k`, { body: 'v' })).status).toBe(200);
  const lines: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
  try {
    // A dispatched files-API 500 whose message is the object store's bare phrase.
    injected = {
      match: (req) => req.method === 'GET' && new URL(req.url).pathname.endsWith('/files/content'),
      res: () => Response.json({ error: 'an unexpected error has occurred', code: 'internal' }, { status: 500 }),
    };
    const r = await call(s3, 'GET', `/${b}/k`);
    expect([r.status, await code(r)]).toEqual([500, 'InternalError']);
    // A thrown one (the placeholder staging store refuses the upload).
    const t = await call(s3, 'POST', `/${b}/mp?uploads`);
    expect(t.status).toBe(500);
  } finally { console.warn = warn; injected = null; }
  const logged = lines.filter((l) => l.includes('[volume-s3]'));
  // Before: only "an unexpected error has occurred" for one, and nothing at all for the other.
  const dispatched = logged.find((l) => l.includes(`GET /${b}/k`));
  expect(dispatched).toContain(`cause: GET /v1/volumes/${b}/files/content answered 500 internal`);
  const thrown = logged.find((l) => l.includes(`POST /${b}/mp`));
  expect(thrown).toMatch(/-> 500 \([0-9A-F]{16}\): \S+/);
  expect(thrown).toMatch(/ \(at /);
}, 60_000);
