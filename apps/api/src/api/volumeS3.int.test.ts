// The volume S3 API end to end: an independent SigV4 client (aws4fetch)
// against the S3 front, the real files-API routes and schema, and a real
// `sharedfs metad` behind them. What it guards is what would leak or lose
// data if it broke: a credential reaches its own org's volumes and nothing
// else, dies with its key, cannot be replayed onto another body, and the core
// object calls do what S3 says. Multipart (which stages in object storage) is
// exercised by the client runs in docs/internal/volume-s3-api.md.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();

const { Hono } = await import('hono');
const { AwsClient } = await import('aws4fetch');
const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { loadConfig } = await import('../config');
const { hasGo, startTestMetad } = await import('../test/sharedfsMetad');
const { volumesRoute } = await import('./volumes');
const { volumeS3Front, volumeS3Credential } = await import('./volumeS3');
const { internalAuth, internalRequest } = await import('../internalRequest');
const { auditSafetyNet, flushAudit } = await import('../audit');
const { checksumOf } = await import('../s3Checksum');

const pg = intPg();
const orgs: string[] = [];
let hostId = '';
let metad: Awaited<ReturnType<typeof startTestMetad>> | null = null;

// The S3 front, then the files API it sends its requests to, as server.ts
// mounts them (minus the /v1 gates, which take the same AuthCtx).
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', volumeS3Front((req) => app.fetch(req)));
app.use('/v1/*', async (c, next) => {
  const a = internalAuth(c.req.raw);
  if (!a) return c.json({ error: 'unauthorized' }, 401);
  c.set('auth', a);
  await next();
});
app.use('/v1/*', auditSafetyNet);
app.route('/v1/volumes', volumesRoute);

async function orgWithKey(): Promise<{ org: string; keyId: string; s3: InstanceType<typeof AwsClient> }> {
  const org = await makeOrg(pg);
  orgs.push(org);
  const keyId = `key_s3test${randomBytes(8).toString('hex')}`;
  const prefix = `pt_live_${randomBytes(6).toString('hex')}`;
  const token = `${prefix}_${randomBytes(16).toString('hex')}`;
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name)
           VALUES (${keyId}, ${org}, ${prefix}, ${createHash('sha256').update(token).digest('hex')}, ${pg.json(['*'])}, 's3 test')`;
  const cred = (await volumeS3Credential(keyId))!;
  expect(cred.access_key_id).toBe(prefix);
  return { org, keyId, s3: new AwsClient({ accessKeyId: cred.access_key_id, secretAccessKey: cred.secret_access_key, service: 's3', region: 'auto' }) };
}

const S3 = 'http://s3.platinum.test';
async function call(c: InstanceType<typeof AwsClient>, method: string, path: string, init: { body?: string | Uint8Array; headers?: Record<string, string> } = {}) {
  return app.fetch(withLength(await c.sign(`${S3}${path}`, { method, body: init.body, headers: init.headers }), init.body));
}
/** What the wire carries and an in-process Request leaves out: the body's length. */
function withLength(req: Request, body: string | Uint8Array | undefined): Request {
  if (body === undefined) return req;
  const h = new Headers(req.headers);
  h.set('content-length', String(typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength));
  return new Request(req.url, { method: req.method, headers: h, body });
}
const code = async (r: Response) => /<Code>([^<]*)<\/Code>/.exec(await r.text())?.[1];

beforeAll(async () => {
  if (!DB_READY || !hasGo) return;
  await loadConfig();
  hostId = await makeHost(pg);
  await pg`UPDATE hosts SET metadata = jsonb_build_object('sharedfsV', 1), last_heartbeat = now() + interval '1 hour' WHERE id = ${hostId}`;
  metad = await startTestMetad();
}, 120_000);   // metad is built from source: a cold Go toolchain takes a while
afterAll(async () => {
  metad?.stop();
  if (DB_READY) {
    for (const o of orgs) {
      await pg`DELETE FROM api_keys WHERE org_id = ${o}`;
      await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${o}`;
      await pg`DELETE FROM volumes WHERE org_id = ${o}`;
      await pg`DELETE FROM volume_org_usage WHERE org_id = ${o}`;
      await cleanupOrg(pg, o);
    }
    if (hostId) await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  }
  await pg.end();
}, 60_000);

dbTest('an API key\'s S3 credential drives its org\'s shared volume: write, read, list, copy, delete', async () => {
  if (!hasGo) return;
  const { s3 } = await orgWithKey();
  const b = `s3e2e-${process.pid}`;
  expect((await call(s3, 'PUT', `/${b}`)).status).toBe(200);
  const put = await call(s3, 'PUT', `/${b}/docs/a.txt`, { body: 'hello world' });
  expect(put.status, await put.clone().text()).toBe(200);
  const etag = put.headers.get('etag')!;
  for (const k of ['docs/a-2/x', 'docs/a/b', 'docs/z']) expect((await call(s3, 'PUT', `/${b}/${k}`, { body: k })).status).toBe(200);

  const head = await call(s3, 'HEAD', `/${b}/docs/a.txt`);
  expect([head.status, head.headers.get('etag'), head.headers.get('content-length')]).toEqual([200, etag, '11']);
  const part = await call(s3, 'GET', `/${b}/docs/a.txt`, { headers: { range: 'bytes=-5' } });
  expect([part.status, await part.text(), part.headers.get('content-range')]).toEqual([206, 'world', 'bytes 6-10/11']);
  expect(await code(await call(s3, 'GET', `/${b}/docs/missing`))).toBe('NoSuchKey');

  // S3's byte order: a-2/ and a.txt sort before a/ though the folder "a" comes first by name.
  const keys = async (q: string) => [...(await (await call(s3, 'GET', `/${b}?list-type=2&${q}`)).text()).matchAll(/<(?:Key|Prefix)>([^<]*)<\/(?:Key|Prefix)>/g)].map((m) => m[1]);
  expect(await keys('prefix=docs/')).toEqual(['docs/', 'docs/a-2/x', 'docs/a.txt', 'docs/a/b', 'docs/z']);
  expect(await keys('prefix=docs/&delimiter=/')).toEqual(['docs/', 'docs/a.txt', 'docs/z', 'docs/a-2/', 'docs/a/']);

  const copy = await call(s3, 'PUT', `/${b}/copy.txt`, { headers: { 'x-amz-copy-source': `/${b}/docs/a.txt` } });
  expect(copy.status, await copy.clone().text()).toBe(200);
  expect(await (await call(s3, 'GET', `/${b}/copy.txt`)).text()).toBe('hello world');

  // Never versioned: versionId=null is the current object; any other id is refused, not answered with the current bytes.
  expect(await (await call(s3, 'GET', `/${b}/docs/a.txt?versionId=null`)).text()).toBe('hello world');
  for (const [m, h] of [['GET', {}], ['DELETE', {}], ['PUT', { 'x-amz-copy-source': `/${b}/docs/a.txt?versionId=old` }]] as const) {
    const r = await call(s3, m, `/${b}/${m === 'PUT' ? 'copy2.txt' : `docs/a.txt?versionId=old`}`, { headers: h });
    expect([r.status, await code(r)]).toEqual([400, 'InvalidArgument']);
  }
  expect((await call(s3, 'HEAD', `/${b}/docs/a.txt?versionId=old`)).status).toBe(400);

  expect(await code(await call(s3, 'DELETE', `/${b}`))).toBe('BucketNotEmpty');
  const del = `<Delete>${['docs/a.txt', 'docs/a-2/x', 'docs/a/b', 'docs/z', 'copy.txt', 'never-was'].map((k) => `<Object><Key>${k}</Key></Object>`).join('')}</Delete>`;
  const dr = await call(s3, 'POST', `/${b}?delete`, { body: del });
  const dx = await dr.text();
  expect(dx.match(/<Deleted>/g)?.length, dx).toBe(6);
  expect(await keys('')).toEqual(['']);
  // Folders are left, and are not objects: the bucket is empty to S3.
  expect((await call(s3, 'DELETE', `/${b}`)).status).toBe(204);
  expect(await code(await call(s3, 'GET', `/${b}?list-type=2`))).toBe('NoSuchBucket');
}, 60_000);

dbTest('mapped S3 keys preserve long filenames and slash objects alongside ordinary children', async () => {
  if (!hasGo) return;
  const { org, keyId, s3 } = await orgWithKey();
  const b = `s3mapped-${process.pid}`;
  expect((await call(s3, 'PUT', `/${b}`)).status).toBe(200);
  const folder = 'photos/';
  const stem = folder + 'x'.repeat(252);
  const long = stem + '1.jpg';
  // A 255-byte physical cursor falls inside the 4-byte code point.
  const boundary = stem + '€';
  const unicode = stem + '🌈.jpg';
  const child = folder + 'child';
  const object = (method: string, key: string, body?: string) => call(s3, method, `/${b}/${key}`, { body });
  expect((await object('PUT', long, 'jpeg')).status).toBe(400);
  expect((await object('PUT', folder, 'png')).status).toBe(400);

  const configure = (keys: string[] | null, method = 'PUT') => app.fetch(internalRequest(`/v1/volumes/${b}/s3-config`, {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mapped_keys: keys }),
  }, { orgId: org, apiKeyId: keyId, role: 'org', scopes: ['*'] }));
  // An existing ordinary file must never become a different object's backing file.
  const backing = '.pt-s3-' + createHash('sha256').update(long).digest('hex');
  expect((await object('PUT', backing, 'occupied')).status).toBe(200);
  expect((await configure([long])).status).toBe(409);
  expect(await (await object('GET', backing)).text()).toBe('occupied');
  expect((await object('DELETE', backing)).status).toBe(204);
  const config = await configure([long, unicode, folder]);
  expect(config.status, await config.clone().text()).toBe(200);
  expect((await object('PUT', stem + '2.jpg', 'other')).status).toBe(400);
  const entries = [['photos.txt', 'text'], [folder, 'png'], [child, 'child'], [long, 'jpeg'], [boundary, 'regular'], [unicode, 'unicode'], ['z', 'last']] as const;
  expect((await object('PUT', folder, 'png')).status).toBe(200);
  expect(await code(await call(s3, 'DELETE', `/${b}`))).toBe('BucketNotEmpty');
  for (const [key, body] of entries) {
    if (key !== folder) expect((await object('PUT', key, body)).status).toBe(200);
  }

  // Removing mappings would turn the physical names into ordinary S3 keys.
  expect((await configure([folder])).status).toBe(409);
  expect((await configure(null, 'PATCH')).status).toBe(409);

  // The original key is the only way to reach the data through S3.
  expect((await object('GET', backing)).ok).toBe(false);
  await object('DELETE', backing);
  await object('DELETE', backing + '/');
  await object('DELETE', 'photos');
  for (const [key, body] of entries) expect(await (await object('GET', key)).text()).toBe(body);

  const scoped = await app.fetch(internalRequest('/v1/volumes/s3-credentials', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ volume: b, prefix: folder, access: 'read' }),
  }, { orgId: org, apiKeyId: keyId, role: 'org', scopes: ['*'] }));
  expect(scoped.status).toBe(200);
  const cred = await scoped.json() as { access_key_id: string; secret_access_key: string };
  const reader = new AwsClient({ accessKeyId: cred.access_key_id, secretAccessKey: cred.secret_access_key, service: 's3', region: 'auto' });
  expect(await (await call(reader, 'GET', `/${b}/${long}`)).text()).toBe('jpeg');
  expect((await call(reader, 'GET', `/${b}/${backing}`)).status).toBe(403);
  expect((await call(reader, 'GET', `/${b}?list-type=2`)).status).toBe(403);

  expect((await call(reader, 'GET', `/${b}?list-type=2&prefix=photos%2F..%2F`)).status).toBe(400);

  const fork = await app.fetch(internalRequest(`/v1/volumes/${b}/fork`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: b + '-fork' }),
  }, { orgId: org, apiKeyId: keyId, role: 'org', scopes: ['*'] }));
  expect(fork.status, await fork.clone().text()).toBe(201);
  expect(await (await call(s3, 'GET', `/${b}-fork/${folder}`)).text()).toBe('png');
  expect(await (await call(s3, 'GET', `/${b}-fork/${long}`)).text()).toBe('jpeg');
  expect(await (await call(s3, 'GET', `/${b}-fork?list-type=2`)).text()).not.toContain('.pt-s3-');

  // A single item per page forces both cursor formats to resume on the slash
  // object and on the long name, without losing ordinary siblings.
  for (const v2 of [false, true]) {
    const keys: string[] = [];
    let cursor = '';
    for (let i = 0; i <= entries.length; i++) {
      const page = await call(s3, 'GET', `/${b}?max-keys=1${v2 ? '&list-type=2' : ''}${cursor}`);
      const xml = await page.text();
      expect(page.status, xml).toBe(200);
      expect(xml).not.toContain(backing);
      const item = /<Key>([^<]*)</.exec(xml);
      if (item) keys.push(item[1]!);
      if (xml.includes('<IsTruncated>false<')) break;
      expect(i).toBeLessThan(entries.length);
      const next = (v2 ? /<NextContinuationToken>([^<]*)</ : /<NextMarker>([^<]*)</).exec(xml)?.[1];
      expect(next, xml).toBeTruthy();
      cursor = `&${v2 ? 'continuation-token' : 'marker'}=${encodeURIComponent(next!)}`;
    }
    expect(keys).toEqual(entries.map(([key]) => key));
  }
  const grouped = await (await call(s3, 'GET', `/${b}?list-type=2&delimiter=/`)).text();
  expect(grouped.match(/<CommonPrefixes><Prefix>photos\/<\/Prefix>/g)).toHaveLength(1);
  expect(grouped).not.toContain('<Key>photos/');
  const prefixed = await (await call(reader, 'GET', `/${b}?list-type=2&prefix=photos/&delimiter=/`)).text();
  expect([...prefixed.matchAll(/<Key>([^<]*)</g)].map(m => m[1])).toEqual([folder, child, long, boundary, unicode]);

  const bulk = await call(s3, 'POST', `/${b}?delete`, {
    body: `<Delete><Object><Key>${folder}</Key></Object><Object><Key>${long}</Key></Object></Delete>`,
  });
  expect((await bulk.text()).match(/<Deleted>/g)).toHaveLength(2);
  for (const key of [folder, long]) expect(await code(await object('GET', key))).toBe('NoSuchKey');
  expect(await (await object('GET', child)).text()).toBe('child');
}, 60_000);

dbTest('a credential reaches only its own org, dies with its key, and binds the body it signed', async () => {
  if (!hasGo) return;
  const a = await orgWithKey();
  const other = await orgWithKey();
  const b = `s3iso-${process.pid}`;
  expect((await call(a.s3, 'PUT', `/${b}`)).status).toBe(200);
  expect((await call(a.s3, 'PUT', `/${b}/secret.txt`, { body: 'org a only' })).status).toBe(200);

  // Another org's credential: the bucket does not exist for it, and its list is its own.
  expect(await code(await call(other.s3, 'GET', `/${b}/secret.txt`))).toBe('NoSuchBucket');
  expect(await code(await call(other.s3, 'PUT', `/${b}/x`, { body: 'x' }))).toBe('NoSuchBucket');
  expect(await (await call(other.s3, 'GET', '/')).text()).not.toContain(b);

  // A wrong secret, and a body other than the one signed.
  const forged = new AwsClient({ accessKeyId: (await volumeS3Credential(a.keyId))!.access_key_id, secretAccessKey: 'f'.repeat(64), service: 's3', region: 'auto' });
  expect(await code(await call(forged, 'GET', `/${b}/secret.txt`))).toBe('SignatureDoesNotMatch');
  const sha = createHash('sha256').update('what was signed').digest('hex');
  const signed = await a.s3.sign(`${S3}/${b}/secret.txt`, { method: 'PUT', body: 'what was signed', headers: { 'x-amz-content-sha256': sha } });
  const swapped = withLength(new Request(signed.url, { method: 'PUT', headers: signed.headers }), 'something else!');
  expect(await code(await app.fetch(swapped))).toBe('XAmzContentSHA256Mismatch');
  expect(await (await call(a.s3, 'GET', `/${b}/secret.txt`)).text()).toBe('org a only');

  // A presigned URL, under the API path as well as the S3 host.
  const url = (await a.s3.sign(`http://api.platinum.test/v1/s3/${b}/secret.txt?X-Amz-Expires=60`, { method: 'GET', aws: { signQuery: true } })).url;
  expect(await (await app.fetch(new Request(url))).text()).toBe('org a only');

  // An object is never a page on the API origin: a .html key, signed or
  // presigned, with or without response-content-type=text/html and
  // response-content-disposition=inline, is an attachment under a CSP sandbox.
  // Before the guard it was text/html with no CSP, running the tenant's script
  // with the visitor's session.
  const page = '<script>document.title="pt"</script>';
  expect((await call(a.s3, 'PUT', `/${b}/x.html`, { body: page })).status).toBe(200);
  const presigned = async (q: string) => (await a.s3.sign(`http://api.platinum.test/v1/s3/${b}/x.html?X-Amz-Expires=60${q}`, { method: 'GET', aws: { signQuery: true } })).url;
  for (const r of [
    await call(a.s3, 'GET', `/${b}/x.html`),
    await app.fetch(new Request(await presigned(''))),
    await app.fetch(new Request(await presigned('&response-content-type=text%2Fhtml&response-content-disposition=inline'))),
  ]) {
    expect(r.status).toBe(200);
    expect(await r.text()).toBe(page);
    expect(r.headers.get('content-disposition')).toBe('attachment');
    expect(r.headers.get('content-security-policy')).toContain('sandbox');
  }
  const passive = await call(a.s3, 'GET', `/${b}/secret.txt`);
  expect([passive.headers.get('content-disposition'), passive.headers.get('content-security-policy')]).toEqual([null, "default-src 'none'; sandbox"]);
  // Errors too: nothing the S3 front answers is a page.
  expect((await call(a.s3, 'GET', `/${b}/missing.html`)).headers.get('content-security-policy')).toContain('sandbox');

  // Revoked: the credential stops with the key (the revoke route evicts the
  // cached row; this process holds it, so the test does what the route does).
  await pg`UPDATE api_keys SET revoked_at = now() WHERE id = ${a.keyId}`;
  const { __clearAuthCacheForTests } = await import('../authCache');
  __clearAuthCacheForTests();
  expect(await code(await call(a.s3, 'GET', `/${b}/secret.txt`))).toBe('SignatureDoesNotMatch');
  expect(await volumeS3Credential(a.keyId)).toBeNull();
}, 60_000);

/** Run `fn` with an org budget (`MUT`: PT_ORG_MUT_*, `S3_WRITE`: PT_ORG_S3_WRITE_*) at `rate`/s, burst `burst` (writeLimit.ts reads both per call). */
async function withBudget<T>(which: 'MUT' | 'S3_WRITE', rate: number, burst: number, fn: () => Promise<T>): Promise<T> {
  const rk = `PT_ORG_${which}_RATE`, bk = `PT_ORG_${which}_BURST`;
  const was = { rate: process.env[rk], burst: process.env[bk] };
  process.env[rk] = String(rate);
  process.env[bk] = String(burst);
  try { return await fn(); } finally {
    for (const [k, v] of [[rk, was.rate], [bk, was.burst]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}
const withS3WriteBudget = <T>(rate: number, burst: number, fn: () => Promise<T>) => withBudget('S3_WRITE', rate, burst, fn);

dbTest('S3 object writes draw the org\'s S3 write budget, never its mutation budget: small-object traffic cannot starve a sandbox create', async () => {
  if (!hasGo) return;
  const { org, s3 } = await orgWithKey();
  const b = `s3budget-${process.pid}`;
  expect((await call(s3, 'PUT', `/${b}`)).status).toBe(200);
  const { orgWriteDecision } = await import('../writeLimit');
  // A mutation budget of one token: before, the first PUT spent it and every
  // later one was SlowDown; and the org had nothing left for a create.
  const puts = await withBudget('MUT', 1, 1, async () => {
    const codes: number[] = [];
    for (let i = 0; i < 10; i++) codes.push((await call(s3, 'PUT', `/${b}/o/${i}`, { body: `v${i}` })).status);
    codes.push((await call(s3, 'DELETE', `/${b}/o/0`)).status);
    codes.push((await call(s3, 'PUT', `/${b}/o/copy`, { headers: { 'x-amz-copy-source': `/${b}/o/1` } })).status);
    return { codes, create: orgWriteDecision(org, 'POST', '/v1/sandboxes').ok };
  });
  expect(puts.codes).toEqual([...Array(10).fill(200), 204, 200]);
  expect(puts.create).toBe(true);
  // The S3 budget is what an S3 write spends: at one token the second PUT is SlowDown, with Retry-After.
  const [first, second] = await withS3WriteBudget(1, 1, async () => [
    await call(s3, 'PUT', `/${b}/p/1`, { body: 'x' }),
    await call(s3, 'PUT', `/${b}/p/2`, { body: 'x' }),
  ]);
  expect(first.status).toBe(200);
  expect([second.status, await code(second), second.headers.get('retry-after')]).toEqual([503, 'SlowDown', '1']);
}, 60_000);

dbTest('DeleteObjects draws one S3 write per 10 keys: past the burst a block waits for its token, and every key is deleted', async () => {
  if (!hasGo) return;
  const { s3 } = await orgWithKey();
  const b = `s3del-${process.pid}`;
  expect((await call(s3, 'PUT', `/${b}`)).status).toBe(200);
  const keys = Array.from({ length: 30 }, (_, i) => `k/${String(i).padStart(2, '0')}`);
  for (const k of keys) expect((await call(s3, 'PUT', `/${b}/${k}`, { body: k })).status).toBe(200);
  // Before: one token for the request, then 30 internal deletes the org
  // budget never saw (1000 keys a call, so ~20k commits/s at 20 calls/s).
  // Now: the call's token covers keys 0-9; keys 10-19 and 20-29 each wait for
  // one more at 1/s, so at least ~1.5 s, and every key is still deleted.
  const t0 = Date.now();
  const x = await withS3WriteBudget(1, 1, async () => {
    const r = await call(s3, 'POST', `/${b}?delete`, { body: `<Delete>${keys.map((k) => `<Object><Key>${k}</Key></Object>`).join('')}</Delete>` });
    expect(r.status).toBe(200);
    return r.text();
  });
  const took = Date.now() - t0;
  const deleted = [...x.matchAll(/<Deleted><Key>([^<]*)<\/Key><\/Deleted>/g)].map((m) => m[1]!);
  expect(deleted.length, x).toBe(30);
  expect(took).toBeGreaterThanOrEqual(1500);
  expect((await (await call(s3, 'GET', `/${b}?list-type=2&prefix=k/`)).text())).not.toContain('<Key>k/');
}, 60_000);

dbTest('deleting the key "a/" removes the folder a, never the file a', async () => {
  if (!hasGo) return;
  const { s3 } = await orgWithKey();
  const b = `s3slash-${process.pid}`;
  expect((await call(s3, 'PUT', `/${b}`)).status).toBe(200);
  expect((await call(s3, 'PUT', `/${b}/a`, { body: 'keep me' })).status).toBe(200);
  expect((await call(s3, 'HEAD', `/${b}/a/`)).status).toBe(404);
  expect((await call(s3, 'DELETE', `/${b}/a/`)).status).toBe(204);
  const r = await call(s3, 'POST', `/${b}?delete`, { body: '<Delete><Object><Key>a/</Key></Object></Delete>' });
  expect(r.status).toBe(200);
  expect(await (await call(s3, 'GET', `/${b}/a`)).text()).toBe('keep me');
  // A real folder key still goes.
  expect((await call(s3, 'PUT', `/${b}/d/`, { body: '' })).status).toBe(200);
  expect((await call(s3, 'HEAD', `/${b}/d/`)).status).toBe(200);
  expect((await call(s3, 'DELETE', `/${b}/d/`)).status).toBe(204);
  expect((await call(s3, 'HEAD', `/${b}/d/`)).status).toBe(404);
});

dbTest('a 1000-key DeleteObjects writes one audit row, not one per key; a single DeleteObject still writes its own', async () => {
  if (!hasGo) return;
  const { org, s3 } = await orgWithKey();
  const b = `s3delaudit-${process.pid}`;
  expect((await call(s3, 'PUT', `/${b}`)).status).toBe(200);
  const keys = Array.from({ length: 1000 }, (_, i) => `k/${String(i).padStart(4, '0')}`);
  const removes = async () => {
    await flushAudit();
    return await pg`SELECT status, metadata FROM audit_events WHERE org_id = ${org} AND action = 'volume.file.remove' ORDER BY created_at` as any[];
  };
  await withS3WriteBudget(100_000, 100_000, async () => {
    for (let i = 0; i < keys.length; i += 50) {
      const r = await Promise.all(keys.slice(i, i + 50).map((k) => call(s3, 'PUT', `/${b}/${k}`, { body: k })));
      expect(r.map((x) => x.status)).toEqual(r.map(() => 200));
    }
    expect((await call(s3, 'PUT', `/${b}/single`, { body: 'x' })).status).toBe(200);
    const r = await call(s3, 'POST', `/${b}?delete`, { body: `<Delete>${keys.map((k) => `<Object><Key>${k}</Key></Object>`).join('')}</Delete>` });
    expect(r.status).toBe(200);
    expect((await r.text()).match(/<Deleted>/g)?.length).toBe(1000);
  });
  // Before: 1000 rows, one per internal delete.
  const rows = await removes();
  expect(rows.length).toBe(1);
  expect(rows[0].status).toBe('ok');
  expect(rows[0].metadata).toMatchObject({ s3: 'DeleteObjects', keys: 1000, deleted: 1000, failed: 0 });
  expect(rows[0].metadata.paths).toEqual(keys.slice(0, 10).map((k) => `/${k}`));
  // An external request cannot ask for the skip: a plain DeleteObject audits as before.
  expect((await call(s3, 'DELETE', `/${b}/single`, { headers: { 'x-pt-audited-by-sender': '1' } })).status).toBe(204);
  const after = await removes();
  expect(after.length).toBe(2);
  expect(after[1].metadata).toMatchObject({ path: '/single' });
}, 180_000);

dbTest('DeleteObjects: keys whose block still waits for the budget at the deadline answer SlowDown and are not deleted', async () => {
  if (!hasGo) return;
  const { s3 } = await orgWithKey();
  const b = `s3delcap-${process.pid}`;
  expect((await call(s3, 'PUT', `/${b}`)).status).toBe(200);
  const keys = Array.from({ length: 30 }, (_, i) => `k/${String(i).padStart(2, '0')}`);
  for (const k of keys) expect((await call(s3, 'PUT', `/${b}/${k}`, { body: k })).status).toBe(200);
  const { __setDeletePaceDeadlineForTests } = await import('./volumeS3');
  __setDeletePaceDeadlineForTests(600);
  try {
    const x = await withS3WriteBudget(1, 1, async () => {
      const r = await call(s3, 'POST', `/${b}?delete`, { body: `<Delete>${keys.map((k) => `<Object><Key>${k}</Key></Object>`).join('')}</Delete>` });
      expect(r.status).toBe(200);
      return r.text();
    });
    const deleted = [...x.matchAll(/<Deleted><Key>([^<]*)<\/Key><\/Deleted>/g)].map((m) => m[1]!);
    const slow = [...x.matchAll(/<Error><Key>([^<]*)<\/Key><Code>SlowDown<\/Code>/g)].map((m) => m[1]!);
    // The first block rides the call's own token; the next needs one more at 1/s, past a 600 ms deadline.
    expect([deleted.length, slow.length], x).toEqual([10, 20]);
    const left = [...(await (await call(s3, 'GET', `/${b}?list-type=2&prefix=k/`)).text()).matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => m[1]!);
    expect(left).toEqual(slow.sort());
  } finally {
    __setDeletePaceDeadlineForTests(300_000);
  }
}, 60_000);

dbTest('a CopyObject from another volume holds one of the org\'s server-side copy slots: copies, gives it back, and is SlowDown when all are taken', async () => {
  if (!hasGo) return;
  const { org, s3 } = await orgWithKey();
  const a = `s3cpa-${process.pid}`, b = `s3cpb-${process.pid}`;
  for (const v of [a, b]) expect((await call(s3, 'PUT', `/${v}`)).status).toBe(200);
  expect((await call(s3, 'PUT', `/${a}/src.txt`, { body: 'cross volume bytes' })).status).toBe(200);
  const copy = () => call(s3, 'PUT', `/${b}/dst.txt`, { headers: { 'x-amz-copy-source': `/${a}/src.txt` } });
  const ok = await copy();
  expect(ok.status, await ok.clone().text()).toBe(200);
  expect(await (await call(s3, 'GET', `/${b}/dst.txt`)).text()).toBe('cross volume bytes');
  // Before: a cross-volume copy took no slot, so any number ran server-side at once.
  const { takePartSlot } = await import('./volumeS3');
  const held: Array<() => void> = [];
  try {
    for (let i = 0; i < 16; i++) held.push(takePartSlot(org, 'copy'));
    const refused = await copy();
    expect([refused.status, await code(refused)]).toEqual([503, 'SlowDown']);
  } finally { for (const r of held) r(); }
  // The successful copy gave its slot back: with the 16 released, one more runs.
  expect((await copy()).status).toBe(200);
}, 60_000);

dbTest('UploadPartCopy draws an S3 write (a server-side copy); a body part stays exempt', async () => {
  if (!hasGo) return;
  const { s3 } = await orgWithKey();
  const b = `s3upc-${process.pid}`;
  expect((await call(s3, 'PUT', `/${b}`)).status).toBe(200);
  expect((await call(s3, 'PUT', `/${b}/src.bin`, { body: 'source bytes' })).status).toBe(200);
  // The budget's one token goes to a PUT; the copy right after finds none.
  // (The upload id names no upload: a charged call is refused before it is looked up.)
  const [put, copy, part] = await withS3WriteBudget(1, 1, async () => [
    await call(s3, 'PUT', `/${b}/other.bin`, { body: 'x' }),
    await call(s3, 'PUT', `/${b}/dst.bin?partNumber=1&uploadId=nosuch`, { headers: { 'x-amz-copy-source': `/${b}/src.bin` } }),
    await call(s3, 'PUT', `/${b}/dst.bin?partNumber=1&uploadId=nosuch`, { body: 'part bytes' }),
  ]);
  expect(put.status).toBe(200);
  expect([copy.status, await code(copy)]).toEqual([503, 'SlowDown']);
  expect([part.status, await code(part)]).toEqual([404, 'NoSuchUpload']);
}, 60_000);

dbTest('DeleteBucket reads a bounded number of folders: one it cannot prove empty is BucketNotEmpty', async () => {
  if (!hasGo) return;
  const { s3 } = await orgWithKey();
  const b = `s3wide-${process.pid}`;
  expect((await call(s3, 'PUT', `/${b}`)).status).toBe(200);
  // 1,001 empty folders: one listing of the root, then one listing each.
  await withS3WriteBudget(0, 0, async () => {
    for (let i = 0; i < 1001; i++) expect((await call(s3, 'PUT', `/${b}/d${String(i).padStart(4, '0')}/`, { body: '' })).status).toBe(200);
  });
  // Before: the emptiness walk listed every folder (no bound however many) and deleted the volume.
  const r = await call(s3, 'DELETE', `/${b}`);
  expect([r.status, await code(r)]).toEqual([409, 'BucketNotEmpty']);
  // A listing of it pages at the same bound, every page empty, and ends.
  let token: string | undefined;
  let pages = 0;
  for (;;) {
    pages++;
    const x = await (await call(s3, 'GET', `/${b}?list-type=2${token ? `&continuation-token=${encodeURIComponent(token)}` : ''}`)).text();
    expect(x).not.toContain('<Contents>');
    token = /<NextContinuationToken>([^<]*)</.exec(x)?.[1];
    if (!token) { expect(x).toContain('<IsTruncated>false</IsTruncated>'); break; }
    expect(x).toContain('<IsTruncated>true</IsTruncated>');
    expect(pages).toBeLessThan(5);
  }
  expect(pages).toBe(2);
}, 120_000);

dbTest('a character reference no code point has is MalformedXML, not a 500', async () => {
  if (!hasGo) return;
  const { s3 } = await orgWithKey();
  const b = `s3xml-${process.pid}`;
  expect((await call(s3, 'PUT', `/${b}`)).status).toBe(200);
  // Before: String.fromCodePoint threw a RangeError (500 InternalError) past U+10FFFF,
  // and a lone surrogate became a key no path spells back.
  for (const ref of ['&#x110000;', '&#1114112;', '&#99999999999999999999;', '&#xD800;', '&#57343;']) {
    const r = await call(s3, 'POST', `/${b}?delete`, { body: `<Delete><Object><Key>k${ref}</Key></Object></Delete>` });
    expect([r.status, await code(r)], ref).toEqual([400, 'MalformedXML']);
  }
  const ok = await call(s3, 'POST', `/${b}?delete`, { body: '<Delete><Object><Key>k&#x10FFFF;&#233;&amp;</Key></Object></Delete>' });
  expect(await ok.text()).toContain('<Deleted><Key>k\u{10FFFF}é&amp;</Key></Deleted>');
}, 60_000);

dbTest('a key never writes a control character into the log', async () => {
  if (!hasGo) return;
  const { s3 } = await orgWithKey();
  const b = `s3log-${process.pid}`;
  expect((await call(s3, 'PUT', `/${b}`)).status).toBe(200);
  const lines: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
  try {
    // Staging is a placeholder store here: opening the upload fails, and the failure is logged with the key.
    const r = await call(s3, 'POST', `/${b}/x%0A%5Bvolume-s3%5D%20forged%0D%1B%5B2J?uploads`);
    expect(r.status).toBe(500);
  } finally { console.warn = warn; }
  const logged = lines.filter((l) => l.includes('[volume-s3]'));
  expect(logged.length).toBeGreaterThan(0);
  // Before: the decoded key went in raw, so one request wrote a second, forged log line.
  for (const l of logged) expect(l).not.toMatch(/[\x00-\x1f\x7f]/);
  expect(logged.join('\n')).toContain('x\\n[volume-s3] forged\\r\\x1b[2J');
}, 60_000);

// As server.ts's ingress takes a request: the body cap (here 1 MiB, in place
// of MAX_REQUEST_BODY_BYTES), then the request on to the S3 front.
async function ingress(req: Request, cap: number): Promise<Response> {
  const { cappedChunkedBody, declaredBodyRefusal } = await import('../requestBodyCap');
  const path = new URL(req.url).pathname;
  const over = declaredBodyRefusal(req, path, cap);
  if (over) return over;
  const capped = cappedChunkedBody(req, path, cap);
  return app.fetch(capped ? new Request(req, { body: capped, duplex: 'half' } as RequestInit) : req);
}

dbTest('a single PutObject past the request cap streams through (aws-chunked, no Content-Length), and reads back whole', async () => {
  if (!hasGo) return;
  const { s3 } = await orgWithKey();
  const b = `s3big-${process.pid}`;
  expect((await call(s3, 'PUT', `/${b}`)).status).toBe(200);
  const CAP = 1 << 20;
  const size = 3 * CAP + 12345;
  const data = randomBytes(size);
  // STREAMING-UNSIGNED-PAYLOAD-TRAILER in 64 KiB chunks with a checksum trailer, as SDKs stream a body
  const enc = new TextEncoder();
  const framed: Uint8Array[] = [];
  for (let o = 0; o < size; o += 65536) {
    const c = data.subarray(o, o + 65536);
    framed.push(enc.encode(`${c.byteLength.toString(16)}\r\n`), c, enc.encode('\r\n'));
  }
  framed.push(enc.encode(`0\r\nx-amz-checksum-crc32:${checksumOf('crc32', data)}\r\n\r\n`));
  const signed = await s3.sign(`${S3}/${b}/big.bin`, {
    method: 'PUT',
    headers: { 'x-amz-content-sha256': 'STREAMING-UNSIGNED-PAYLOAD-TRAILER', 'content-encoding': 'aws-chunked', 'x-amz-decoded-content-length': String(size), 'x-amz-trailer': 'x-amz-checksum-crc32' },
  });
  const body = new ReadableStream<Uint8Array>({ start(c) { for (const f of framed) c.enqueue(f); c.close(); } });
  // Before: 503 "the shared volume service could not be reached" (the cap failed the stream the write was fed from).
  const put = await ingress(new Request(signed.url, { method: 'PUT', headers: signed.headers, body, duplex: 'half' } as RequestInit), CAP);
  expect(put.status, await put.clone().text()).toBe(200);
  const got = await call(s3, 'GET', `/${b}/big.bin`);
  expect(Buffer.from(await got.arrayBuffer()).equals(data)).toBe(true);
  // An UploadPart is still held to the cap.
  const part = await ingress(withLength(await s3.sign(`${S3}/${b}/big.bin?partNumber=1&uploadId=u`, { method: 'PUT', body: data }), data), CAP);
  expect(part.status).toBe(413);
}, 60_000);

dbTest('the CRT client\'s signed content-length: 0, dropped by a proxy on a DELETE or GET, still verifies', async () => {
  if (!hasGo) return;
  const { s3 } = await orgWithKey();
  const b = `s3crt-${process.pid}`;
  expect((await call(s3, 'PUT', `/${b}`)).status).toBe(200);
  expect((await call(s3, 'PUT', `/${b}/a.txt`, { body: 'hello' })).status).toBe(200);
  // signed with content-length: 0, delivered without it (as a Go reverse proxy forwards an empty GET or DELETE)
  const bare = async (method: string) => {
    const r = await s3.sign(`${S3}/${b}/a.txt`, { method, headers: { 'content-length': '0', 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD' }, aws: { allHeaders: true } });
    expect(r.headers.get('authorization')).toContain('content-length;');
    const h = new Headers(r.headers);
    h.delete('content-length');
    return app.fetch(new Request(r.url, { method, headers: h }));
  };
  const get = await bare('GET');
  expect([get.status, await get.text()]).toEqual([200, 'hello']);
  // Before: 403 AccessDenied "the request is not signed with AWS Signature Version 4".
  expect((await bare('DELETE')).status).toBe(204);
  expect(await code(await call(s3, 'GET', `/${b}/a.txt`))).toBe('NoSuchKey');
}, 60_000);

dbTest('a public-read volume answers an unsigned GET or HEAD of an object by volume id; nothing else is answered unsigned', async () => {
  if (!hasGo) return;
  const { org, keyId, s3 } = await orgWithKey();
  const b = `s3pub-${process.pid}`;
  expect((await call(s3, 'PUT', `/${b}`)).status).toBe(200);
  expect((await call(s3, 'PUT', `/${b}/img/a.png`, { body: 'hello world', headers: { 'content-type': 'image/png' } })).status).toBe(200);
  const [{ id }] = await pg`SELECT id FROM volumes WHERE org_id = ${org} AND name = ${b}`;
  const anon = (method: string, path: string, headers: Record<string, string> = {}) => app.fetch(new Request(`${S3}${path}`, { method, headers }));
  const s3Config = (body: unknown) => app.fetch(internalRequest(`/v1/volumes/${b}/s3-config`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, { orgId: org, apiKeyId: keyId, role: 'org', scopes: ['*'] }));
  const refused = async (r: Response) => [r.status, r.headers.get('cache-control'), await code(r)];

  // Private: refused, the same answer as a volume that does not exist, or one named by its name.
  const denied = [403, 'no-store', 'AccessDenied'];
  expect(await refused(await anon('GET', `/${id}/img/a.png`))).toEqual(denied);
  expect(await refused(await anon('GET', '/vol_00000000000000000000000000/img/a.png'))).toEqual(denied);
  expect(await refused(await anon('GET', `/${b}/img/a.png`))).toEqual(denied);

  const on = await s3Config({ public_read: true });
  expect([on.status, await on.json()]).toEqual([200, { public_read: true }]);
  const get = await anon('GET', `/${id}/img/a.png?v=123`);
  expect([get.status, await get.text(), get.headers.get('content-type'), get.headers.get('cache-control')]).toEqual([200, 'hello world', 'image/png', 'public, max-age=300']);
  const etag = get.headers.get('etag')!;
  expect(get.headers.get('last-modified')).toBeTruthy();
  const part = await anon('GET', `/${id}/img/a.png`, { range: 'bytes=6-' });
  expect([part.status, await part.text(), part.headers.get('content-range')]).toEqual([206, 'world', 'bytes 6-10/11']);
  const head = await anon('HEAD', `/${id}/img/a.png`);
  expect([head.status, head.headers.get('content-length'), head.headers.get('etag')]).toEqual([200, '11', etag]);
  expect((await anon('GET', `/${id}/img/a.png`, { 'if-none-match': etag })).status).toBe(304);
  // A response-* override does not change what a public object is served as.
  expect((await anon('GET', `/${id}/img/a.png?response-content-type=text/html`)).headers.get('content-type')).toBe('image/png');
  expect(await refused(await anon('GET', `/${id}/img/missing.png`))).toEqual([404, 'no-store', 'NoSuchKey']);
  // Never a listing, a write, a delete, a bucket call, or the volume by its name.
  for (const [m, path] of [['GET', `/${id}`], ['GET', `/${id}?list-type=2`], ['HEAD', `/${id}`], ['GET', '/'], ['PUT', `/${id}/img/b.png`], ['DELETE', `/${id}/img/a.png`], ['POST', `/${id}/img/c.png?uploads`], ['GET', `/${b}/img/a.png`]] as const) {
    expect([m, path, (await anon(m, path)).status]).toEqual([m, path, 403]);
  }
  expect((await call(s3, 'GET', `/${b}/img/a.png`)).status).toBe(200);

  const origin = 'https://app.example';
  const cors = [{ allowed_origins: [origin], allowed_methods: ['GET', 'HEAD'], expose_headers: ['ETag'] }];
  expect((await s3Config({ cors })).status).toBe(200);
  for (const method of ['GET', 'HEAD']) {
    const allowed = await anon(method, `/${id}/img/a.png`, { origin });
    expect([allowed.status, await allowed.text()]).toEqual([200, method === 'HEAD' ? '' : 'hello world']);
    expect(allowed.headers.get('access-control-allow-origin')).toBe(origin);
    expect(allowed.headers.get('access-control-expose-headers')).toBe('ETag');
    expect(allowed.headers.get('vary')).toContain('Origin');
    expect(allowed.headers.get('x-amz-request-id')).toBeTruthy();
  }
  // A public response cached for a plain image tag must not hide CORS headers on a later fetch.
  for (const headers of [undefined, { origin: 'https://other.example' }]) {
    const plain = await anon('GET', `/${id}/img/a.png`, headers);
    expect(plain.status).toBe(200);
    expect(plain.headers.get('vary')).toContain('Origin');
    expect(plain.headers.has('access-control-allow-origin')).toBeFalse();
  }

  // A replacement can change the cache policy. Revalidating the new object
  // must not reset it to the public bucket's default freshness lifetime.
  const expires = 'Thu, 01 Jan 1970 00:00:00 GMT';
  expect((await call(s3, 'PUT', `/${b}/img/a.png`, { body: 'replacement', headers: { 'cache-control': 'no-store', expires } })).status).toBe(200);
  const path = `/${id}/img/a.png`;
  const fresh = await anon('GET', path, { 'if-none-match': etag });
  expect([fresh.status, await fresh.text(), fresh.headers.get('cache-control')]).toEqual([200, 'replacement', 'no-store']);
  const newTag = fresh.headers.get('etag')!;
  const nextHead = await anon('HEAD', path);
  const nextPart = await anon('GET', path, { range: 'bytes=0-2' });
  expect([nextHead.status, nextHead.headers.get('cache-control'), nextPart.status, await nextPart.text(), nextPart.headers.get('cache-control')])
    .toEqual([200, 'no-store', 206, 'rep', 'no-store']);
  for (const r of [
    await anon('GET', path + '?response-cache-control=public', { 'if-none-match': newTag }),
    await anon('HEAD', path, { 'if-modified-since': fresh.headers.get('last-modified')! }),
  ]) {
    expect([r.status, r.headers.get('etag'), r.headers.get('cache-control'), r.headers.get('expires')]).toEqual([304, newTag, 'no-store', expires]);
  }

  const signed = await call(s3, 'GET', `/${b}/img/a.png?response-cache-control=max-age%3D0`, { headers: { 'if-none-match': newTag } });
  expect([signed.status, signed.headers.get('cache-control')]).toEqual([304, 'max-age=0']);
  // A proxied read must preserve the signed bytes even with a cache override.
  const edge = await call(s3, 'GET', `/${b}/img/a.png?response-cache-control=max-age%3D0`, { headers: { 'cf-ray': 'fixture' } });
  expect([edge.status, await edge.text(), edge.headers.get('cache-control'), edge.headers.get('cloudflare-cdn-cache-control')])
    .toEqual([200, 'replacement', 'max-age=0, no-transform', 'no-store']);
  const cached = await anon('GET', path, { 'cf-ray': 'fixture', 'if-none-match': newTag });
  expect([cached.status, cached.headers.get('cache-control')]).toEqual([304, 'no-store, no-transform']);

  expect((await s3Config({ public_read: false })).status).toBe(200);
  const closed = await anon('GET', `/${id}/img/a.png`, { origin });
  expect(closed.headers.has('access-control-allow-origin')).toBeFalse();
  expect(await refused(closed)).toEqual(denied);
}, 60_000);
