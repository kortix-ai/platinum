// The volume S3 API as an object store an existing S3 app moves onto: what it
// writes comes back as written (Content-Type, user metadata, the checksum it
// was verified against), publish-once holds, a browser may upload straight to
// a bucket under its CORS rules and upload limits, lifecycle rules expire, and
// a scoped credential reaches its bucket and prefix and nothing else. The S3
// front and the real files-API routes, a real `sharedfs metad`, a real
// Postgres; the control plane's own bucket (multipart staging) is an
// in-memory S3 server.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { startMemS3Server } from '../test/memS3Server';

const staging = startMemS3Server();
const restoreStaging = staging.use();

const { Hono } = await import('hono');
const { AwsClient } = await import('aws4fetch');
const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { loadConfig } = await import('../config');
const { hasGo, startTestMetad } = await import('../test/sharedfsMetad');
const { volumesRoute } = await import('./volumes');
const { volumeS3Front, volumeS3Credential, sweepS3Lifecycle, gcS3Objects, __setLifecycleRunMaxMsForTests, __clearCorsLookupsForTests, __corsKeyQueriesForTests, LIFECYCLE_RUN_MAX_MS } = await import('./volumeS3');
const { orgWriteDecision } = await import('../writeLimit');
const { internalAuth, internalRequest } = await import('../internalRequest');
const { checksumOf, compositeChecksum } = await import('../s3Checksum');

const pg = intPg();
const orgs: string[] = [];
let hostId = '';
let metad: Awaited<ReturnType<typeof startTestMetad>> | null = null;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', volumeS3Front((req) => app.fetch(req)));
app.use('/v1/*', async (c, next) => {
  const a = internalAuth(c.req.raw);
  if (!a) return c.json({ error: 'unauthorized' }, 401);
  c.set('auth', a);
  await next();
});
app.route('/v1/volumes', volumesRoute);

type Org = {
  org: string; keyId: string; s3: InstanceType<typeof AwsClient>;
  rest: (method: string, path: string, json?: unknown) => Promise<Response>;
  /** A file written through the files API (as a mount's writer would), with an mtime of its own. */
  writeFile: (bucket: string, path: string, body: string, mtimeMs?: number) => Promise<Response>;
};

async function orgWithKey(scopes: string[] = ['*']): Promise<Org> {
  const org = await makeOrg(pg);
  orgs.push(org);
  const keyId = `key_s3os${randomBytes(8).toString('hex')}`;
  const prefix = `pt_live_${randomBytes(6).toString('hex')}`;
  const token = `${prefix}_${randomBytes(16).toString('hex')}`;
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name)
           VALUES (${keyId}, ${org}, ${prefix}, ${createHash('sha256').update(token).digest('hex')}, ${pg.json(scopes)}, 's3 object store test')`;
  const cred = (await volumeS3Credential(keyId))!;
  const auth = { orgId: org, apiKeyId: keyId, role: 'org', scopes };
  const rest = async (method: string, path: string, json?: unknown) => app.fetch(internalRequest(path, {
    method, ...(json !== undefined ? { body: JSON.stringify(json), headers: { 'content-type': 'application/json' } } : {}),
  }, auth as any));
  const writeFile = async (bucket: string, path: string, body: string, mtimeMs?: number) => app.fetch(internalRequest(
    `/v1/volumes/${bucket}/files/content?path=${encodeURIComponent(path)}${mtimeMs !== undefined ? `&mtime_ms=${mtimeMs}` : ''}`,
    { method: 'PUT', body, headers: { 'content-length': String(Buffer.byteLength(body)) } }, auth as any));
  return { org, keyId, rest, writeFile, s3: client(cred.access_key_id, cred.secret_access_key) };
}
const client = (accessKeyId: string, secretAccessKey: string) => new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region: 'auto' });

const S3 = 'http://s3.platinum.test';
async function call(c: InstanceType<typeof AwsClient>, method: string, path: string, init: { body?: string | Uint8Array; headers?: Record<string, string> } = {}) {
  return app.fetch(withLength(await c.sign(`${S3}${path}`, { method, body: init.body, headers: init.headers }), init.body));
}
function withLength(req: Request, body: string | Uint8Array | undefined): Request {
  if (body === undefined) return req;
  const h = new Headers(req.headers);
  h.set('content-length', String(typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength));
  return new Request(req.url, { method: req.method, headers: h, body });
}
const code = async (r: Response) => /<Code>([^<]*)<\/Code>/.exec(await r.text())?.[1];
const bucketOf = async (o: Org, name: string) => { expect((await call(o.s3, 'PUT', `/${name}`)).status).toBe(200); return name; };

beforeAll(async () => {
  if (!DB_READY || !hasGo) return;
  await loadConfig();
  hostId = await makeHost(pg);
  await pg`UPDATE hosts SET metadata = jsonb_build_object('sharedfsV', 1), last_heartbeat = now() + interval '1 hour' WHERE id = ${hostId}`;
  metad = await startTestMetad();
}, 120_000);
afterAll(async () => {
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
  staging.stop();
  restoreStaging();
}, 60_000);

dbTest('Content-Type, headers and user metadata are stored and answered on GET and HEAD; a key without an extension keeps its type', async () => {
  if (!hasGo) return;
  const o = await orgWithKey();
  const b = await bucketOf(o, `s3meta-${process.pid}`);
  const put = await call(o.s3, 'PUT', `/${b}/att/9f8e7d`, {
    body: '{"a":1}', headers: { 'content-type': 'application/json', 'x-amz-meta-owner': 'u-42', 'x-amz-meta-sha': 'abc', 'cache-control': 'max-age=60', 'content-disposition': 'inline; filename="a.json"' },
  });
  expect(put.status, await put.clone().text()).toBe(200);
  for (const m of ['GET', 'HEAD']) {
    const r = await call(o.s3, m, `/${b}/att/9f8e7d`);
    expect([r.status, r.headers.get('content-type'), r.headers.get('x-amz-meta-owner'), r.headers.get('x-amz-meta-sha'), r.headers.get('cache-control')])
      .toEqual([200, 'application/json', 'u-42', 'abc', 'max-age=60']);
  }
  // Before: every extension-less key answered application/octet-stream whatever it was written as.
  const img = await call(o.s3, 'PUT', `/${b}/blob1`, { body: 'png', headers: { 'content-type': 'image/png' } });
  expect(img.status).toBe(200);
  expect((await call(o.s3, 'HEAD', `/${b}/blob1`)).headers.get('content-type')).toBe('image/png');
  // A script type stays an attachment (the S3 front's guard holds over a stored type).
  await call(o.s3, 'PUT', `/${b}/page`, { body: '<p>', headers: { 'content-type': 'text/html' } });
  const page = await call(o.s3, 'GET', `/${b}/page`);
  expect([page.headers.get('content-type'), page.headers.get('content-disposition')]).toEqual(['text/html', 'attachment']);
  // Rewritten without metadata: the old record no longer applies.
  await call(o.s3, 'PUT', `/${b}/att/9f8e7d`, { body: 'x' });
  const again = await call(o.s3, 'HEAD', `/${b}/att/9f8e7d`);
  expect([again.headers.get('content-type'), again.headers.get('x-amz-meta-owner')]).toEqual(['application/octet-stream', null]);
  // Too much user metadata is S3's MetadataTooLarge.
  const big = await call(o.s3, 'PUT', `/${b}/m`, { body: 'x', headers: { 'x-amz-meta-big': 'v'.repeat(2100) } });
  expect([big.status, await code(big)]).toEqual([400, 'MetadataTooLarge']);
  // CopyObject keeps the source's record (COPY), or takes the request's (REPLACE).
  await call(o.s3, 'PUT', `/${b}/src`, { body: 'data', headers: { 'content-type': 'text/csv', 'x-amz-meta-k': 'v' } });
  expect((await call(o.s3, 'PUT', `/${b}/dst1`, { headers: { 'x-amz-copy-source': `/${b}/src` } })).status).toBe(200);
  const d1 = await call(o.s3, 'HEAD', `/${b}/dst1`);
  expect([d1.headers.get('content-type'), d1.headers.get('x-amz-meta-k')]).toEqual(['text/csv', 'v']);
  expect((await call(o.s3, 'PUT', `/${b}/dst2`, { headers: { 'x-amz-copy-source': `/${b}/src`, 'x-amz-metadata-directive': 'REPLACE', 'content-type': 'text/plain' } })).status).toBe(200);
  const d2 = await call(o.s3, 'HEAD', `/${b}/dst2`);
  expect([d2.headers.get('content-type'), d2.headers.get('x-amz-meta-k')]).toEqual(['text/plain', null]);
}, 60_000);

dbTest('If-None-Match: * publishes once (412 on the repeat), and HEAD with x-amz-checksum-mode returns the verified checksum', async () => {
  if (!hasGo) return;
  const o = await orgWithKey();
  const b = await bucketOf(o, `s3ck-${process.pid}`);
  const body = randomBytes(5000);
  const sha = checksumOf('sha256', body);
  const first = await call(o.s3, 'PUT', `/${b}/cas/obj`, { body, headers: { 'if-none-match': '*', 'x-amz-checksum-sha256': sha } });
  expect([first.status, first.headers.get('x-amz-checksum-sha256')]).toEqual([200, sha]);
  const second = await call(o.s3, 'PUT', `/${b}/cas/obj`, { body, headers: { 'if-none-match': '*' } });
  expect([second.status, await code(second)]).toEqual([412, 'PreconditionFailed']);
  const plain = await call(o.s3, 'HEAD', `/${b}/cas/obj`);
  expect(plain.headers.get('x-amz-checksum-sha256')).toBeNull();
  const head = await call(o.s3, 'HEAD', `/${b}/cas/obj`, { headers: { 'x-amz-checksum-mode': 'ENABLED' } });
  expect([head.headers.get('x-amz-checksum-sha256'), head.headers.get('x-amz-checksum-type')]).toEqual([sha, 'FULL_OBJECT']);
  // A wrong checksum is refused, and nothing is written.
  const wrong = await call(o.s3, 'PUT', `/${b}/cas/bad`, { body, headers: { 'x-amz-checksum-sha256': checksumOf('sha256', Buffer.from('other')) } });
  expect([wrong.status, await code(wrong)]).toEqual([400, 'BadDigest']);
  expect((await call(o.s3, 'HEAD', `/${b}/cas/bad`)).status).toBe(404);
  // Presigned URLs as S3 SDKs make them (v3 from 3.729): x-amz-checksum-mode and the
  // checksum headers hoisted into the query. Before: 501 NotImplemented for the unknown parameter.
  const pget = await app.fetch(await o.s3.sign(`${S3}/${b}/cas/obj?x-id=GetObject&x-amz-checksum-mode=ENABLED`, { method: 'GET', aws: { signQuery: true } }));
  expect([pget.status, pget.headers.get('x-amz-checksum-sha256')]).toEqual([200, sha]);
  const pputUrl = (crc: string) => o.s3.sign(`${S3}/${b}/cas/presigned?x-id=PutObject&x-amz-sdk-checksum-algorithm=CRC32&x-amz-checksum-crc32=${encodeURIComponent(crc)}`, { method: 'PUT', aws: { signQuery: true } });
  const emptyCrc = await app.fetch(new Request((await pputUrl('AAAAAA==')).url, { method: 'PUT', body: 'real bytes', headers: { 'content-length': '10' } }));
  // The SDK's preset empty-body CRC32 under a body: S3 takes it (volumeS3.compat.int.test.ts); any other value is held to the bytes.
  expect(emptyCrc.status, await emptyCrc.clone().text()).toBe(200);
  const wrongCrc = await app.fetch(new Request((await pputUrl(checksumOf('crc32', Buffer.from('other')))).url, { method: 'PUT', body: 'real bytes', headers: { 'content-length': '10' } }));
  expect([wrongCrc.status, await code(wrongCrc)]).toEqual([400, 'BadDigest']);
  const rightCrc = await app.fetch(new Request((await pputUrl(checksumOf('crc32', Buffer.from('real bytes')))).url, { method: 'PUT', body: 'real bytes', headers: { 'content-length': '10' } }));
  expect(rightCrc.status, await rightCrc.clone().text()).toBe(200);
  // A ranged GET carries no whole-object checksum.
  const ranged = await call(o.s3, 'GET', `/${b}/cas/obj`, { headers: { 'x-amz-checksum-mode': 'ENABLED', range: 'bytes=100-' } });
  expect([ranged.status, ranged.headers.get('x-amz-checksum-sha256'), (await ranged.arrayBuffer()).byteLength]).toEqual([206, null, 4900]);
}, 60_000);

dbTest('multipart: per-part checksums, ListParts, AbortMultipartUpload, and a composite checksum on Complete that HEAD returns', async () => {
  if (!hasGo) return;
  const o = await orgWithKey();
  const b = await bucketOf(o, `s3mp-${process.pid}`);
  const init = await call(o.s3, 'POST', `/${b}/big/model?uploads`, { headers: { 'x-amz-checksum-algorithm': 'SHA256', 'content-type': 'application/x-model', 'x-amz-meta-run': '7' } });
  expect(init.status, await init.clone().text()).toBe(200);
  const id = /<UploadId>([^<]+)</.exec(await init.text())![1]!;
  const parts = [randomBytes(5 * 1024 * 1024), randomBytes(1234)];
  const sums = parts.map((p) => checksumOf('sha256', p));
  const etags: string[] = [];
  for (const [i, p] of parts.entries()) {
    const r = await call(o.s3, 'PUT', `/${b}/big/model?partNumber=${i + 1}&uploadId=${id}`, { body: p, headers: { 'x-amz-checksum-sha256': sums[i]! } });
    expect([r.status, r.headers.get('x-amz-checksum-sha256')]).toEqual([200, sums[i]]);
    etags.push(r.headers.get('etag')!);
  }
  const lp = await (await call(o.s3, 'GET', `/${b}/big/model?uploadId=${id}`)).text();
  expect([...lp.matchAll(/<ChecksumSHA256>([^<]+)</g)].map((m) => m[1])).toEqual(sums);
  const xml = `<CompleteMultipartUpload>${etags.map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${e}</ETag><ChecksumSHA256>${sums[i]}</ChecksumSHA256></Part>`).join('')}</CompleteMultipartUpload>`;
  const done = await call(o.s3, 'POST', `/${b}/big/model?uploadId=${id}`, { body: xml });
  const doneXml = await done.text();
  const composite = compositeChecksum('sha256', sums);
  expect([done.status, /<ChecksumSHA256>([^<]+)</.exec(doneXml)?.[1]]).toEqual([200, composite]);
  const head = await call(o.s3, 'HEAD', `/${b}/big/model`, { headers: { 'x-amz-checksum-mode': 'ENABLED' } });
  expect([head.headers.get('x-amz-checksum-sha256'), head.headers.get('x-amz-checksum-type'), head.headers.get('content-type'), head.headers.get('x-amz-meta-run'), head.headers.get('content-length')])
    .toEqual([composite, 'COMPOSITE', 'application/x-model', '7', String(parts[0]!.byteLength + parts[1]!.byteLength)]);
  // Abort drops an upload: its parts are gone, and the id names nothing.
  const init2 = await call(o.s3, 'POST', `/${b}/big/other?uploads`);
  const id2 = /<UploadId>([^<]+)</.exec(await init2.text())![1]!;
  expect((await call(o.s3, 'PUT', `/${b}/big/other?partNumber=1&uploadId=${id2}`, { body: 'x' })).status).toBe(200);
  expect((await call(o.s3, 'DELETE', `/${b}/big/other?uploadId=${id2}`)).status).toBe(204);
  expect(await code(await call(o.s3, 'GET', `/${b}/big/other?uploadId=${id2}`))).toBe('NoSuchUpload');
  expect([...staging.objects.keys()].some((k) => k.includes(id2))).toBe(false);
}, 120_000);

dbTest('CORS: a preflight from an allowed origin is answered before auth by the bucket of the presigned credential; others are refused; real answers carry the headers', async () => {
  if (!hasGo) return;
  const o = await orgWithKey();
  const b = await bucketOf(o, `s3cors-${process.pid}`);
  // No rules yet: refused (before: every OPTIONS was a 403 AccessDenied for want of a signature).
  const url = new URL((await o.s3.sign(`${S3}/${b}/up/file1`, { method: 'PUT', aws: { signQuery: true } })).url);
  const pre = (origin: string, method = 'PUT', headers = 'content-type') => app.fetch(new Request(url.toString(), { method: 'OPTIONS', headers: { origin, 'access-control-request-method': method, 'access-control-request-headers': headers } }));
  expect((await pre('https://app.example')).status).toBe(403);
  const cors = `<CORSConfiguration><CORSRule><AllowedOrigin>https://app.example</AllowedOrigin><AllowedOrigin>https://*.preview.example</AllowedOrigin><AllowedMethod>PUT</AllowedMethod><AllowedMethod>GET</AllowedMethod><AllowedHeader>*</AllowedHeader><ExposeHeader>ETag</ExposeHeader><MaxAgeSeconds>600</MaxAgeSeconds></CORSRule></CORSConfiguration>`;
  const set = await call(o.s3, 'PUT', `/${b}?cors`, { body: cors });
  expect(set.status, await set.clone().text()).toBe(200);
  expect(await (await call(o.s3, 'GET', `/${b}?cors`)).text()).toContain('<AllowedOrigin>https://*.preview.example</AllowedOrigin>');
  const ok = await pre('https://pr-1.preview.example');
  expect([ok.status, ok.headers.get('access-control-allow-origin'), ok.headers.get('access-control-allow-methods'), ok.headers.get('access-control-max-age')])
    .toEqual([200, 'https://pr-1.preview.example', 'PUT, GET', '600']);
  const evil = await pre('https://evil.example');
  expect(evil.status).toBe(403);
  // A bucket that does not exist answers exactly as one without a matching rule.
  const nb = new URL(url); nb.pathname = nb.pathname.replace(b, `${b}-none`);
  const none = await app.fetch(new Request(nb.toString(), { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'PUT', 'access-control-request-headers': 'content-type' } }));
  const strip = (x: string) => x.replace(/<Resource>[^<]*<\/Resource>|<RequestId>[^<]*<\/RequestId>/g, '');
  expect([none.status, strip(await none.text())]).toEqual([evil.status, strip(await evil.text())]);
  expect((await pre('https://app.example', 'DELETE')).status).toBe(403);
  // The presigned PUT itself, from the page: written, and its answer readable by that origin.
  const put = await app.fetch(new Request(url.toString(), { method: 'PUT', body: 'hi', headers: { origin: 'https://app.example', 'content-type': 'text/plain', 'content-length': '2' } }));
  expect([put.status, put.headers.get('access-control-allow-origin'), put.headers.get('access-control-expose-headers')]).toEqual([200, 'https://app.example', 'ETag']);
  expect((await call(o.s3, 'HEAD', `/${b}/up/file1`)).headers.get('content-type')).toBe('text/plain');
  // A made-up scoped grant naming this org and bucket names nothing: its key is not a live key of the org.
  const { mintVolumeS3Credential } = await import('../vol/s3Credentials');
  const vid = (await pg`SELECT id FROM volumes WHERE org_id = ${o.org} AND name = ${b} AND deleted_at IS NULL`)[0]!.id;
  const forged = mintVolumeS3Credential({ orgId: o.org, volumeId: vid, bucket: b, prefix: '', access: 'read', expiresAt: 4e9, apiKeyId: 'key_nope', apiKeyPrefix: 'pt_live_nope', userId: null, issuedAt: 1 }).accessKeyId;
  const fu = new URL(url); fu.searchParams.set('X-Amz-Credential', `${forged}/20260101/auto/s3/aws4_request`);
  expect((await app.fetch(new Request(fu.toString(), { method: 'OPTIONS', headers: { origin: 'https://app.example', 'access-control-request-method': 'PUT' } }))).status).toBe(403);
  // A refused credential's answer carries the rule's headers when its preflight just read them, and
  // costs no lookup when none did (no Access-Control-Allow-Origin then).
  const badSig = new URL(url); badSig.searchParams.set('X-Amz-Signature', '0'.repeat(64));
  const refuse = () => app.fetch(new Request(badSig.toString(), { method: 'PUT', body: 'x', headers: { origin: 'https://app.example', 'content-length': '1' } }));
  __clearCorsLookupsForTests();
  const cold = await refuse();
  expect([cold.status, cold.headers.get('access-control-allow-origin')]).toEqual([403, null]);
  expect((await pre('https://app.example')).status).toBe(200);
  const warm = await refuse();
  expect([warm.status, warm.headers.get('access-control-allow-origin')]).toEqual([403, 'https://app.example']);
  // A presigned PUT's x-amz-meta-* ride in its query (SDKs hoist them): stored as the object's metadata.
  const mu = await o.s3.sign(`${S3}/${b}/up/meta?x-amz-meta-owner=u-7`, { method: 'PUT', aws: { signQuery: true } });
  expect((await app.fetch(new Request(mu.url, { method: 'PUT', body: 'm', headers: { 'content-length': '1' } }))).status).toBe(200);
  expect((await call(o.s3, 'HEAD', `/${b}/up/meta`)).headers.get('x-amz-meta-owner')).toBe('u-7');
  // Two sections set at once both stay.
  const lcXml = '<LifecycleConfiguration><Rule><Filter><Prefix>t/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>3</Days></Expiration></Rule></LifecycleConfiguration>';
  await Promise.all([call(o.s3, 'PUT', `/${b}?lifecycle`, { body: lcXml }), call(o.s3, 'PUT', `/${b}?cors`, { body: cors })]);
  const both: any = await (await o.rest('GET', `/v1/volumes/${b}/s3-config`)).json();
  expect([both.cors?.length, both.lifecycle?.length]).toEqual([1, 1]);
  expect((await call(o.s3, 'DELETE', `/${b}?cors`)).status).toBe(204);
  expect(await code(await call(o.s3, 'GET', `/${b}?cors`))).toBe('NoSuchCORSConfiguration');
}, 60_000);

dbTest('CORS preflights cost little to refuse: an unknown prefix asks once whatever buckets it names, and a flood of unknown prefixes never evicts a live key', async () => {
  if (!hasGo) return;
  const o = await orgWithKey();
  const b = await bucketOf(o, `s3corsc-${process.pid}`);
  const rules = `<CORSConfiguration><CORSRule><AllowedOrigin>https://app.example</AllowedOrigin><AllowedMethod>PUT</AllowedMethod></CORSRule></CORSConfiguration>`;
  expect((await call(o.s3, 'PUT', `/${b}?cors`, { body: rules })).status).toBe(200);
  const live = new URL((await o.s3.sign(`${S3}/${b}/x`, { method: 'PUT', aws: { signQuery: true } })).url);
  const pre = (u: URL) => app.fetch(new Request(u.toString(), { method: 'OPTIONS', headers: { origin: 'https://app.example', 'access-control-request-method': 'PUT' } }));
  const as = (akid: string, bucket: string) => { const u = new URL(live); u.pathname = `/${bucket}/x`; u.searchParams.set('X-Amz-Credential', `${akid}/20260101/auto/s3/aws4_request`); return u; };
  __clearCorsLookupsForTests();
  expect((await pre(live)).status).toBe(200);
  const q0 = __corsKeyQueriesForTests();
  // One made-up prefix, many made-up buckets: one key lookup.
  for (let i = 0; i < 50; i++) expect((await pre(as('pt_live_madeup', `nope-${i}`))).status).toBe(403);
  expect(__corsKeyQueriesForTests() - q0).toBe(1);
  // A malformed credential asks nothing.
  expect((await pre(as('AKIA%%%', b))).status).toBe(403);
  expect(__corsKeyQueriesForTests() - q0).toBe(1);
  // Past the cache's size in made-up prefixes: the live key's answer is still cached (no lookup).
  for (let i = 0; i < 10_050; i += 200) {
    await Promise.all(Array.from({ length: 200 }, (_, j) => pre(as(`pt_live_flood${i + j}`, b))));
  }
  const q1 = __corsKeyQueriesForTests();
  expect((await pre(live)).status).toBe(200);
  expect(__corsKeyQueriesForTests()).toBe(q1);
}, 120_000);

dbTest('upload limits: the bucket\'s largest object and Content-Types are enforced on PUT, presigned PUT and multipart', async () => {
  if (!hasGo) return;
  const o = await orgWithKey();
  const b = await bucketOf(o, `s3lim-${process.pid}`);
  const cfg = await o.rest('PUT', `/v1/volumes/${b}/s3-config`, { upload: { max_object_bytes: 1000, content_types: ['image/*', 'application/pdf'] } });
  expect(cfg.status, await cfg.clone().text()).toBe(200);
  expect((await call(o.s3, 'PUT', `/${b}/a`, { body: 'x'.repeat(10), headers: { 'content-type': 'image/png' } })).status).toBe(200);
  const big = await call(o.s3, 'PUT', `/${b}/b`, { body: 'x'.repeat(1001), headers: { 'content-type': 'image/png' } });
  expect([big.status, await code(big)]).toEqual([400, 'EntityTooLarge']);
  const type = await call(o.s3, 'PUT', `/${b}/c`, { body: 'x', headers: { 'content-type': 'text/html' } });
  expect([type.status, await code(type)]).toEqual([403, 'AccessDenied']);
  expect((await call(o.s3, 'PUT', `/${b}/d`, { body: 'x' })).status).toBe(403);   // no type at all
  const mp = await call(o.s3, 'POST', `/${b}/e?uploads`, { headers: { 'content-type': 'video/mp4' } });
  expect([mp.status, await code(mp)]).toEqual([403, 'AccessDenied']);
  const bad = await o.rest('PUT', `/v1/volumes/${b}/s3-config`, { upload: { content_types: ['nonsense'] } });
  expect(bad.status).toBe(400);
}, 60_000);

dbTest('multipart staging is bounded: the parts staged under all of a volume\'s open uploads fit its size', async () => {
  if (!hasGo) return;
  const o = await orgWithKey();
  const b = await bucketOf(o, `s3stage-${process.pid}`);
  const MIB = 1024 * 1024;
  await pg`UPDATE volumes SET max_bytes = ${3 * MIB} WHERE org_id = ${o.org} AND name = ${b}`;
  const open = async (key: string) => /<UploadId>([^<]+)</.exec(await (await call(o.s3, 'POST', `/${b}/${key}?uploads`)).text())![1]!;
  const a = await open('a.bin');
  const c = await open('c.bin');
  expect((await call(o.s3, 'PUT', `/${b}/a.bin?partNumber=1&uploadId=${a}`, { body: randomBytes(2 * MIB) })).status).toBe(200);
  // Replacing a part counts its new bytes, not both.
  expect((await call(o.s3, 'PUT', `/${b}/a.bin?partNumber=1&uploadId=${a}`, { body: randomBytes(2 * MIB) })).status).toBe(200);
  // Another upload's part would stage 4 MiB under a 3 MiB volume.
  const over = await call(o.s3, 'PUT', `/${b}/c.bin?partNumber=1&uploadId=${c}`, { body: randomBytes(2 * MIB) });
  expect([over.status, await code(over)]).toEqual([403, 'QuotaExceeded']);
  // Aborting frees what it staged.
  expect((await call(o.s3, 'DELETE', `/${b}/a.bin?uploadId=${a}`)).status).toBe(204);
  expect((await call(o.s3, 'PUT', `/${b}/c.bin?partNumber=1&uploadId=${c}`, { body: randomBytes(2 * MIB) })).status).toBe(200);
  expect((await call(o.s3, 'DELETE', `/${b}/c.bin?uploadId=${c}`)).status).toBe(204);
}, 120_000);

dbTest('UploadPartCopy: each copied range, and the upload\'s running total, are held to max_object_bytes at the part', async () => {
  if (!hasGo) return;
  const o = await orgWithKey();
  const b = await bucketOf(o, `s3pcopy-${process.pid}`);
  const open = async (key: string) => /<UploadId>([^<]+)</.exec(await (await call(o.s3, 'POST', `/${b}/${key}?uploads`)).text())![1]!;
  expect((await o.writeFile(b, '/src.bin', 'y'.repeat(1500))).status).toBe(201);
  expect((await o.rest('PUT', `/v1/volumes/${b}/s3-config`, { upload: { max_object_bytes: 1000 } })).status).toBe(200);
  const d = await open('d.bin');
  const whole = await call(o.s3, 'PUT', `/${b}/d.bin?partNumber=1&uploadId=${d}`, { headers: { 'x-amz-copy-source': `/${b}/src.bin` } });
  expect([whole.status, await code(whole)]).toEqual([400, 'EntityTooLarge']);
  const p1 = await call(o.s3, 'PUT', `/${b}/d.bin?partNumber=1&uploadId=${d}`, { headers: { 'x-amz-copy-source': `/${b}/src.bin`, 'x-amz-copy-source-range': 'bytes=0-799' } });
  expect(p1.status, await p1.clone().text()).toBe(200);
  expect(/<Error>/.test(await p1.text())).toBe(false);
  const p2 = await call(o.s3, 'PUT', `/${b}/d.bin?partNumber=2&uploadId=${d}`, { headers: { 'x-amz-copy-source': `/${b}/src.bin`, 'x-amz-copy-source-range': 'bytes=0-799' } });
  expect([p2.status, await code(p2)]).toEqual([400, 'EntityTooLarge']);
  const body2 = await call(o.s3, 'PUT', `/${b}/d.bin?partNumber=2&uploadId=${d}`, { body: 'z'.repeat(300) });
  expect([body2.status, await code(body2)]).toEqual([400, 'EntityTooLarge']);
  expect((await call(o.s3, 'PUT', `/${b}/d.bin?partNumber=2&uploadId=${d}`, { body: 'z'.repeat(200) })).status).toBe(200);
}, 120_000);

dbTest('lifecycle: a prefix + Expiration.Days rule deletes what is older, only under its prefix, when the sweep runs', async () => {
  if (!hasGo) return;
  const o = await orgWithKey();
  const b = await bucketOf(o, `s3lc-${process.pid}`);
  for (const k of ['tmp/a', 'tmp/sub/b', 'keep/c']) expect((await call(o.s3, 'PUT', `/${b}/${k}`, { body: k })).status).toBe(200);
  const lc = `<LifecycleConfiguration><Rule><ID>tmp</ID><Filter><Prefix>tmp/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>30</Days></Expiration><AbortIncompleteMultipartUpload><DaysAfterInitiation>1</DaysAfterInitiation></AbortIncompleteMultipartUpload></Rule></LifecycleConfiguration>`;
  const set = await call(o.s3, 'PUT', `/${b}?lifecycle`, { body: lc });
  expect(set.status, await set.clone().text()).toBe(200);
  expect(await (await call(o.s3, 'GET', `/${b}?lifecycle`)).text()).toContain('<Days>30</Days>');
  const unsupported = await call(o.s3, 'PUT', `/${b}?lifecycle`, { body: '<LifecycleConfiguration><Rule><Status>Enabled</Status><Expiration><Date>2030-01-01T00:00:00Z</Date></Expiration></Rule></LifecycleConfiguration>' });
  expect([unsupported.status, await code(unsupported)]).toEqual([501, 'NotImplemented']);
  // Not yet 30 days old: nothing goes.
  await sweepS3Lifecycle((req) => app.fetch(req));
  expect((await call(o.s3, 'HEAD', `/${b}/tmp/a`)).status).toBe(200);
  // Replace after the sweep selected its victim, before the unlink.
  await call(o.s3, 'PUT', `/${b}/tmp/race`, { body: 'old' });
  await sweepS3Lifecycle(async req => {
    if (req.method === 'DELETE' && new URL(req.url).searchParams.get('path') === '/tmp/race') {
      await o.writeFile(b, '/tmp/race', 'new');
    }
    return app.fetch(req);
  }, Date.now() + 31 * 86_400_000);
  expect(await (await call(o.s3, 'GET', `/${b}/tmp/race`)).text()).toBe('new');
  // 31 days later.
  await sweepS3Lifecycle((req) => app.fetch(req), Date.now() + 31 * 86_400_000);
  expect((await call(o.s3, 'HEAD', `/${b}/tmp/a`)).status).toBe(404);
  expect((await call(o.s3, 'HEAD', `/${b}/tmp/sub/b`)).status).toBe(404);
  expect((await call(o.s3, 'HEAD', `/${b}/keep/c`)).status).toBe(200);

  // Only S3 objects expire. A file a mount or the files API wrote under the prefix, with an mtime a
  // year old (tar, cp -p and rsync keep old ones), stays; so does an S3 object rewritten outside S3.
  // Before: the sweep listed the volume and deleted any file under the prefix by its mtime.
  const yearAgo = Date.now() - 365 * 86_400_000;
  expect((await o.writeFile(b, '/tmp/from-a-mount', 'kept', yearAgo)).status).toBe(201);
  expect((await call(o.s3, 'PUT', `/${b}/tmp/s3-then-mount`, { body: 's3' })).status).toBe(200);
  expect((await o.writeFile(b, '/tmp/s3-then-mount', 'rewritten outside S3')).status).toBe(201);
  expect((await call(o.s3, 'PUT', `/${b}/tmp/s3-only`, { body: 's3' })).status).toBe(200);
  await sweepS3Lifecycle((req) => app.fetch(req), Date.now() + 31 * 86_400_000);
  expect((await call(o.s3, 'HEAD', `/${b}/tmp/from-a-mount`)).status).toBe(200);
  expect((await call(o.s3, 'HEAD', `/${b}/tmp/s3-then-mount`)).status).toBe(200);
  expect((await call(o.s3, 'HEAD', `/${b}/tmp/s3-only`)).status).toBe(404);

  // Paced on the org's S3 write budget, as DeleteObjects is: with the budget spent and no time to wait
  // for it, the sweep deletes nothing. Before: up to 10,000 deletions a run, none charged.
  expect((await call(o.s3, 'PUT', `/${b}/tmp/paced`, { body: 'x' })).status).toBe(200);
  // (At 1/s: the default 200/s would refill a token inside the 20 ms run.)
  const { orgS3WriteDecision } = await import('../writeLimit');
  process.env.PT_ORG_S3_WRITE_RATE = '1';
  process.env.PT_ORG_S3_WRITE_BURST = '1';
  // (Asserted on this bucket's key: the sweep also visits every other volume in the database.)
  __setLifecycleRunMaxMsForTests(20);
  try {
    while (orgS3WriteDecision(o.org).ok) { /* spend the burst */ }
    await sweepS3Lifecycle((req) => app.fetch(req), Date.now() + 31 * 86_400_000);
  } finally {
    __setLifecycleRunMaxMsForTests(LIFECYCLE_RUN_MAX_MS);
    delete process.env.PT_ORG_S3_WRITE_RATE;
    delete process.env.PT_ORG_S3_WRITE_BURST;
  }
  expect((await call(o.s3, 'HEAD', `/${b}/tmp/paced`)).status).toBe(200);
}, 60_000);

dbTest('deleting a bucket (its volume) clears its S3 object records', async () => {
  if (!hasGo) return;
  const o = await orgWithKey();
  const b = await bucketOf(o, `s3del-${process.pid}`);
  const vid = (await pg`SELECT id FROM volumes WHERE org_id = ${o.org} AND name = ${b} AND deleted_at IS NULL`)[0]!.id;
  const rows = async () => Number((await pg`SELECT count(*)::int AS n FROM volume_s3_objects WHERE volume_id = ${vid}`)[0]!.n);
  for (const k of ['x', 'y']) expect((await call(o.s3, 'PUT', `/${b}/${k}`, { body: k, headers: { 'content-type': 'text/plain' } })).status).toBe(200);
  expect(await rows()).toBe(2);
  // The volume is soft-deleted, so the FK never cascades. Before: its rows stayed for ever.
  expect((await o.rest('DELETE', `/v1/volumes/${b}`)).status).toBe(204);
  for (let i = 0; i < 50 && (await rows()) > 0; i++) await Bun.sleep(20);
  expect(await rows()).toBe(0);
}, 60_000);

dbTest('S3 object records are bounded: the GC drops rows of files changed or removed outside S3', async () => {
  if (!hasGo) return;
  const o = await orgWithKey();
  const b = await bucketOf(o, `s3gc-${process.pid}`);
  const vid = (await pg`SELECT id FROM volumes WHERE org_id = ${o.org} AND name = ${b} AND deleted_at IS NULL`)[0]!.id;
  const rows = async () => Number((await pg`SELECT count(*)::int AS n FROM volume_s3_objects WHERE volume_id = ${vid}`)[0]!.n);
  for (const k of ['a', 'b', 'c']) expect((await call(o.s3, 'PUT', `/${b}/${k}`, { body: k, headers: { 'content-type': 'text/plain' } })).status).toBe(200);
  expect(await rows()).toBe(3);
  // Every S3 write leaves a row, metadata or not: it is what makes the file an S3 object.
  expect((await call(o.s3, 'PUT', `/${b}/plain`, { body: 'p' })).status).toBe(200);
  expect(await rows()).toBe(4);
  expect((await call(o.s3, 'DELETE', `/${b}/plain`)).status).toBe(204);
  expect(await rows()).toBe(3);
  // Changed and removed outside S3: the GC finds both rows stale and drops them, and keeps the third.
  expect((await o.writeFile(b, '/a', 'other bytes')).status).toBe(201);
  expect((await o.rest('DELETE', `/v1/volumes/${b}/files?path=/b`)).status).toBe(200);
  let g = { verified: 0, forgotten_stale: 0 } as Awaited<ReturnType<typeof gcS3Objects>>;
  for (let i = 0; i < 50 && (await rows()) > 1; i++) g = await gcS3Objects((req) => app.fetch(req));
  expect(await rows()).toBe(1);
  expect(g.forgotten_stale).toBeGreaterThanOrEqual(0);
  // DeleteBucket (the volume) clears the rest. Before: soft-deleted volumes kept their rows for ever.
  expect((await call(o.s3, 'DELETE', `/${b}/c`)).status).toBe(204);
  expect((await call(o.s3, 'PUT', `/${b}/d`, { body: 'd' })).status).toBe(200);
  expect((await o.rest('DELETE', `/v1/volumes/${b}`)).status).toBe(204);
  for (let i = 0; i < 50 && (await rows()) > 0; i++) await Bun.sleep(20);
  expect(await rows()).toBe(0);
}, 60_000);

dbTest('a scoped credential reaches its bucket and prefix, read or read-write, until it expires, and nothing else', async () => {
  if (!hasGo) return;
  const o = await orgWithKey();
  const b = await bucketOf(o, `s3sc-${process.pid}`);
  const other = await bucketOf(o, `s3sc2-${process.pid}`);
  for (const k of ['users/1/a', 'users/2/b']) expect((await call(o.s3, 'PUT', `/${b}/${k}`, { body: k })).status).toBe(200);
  const mint = async (body: Record<string, unknown>) => {
    const r = await o.rest('POST', '/v1/volumes/s3-credentials', body);
    expect(r.status, await r.clone().text()).toBe(200);
    const j: any = await r.json();
    return { j, s3: client(j.access_key_id, j.secret_access_key) };
  };
  // A device reads the shared policy without seeing a sibling and cannot shadow it.
  const shared = 'users/policy.json', local = 'users/1/policy.json';
  expect((await call(o.s3, 'PUT', `/${b}/${shared}`, { body: 'account' })).status).toBe(200);
  const { s3: device, j } = await mint({ volume: b, prefix: 'users/1/', access: 'read-write', read_only_keys: [shared, local] });
  expect(j.access_key_id.startsWith('PTV2')).toBe(true);
  expect(j.read_only_keys).toEqual([shared, local]);
  expect(await (await call(device, 'GET', `/${b}/${shared}`)).text()).toBe('account');
  expect((await call(device, 'GET', `/${b}/users/2/b`)).status).toBe(403);
  expect((await call(device, 'GET', `/${b}?list-type=2&prefix=users/`)).status).toBe(403);
  for (const key of [shared, local, local + '/', local + '/nested']) {
    expect((await call(device, 'PUT', `/${b}/${key}`, { body: 'blocked' })).status).toBe(403);
    expect((await call(device, 'DELETE', `/${b}/${key}`)).status).toBe(403);
    expect((await call(device, 'POST', `/${b}/${key}?uploads`)).status).toBe(403);
  }
  expect((await call(device, 'PUT', `/${b}/users/1/tmp`, { body: 'probe' })).status).toBe(200);
  const bulk = await call(device, 'POST', `/${b}?delete`, { body: `<Delete><Object><Key>${local}</Key></Object><Object><Key>users/1/tmp</Key></Object></Delete>` });
  const xml = await bulk.text();
  expect(xml).toContain(`<Error><Key>${local}</Key><Code>AccessDenied</Code>`);
  expect(xml).toContain('<Deleted><Key>users/1/tmp</Key></Deleted>');
  expect((await o.rest('POST', '/v1/volumes/s3-credentials', { volume: b, read_only_keys: ['x/../y'] })).status).toBe(400);
  const { j: rwInfo, s3: rw } = await mint({ volume: b, prefix: 'users/1/', access: 'read-write', ttl_seconds: 600, max_object_bytes: 100, content_types: ['text/plain'] });
  expect([rwInfo.access_key_id.slice(0, 4), rwInfo.bucket, rwInfo.prefix, rwInfo.access]).toEqual(['PTV1', b, 'users/1/', 'read-write']);
  expect((await call(rw, 'GET', `/${b}/users/1/a`)).status).toBe(200);
  expect((await call(rw, 'PUT', `/${b}/users/1/new`, { body: 'x', headers: { 'content-type': 'text/plain' } })).status).toBe(200);
  const outside = await call(rw, 'GET', `/${b}/users/2/b`);
  expect([outside.status, await code(outside)]).toEqual([403, 'AccessDenied']);
  expect((await call(rw, 'GET', `/${other}/x`)).status).toBe(403);
  expect((await call(rw, 'GET', `/${b}?list-type=2&prefix=users/`)).status).toBe(403);
  const listed = await (await call(rw, 'GET', `/${b}?list-type=2&prefix=users/1/`)).text();
  expect([...listed.matchAll(/<Key>([^<]+)</g)].map((m) => m[1])).toEqual(['users/1/a', 'users/1/new']);
  const buckets = await (await call(rw, 'GET', '/')).text();
  expect([...buckets.matchAll(/<Name>([^<]+)</g)].map((m) => m[1])).toEqual([b]);
  expect((await call(rw, 'PUT', `/${b}/users/1/c`, { body: 'x'.repeat(101), headers: { 'content-type': 'text/plain' } })).status).toBe(400);
  expect((await call(rw, 'PUT', `/${b}/users/1/c`, { body: 'x', headers: { 'content-type': 'image/png' } })).status).toBe(403);
  expect((await call(rw, 'PUT', `/${b}/users/1/cp`, { headers: { 'x-amz-copy-source': `/${b}/users/2/b` } })).status).toBe(403);
  expect((await call(rw, 'PUT', `/${b}?cors`, { body: '<CORSConfiguration/>' })).status).toBe(403);
  expect((await call(rw, 'DELETE', `/${b}`)).status).toBe(403);
  const del = await (await call(rw, 'POST', `/${b}?delete`, { body: '<Delete><Object><Key>users/1/new</Key></Object><Object><Key>users/2/b</Key></Object></Delete>' })).text();
  expect(del).toContain('<Deleted><Key>users/1/new</Key></Deleted>');
  expect(del).toMatch(/<Error><Key>users\/2\/b<\/Key><Code>AccessDenied<\/Code>/);
  expect((await call(o.s3, 'HEAD', `/${b}/users/2/b`)).status).toBe(200);
  // Multipart under the grant: inside the prefix it completes; outside it, and read-only, it is refused.
  const mpi = await call(rw, 'POST', `/${b}/users/1/big?uploads`, { headers: { 'content-type': 'text/plain' } });
  expect(mpi.status, await mpi.clone().text()).toBe(200);
  const mpId = /<UploadId>([^<]+)</.exec(await mpi.text())![1]!;
  const part = await call(rw, 'PUT', `/${b}/users/1/big?partNumber=1&uploadId=${mpId}`, { body: 'x'.repeat(50) });
  expect(part.status).toBe(200);
  const mpDone = await call(rw, 'POST', `/${b}/users/1/big?uploadId=${mpId}`, { body: `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${part.headers.get('etag')}</ETag></Part></CompleteMultipartUpload>` });
  expect([mpDone.status, /<Error>/.test(await mpDone.text())]).toEqual([200, false]);
  expect((await call(rw, 'POST', `/${b}/users/2/big?uploads`)).status).toBe(403);
  // Its own upload id names another key: refused on the key before the id is looked at.
  expect((await call(rw, 'PUT', `/${b}/users/2/big?partNumber=1&uploadId=${mpId}`, { body: 'x' })).status).toBe(403);
  // Over its size limit across parts: refused at the part that passes it.
  const mpi2 = await call(rw, 'POST', `/${b}/users/1/huge?uploads`, { headers: { 'content-type': 'text/plain' } });
  const mpId2 = /<UploadId>([^<]+)</.exec(await mpi2.text())![1]!;
  expect((await call(rw, 'PUT', `/${b}/users/1/huge?partNumber=1&uploadId=${mpId2}`, { body: 'x'.repeat(60) })).status).toBe(200);
  const tooBig = await call(rw, 'PUT', `/${b}/users/1/huge?partNumber=2&uploadId=${mpId2}`, { body: 'x'.repeat(60) });
  expect([tooBig.status, await code(tooBig)]).toEqual([400, 'EntityTooLarge']);
  // Presigned URLs carry the grant too: inside the prefix they work, outside it they are refused.
  const preIn = await app.fetch(await rw.sign(`${S3}/${b}/users/1/a`, { method: 'GET', aws: { signQuery: true } }));
  expect(preIn.status).toBe(200);
  const preOut = await app.fetch(await rw.sign(`${S3}/${b}/users/2/b`, { method: 'GET', aws: { signQuery: true } }));
  expect([preOut.status, await code(preOut)]).toEqual([403, 'AccessDenied']);
  const prePut = await rw.sign(`${S3}/${b}/users/2/new`, { method: 'PUT', aws: { signQuery: true } });
  expect((await app.fetch(new Request(prePut.url, { method: 'PUT', body: 'x', headers: { 'content-length': '1', 'content-type': 'text/plain' } }))).status).toBe(403);
  // A copy from another bucket is refused, as CopyObject and as UploadPartCopy.
  expect((await call(o.s3, 'PUT', `/${other}/users/1/src`, { body: 'theirs' })).status).toBe(200);
  const xCopy = await call(rw, 'PUT', `/${b}/users/1/stolen`, { headers: { 'x-amz-copy-source': `/${other}/users/1/src` } });
  expect([xCopy.status, await code(xCopy)]).toEqual([403, 'AccessDenied']);
  const mpi3 = await call(rw, 'POST', `/${b}/users/1/stolen2?uploads`, { headers: { 'content-type': 'text/plain' } });
  const mpId3 = /<UploadId>([^<]+)</.exec(await mpi3.text())![1]!;
  const xPart = await call(rw, 'PUT', `/${b}/users/1/stolen2?partNumber=1&uploadId=${mpId3}`, { headers: { 'x-amz-copy-source': `/${other}/users/1/src` } });
  expect([xPart.status, await code(xPart)]).toEqual([403, 'AccessDenied']);
  // Read-only: reads, never writes.
  const { s3: ro } = await mint({ volume: b, prefix: 'users/2/' });
  expect((await call(ro, 'GET', `/${b}/users/2/b`)).status).toBe(200);
  expect((await call(ro, 'PUT', `/${b}/users/2/z`, { body: 'x' })).status).toBe(403);
  // A tampered grant is another secret: refused.
  const forged = client(rwInfo.access_key_id.slice(0, -1) + (rwInfo.access_key_id.endsWith('0') ? '1' : '0'), rwInfo.secret_access_key);
  expect((await call(forged, 'GET', `/${b}/users/1/a`)).status).toBe(403);
  // Expiry: minted for 60 s, used 61 s later (signed then).
  const { s3: short } = await mint({ volume: b, ttl_seconds: 60 });
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 61_000;
    const late = await app.fetch(await short.sign(`${S3}/${b}/users/1/a`, { method: 'GET', headers: { 'x-amz-date': new Date(Date.now()).toISOString().replace(/[-:]|\.\d{3}/g, '') } }));
    expect([late.status, await code(late)]).toEqual([403, 'ExpiredToken']);
  } finally { Date.now = realNow; }
  // Revoking the minting key revokes every credential it minted.
  await pg`UPDATE api_keys SET revoked_at = now() WHERE id = ${o.keyId}`;
  (await import('../authCache')).__clearAuthCacheForTests();
  const revoked = await call(ro, 'GET', `/${b}/users/2/b`);
  expect(revoked.status).toBe(403);
  // Bad mint requests.
  await pg`UPDATE api_keys SET revoked_at = NULL WHERE id = ${o.keyId}`;
  (await import('../authCache')).__clearAuthCacheForTests();
  // The volume deleted and made again by name is another id: the credential no longer reaches it.
  expect((await call(o.s3, 'DELETE', `/${other}/users/1/src`)).status).toBe(204);
  expect((await call(o.s3, 'DELETE', `/${other}`)).status).toBe(204);
  expect((await call(o.s3, 'PUT', `/${other}`)).status).toBe(200);
  const { s3: onOther } = await mint({ volume: other });
  expect((await call(onOther, 'HEAD', `/${other}`)).status).toBe(200);
  const vid = (await pg`SELECT id FROM volumes WHERE org_id = ${o.org} AND name = ${other} AND deleted_at IS NULL`)[0]!.id;
  await pg`UPDATE volumes SET deleted_at = now(), name = ${other + '-gone'} WHERE id = ${vid}`;
  expect((await call(o.s3, 'PUT', `/${other}`)).status).toBe(200);
  expect((await call(onOther, 'HEAD', `/${other}`)).status).toBe(403);
  expect((await o.rest('POST', '/v1/volumes/s3-credentials', { prefix: 'x/' })).status).toBe(400);
  expect((await o.rest('POST', '/v1/volumes/s3-credentials', { volume: b, ttl_seconds: 10 })).status).toBe(400);
  expect((await o.rest('POST', '/v1/volumes/s3-credentials', { volume: 'no-such-volume' })).status).toBe(404);
}, 90_000);

dbTest('Postgres per S3 write: the files API takes the volume the S3 call read; DeleteObjects drops its keys\' records in one statement', async () => {
  if (!hasGo) return;
  const { countStatements } = await import('../test/statementCounter');
  const o = await orgWithKey();
  const b = await bucketOf(o, `s3stmts-${process.pid}`);
  expect((await call(o.s3, 'PUT', `/${b}/warm`, { body: 'warm' })).status).toBe(200);
  // The calls' own statements: not a new pool connection's type lookup, not the buffered audit batch.
  const KINDS: Array<[string, RegExp]> = [
    ['volume', /^select "id", "org_id", "name", .* from "volumes"/], ['gate', /^SELECT EXISTS \(SELECT 1 FROM org_tombstones/],
    ['record', /^insert into "volume_s3_objects"/], ['read record', /^select .* from "volume_s3_objects"/],
    ['forget', /^delete from "volume_s3_objects"/], ['forget many', /^DELETE FROM volume_s3_objects o USING \(VALUES/],
  ];
  const own = (c: { all: string[] }) => c.all.filter((q) => !/pg_catalog|"audit_events"/.test(q))
    .map((q) => KINDS.find(([, re]) => re.test(q))?.[0] ?? q.slice(0, 60));
  const [VOL, GATE, RECORD] = ['volume', 'gate', 'record'];
  // Each write: the S3 front's one read of the volume (the files API takes it),
  // the files API's spend gate, and the S3 object record lifecycle needs (vol/s3Objects.ts).
  const put = await countStatements(() => call(o.s3, 'PUT', `/${b}/plain`, { body: 'plain bytes' }));
  expect(put.out.status).toBe(200);
  expect(own(put)).toEqual([VOL, GATE, RECORD]);
  const copy = await countStatements(async () => {
    const r = await call(o.s3, 'PUT', `/${b}/copied`, { headers: { 'x-amz-copy-source': `/${b}/plain` } });
    return [r.status, await r.text()] as const;
  });
  expect(copy.out[0], copy.out[1]).toBe(200);
  expect(own(copy)).toEqual([VOL, 'read record', GATE, RECORD]);
  const del = await countStatements(() => call(o.s3, 'DELETE', `/${b}/copied`));
  expect(del.out.status).toBe(204);
  expect(own(del)).toEqual([VOL, 'forget']);
  const keys = Array.from({ length: 30 }, (_, i) => `many/${i}`);
  for (const k of keys) expect((await call(o.s3, 'PUT', `/${b}/${k}`, { body: k })).status).toBe(200);
  const [vol] = await pg`SELECT id FROM volumes WHERE org_id = ${o.org} AND name = ${b}`;
  expect((await pg`SELECT count(*)::int AS n FROM volume_s3_objects WHERE volume_id = ${vol!.id} AND path LIKE '/many/%'`)[0]!.n).toBe(30);
  const many = await countStatements(async () => {
    const r = await call(o.s3, 'POST', `/${b}?delete`, { body: `<Delete>${keys.map((k) => `<Object><Key>${k}</Key></Object>`).join('')}</Delete>` });
    return [r.status, await r.text()] as const;
  });
  expect(many.out[0]).toBe(200);
  expect(many.out[1]).not.toContain('<Error>');
  // 30 keys: one read of the volume, one statement for every record.
  expect(own(many)).toEqual([VOL, 'forget many']);
  expect((await pg`SELECT count(*)::int AS n FROM volume_s3_objects WHERE volume_id = ${vol!.id} AND path LIKE '/many/%'`)[0]!.n).toBe(0);
  const init = await call(o.s3, 'POST', `/${b}/mp?uploads`);
  const id = /<UploadId>([^<]+)</.exec(await init.text())![1]!;
  const part = await countStatements(() => call(o.s3, 'PUT', `/${b}/mp?partNumber=1&uploadId=${id}`, { body: 'one small last part' }));
  expect(part.out.status).toBe(200);
  expect(own(part)).toEqual([VOL]);
  const etag = part.out.headers.get('etag')!;
  const done = await countStatements(async () => {
    const r = await call(o.s3, 'POST', `/${b}/mp?uploadId=${id}`, { body: `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${etag}</ETag></Part></CompleteMultipartUpload>` });
    return [r.status, await r.text()] as const;
  });
  expect(done.out[0]).toBe(200);
  expect(own(done)).toEqual([VOL, GATE, RECORD]);
  console.log(`[stmts] PutObject ${put.all.length}, CopyObject ${copy.all.length}, DeleteObject ${del.all.length}, DeleteObjects(30) ${own(many).length}, UploadPart ${part.all.length}, CompleteMultipartUpload ${done.all.length}`);
  // Before: PutObject 5 (the files-API PUT and its stat each read the volume
  // again), CopyObject 9, DeleteObject 3, DeleteObjects 2 a key, Complete 5.
}, 60_000);

dbTest('a GET or HEAD asks for the file and its S3 record at once, and answers the record of the version it gives', async () => {
  if (!hasGo) return;
  const { sql } = await import('../db/client');
  const o = await orgWithKey();
  const b = await bucketOf(o, `s3pair-${process.pid}`);
  expect((await call(o.s3, 'PUT', `/${b}/k`, { body: 'one', headers: { 'content-type': 'image/png', 'x-amz-meta-v': '1' } })).status).toBe(200);
  const realFetch = globalThis.fetch;
  const opts = (sql as unknown as { options: { debug?: unknown } }).options;
  const was = opts.debug;
  const events: string[] = [];
  let beforeStat: (() => Promise<unknown>) | null = null;
  opts.debug = (_c: number, q: string) => { if (/^\s*select .* from "volume_s3_objects"/s.test(q)) events.push('record asked'); };
  globalThis.fetch = (async (u: any, init: any) => {
    const stat = /\/stat\?/.test(String(u?.url ?? u));
    if (stat) { const f = beforeStat; beforeStat = null; await Bun.sleep(30); await f?.(); }
    const r = await realFetch(u, init);
    if (stat) events.push('stat answered');
    return r;
  }) as typeof fetch;
  try {
    for (const method of ['HEAD', 'GET']) {
      events.length = 0;
      const r = await call(o.s3, method, `/${b}/k`);
      expect([r.status, r.headers.get('content-type'), r.headers.get('x-amz-meta-v')]).toEqual([200, 'image/png', '1']);
      // Before: the record was asked for only once the stat had answered, one round trip more.
      expect(events).toEqual(['record asked', 'stat answered']);
    }
    // The key is written again after its record was read and before its stat: the record is read again for the file that is there.
    events.length = 0;
    beforeStat = () => call(o.s3, 'PUT', `/${b}/k`, { body: 'two!', headers: { 'content-type': 'text/csv', 'x-amz-meta-v': '2' } });
    const r = await call(o.s3, 'GET', `/${b}/k`);
    expect([r.status, r.headers.get('content-type'), r.headers.get('x-amz-meta-v'), await r.text()]).toEqual([200, 'text/csv', '2', 'two!']);
    // A file S3 did not write, and a key that is not there.
    expect((await o.writeFile(b, '/k', 'three')).status).toBe(201);
    const plain = await call(o.s3, 'GET', `/${b}/k`);
    expect([plain.headers.get('content-type'), plain.headers.get('x-amz-meta-v'), await plain.text()]).toEqual(['application/octet-stream', null, 'three']);
    expect((await call(o.s3, 'HEAD', `/${b}/none`)).status).toBe(404);
  } finally {
    globalThis.fetch = realFetch;
    opts.debug = was;
  }
}, 60_000);

dbTest('a DeleteObjects keeps the record of a key written again after its delete', async () => {
  if (!hasGo) return;
  const { forgetDeleted } = await import('../vol/s3Objects');
  const o = await orgWithKey();
  const b = await bucketOf(o, `s3forget-${process.pid}`);
  for (const k of ['gone', 'again']) expect((await call(o.s3, 'PUT', `/${b}/${k}`, { body: k })).status).toBe(200);
  const [vol] = await pg`SELECT id FROM volumes WHERE org_id = ${o.org} AND name = ${b}`;
  const deletedAt = new Date();
  // `again` is written once more after the delete: its record is the new file's.
  await pg`UPDATE volume_s3_objects SET updated_at = ${new Date(deletedAt.getTime() + 5)} WHERE volume_id = ${vol!.id} AND path = '/again'`;
  await forgetDeleted(vol!.id, [{ path: '/gone', deletedAt }, { path: '/again', deletedAt }]);
  expect((await pg`SELECT path FROM volume_s3_objects WHERE volume_id = ${vol!.id} ORDER BY path`).map((r) => r.path)).toEqual(['/again']);
}, 60_000);

dbTest('a historical bulk delete and a conditional multipart completion cannot replace a live object', async () => {
  if (!hasGo) return;
  const o = await orgWithKey();
  const b = await bucketOf(o, `s3keep-${process.pid}`);
  const path = `/${b}/live`;
  await call(o.s3, 'PUT', path, { body: 'keep' });
  const init = await call(o.s3, 'POST', path + '?uploads');
  const id = /<UploadId>([^<]+)</.exec(await init.text())![1]!;
  const part = await call(o.s3, 'PUT', path + '?partNumber=1&uploadId=' + id, { body: 'replace' });
  const body = `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${part.headers.get('etag')}</ETag></Part></CompleteMultipartUpload>`;
  const done = await call(o.s3, 'POST', path + '?uploadId=' + id, { body, headers: { 'if-none-match': '*' } });
  const del = await call(o.s3, 'POST', '/' + b + '?delete', { body: '<Delete><Object><Key>live</Key><VersionId>old</VersionId></Object></Delete>' });
  expect([done.status, del.status, await (await call(o.s3, 'GET', path)).text()]).toEqual([412, 400, 'keep']);
});

// Only run with a local binary. Never consume a configured provider, profile
// or bucket. The storage-side denial is essential to this test.
if (process.env.PT_TEST_MINIO) dbTest('archive versions and independent Object Lock survive live file changes', async () => {
  const fs = await import('node:fs/promises');
  const sdk = await import('@aws-sdk/client-s3');
  const dir = await fs.mkdtemp('/tmp/pt-s3-lock-');
  const port = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const addr = '127.0.0.1:' + port.port;
  port.stop(true);
  const endpoint = 'http://' + addr;
  const accessKeyId = randomBytes(10).toString('hex'), secretAccessKey = randomBytes(24).toString('hex');
  const minio = Bun.spawn([process.env.PT_TEST_MINIO!, 'server', '--address', addr, dir + '/data'], {
    env: { HOME: dir, MINIO_ROOT_USER: accessKeyId, MINIO_ROOT_PASSWORD: secretAccessKey, MINIO_BROWSER: 'off', MINIO_UPDATE: 'off' },
    stdout: 'ignore', stderr: 'ignore',
  });
  const original = process.env.PT_S3_ARCHIVE_FILE;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: req => app.fetch(req) });
  const region = 'us-east-1';
  const backend = new sdk.S3Client({ region, endpoint, forcePathStyle: true, credentials: { accessKeyId, secretAccessKey } });
  try {
    for (let i = 0; i < 100; i++) {
      if (await fetch(endpoint + '/minio/health/ready').then(r => r.ok, () => false)) break;
      await Bun.sleep(100);
    }
    const o = await orgWithKey();
    const Bucket = await bucketOf(o, 's3archive-' + process.pid);
    const rows = await pg`SELECT id FROM volumes WHERE org_id = ${o.org} AND name = ${Bucket}`;
    const volumeId = rows[0]!.id;
    const writer = 'key_writer' + randomBytes(8).toString('hex');
    await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name)
      VALUES (${writer}, ${o.org}, ${'pt_live_' + randomBytes(6).toString('hex')}, ${randomBytes(32).toString('hex')},
      ${pg.json(['volumes:write', 'volume:' + volumeId])}, 'isolated writer')`;
    const token = (await volumeS3Credential(writer))!;
    await backend.send(new sdk.CreateBucketCommand({ Bucket, ObjectLockEnabledForBucket: true }));
    const file = dir + '/binding';
    await fs.writeFile(file, JSON.stringify({ volumeId, orgId: o.org, bucket: Bucket, writerKeyId: writer,
      adminKeyId: o.keyId, minRetentionSeconds: 86000, maxRetentionSeconds: 172900, testEndpoint: endpoint, region, accessKeyId, secretAccessKey }), { mode: 0o600 });
    process.env.PT_S3_ARCHIVE_FILE = file;
    const credentials = { accessKeyId: o.s3.accessKeyId, secretAccessKey: o.s3.secretAccessKey };
    const archive = new sdk.S3Client({ region, credentials, endpoint: server.url.origin + '/v1/s3-archive', forcePathStyle: true, maxAttempts: 1 });
    const writerClient = new sdk.S3Client({ region, endpoint: server.url.origin + '/v1/s3-archive', forcePathStyle: true,
      credentials: { accessKeyId: token.access_key_id, secretAccessKey: token.secret_access_key }, maxAttempts: 1 });
    const Key = 'week/events.json';
    const object = { Bucket, Key };
    const until = new Date(Date.now() + 86400000);
    const Body = 'first';
    const ChecksumSHA256 = checksumOf('sha256', Buffer.from(Body));
    await archive.send(new sdk.PutBucketVersioningCommand({ Bucket, VersioningConfiguration: { Status: 'Enabled' } }));
    expect((await archive.send(new sdk.GetBucketVersioningCommand({ Bucket }))).Status).toBe('Enabled');
    await archive.send(new sdk.PutObjectLockConfigurationCommand({ Bucket, ObjectLockConfiguration: {
      ObjectLockEnabled: 'Enabled', Rule: { DefaultRetention: { Mode: 'COMPLIANCE', Days: 1 } },
    } }));
    expect((await archive.send(new sdk.GetObjectLockConfigurationCommand({ Bucket }))).ObjectLockConfiguration?.Rule?.DefaultRetention?.Mode).toBe('COMPLIANCE');
    const ingest = { ...object, Body, IfNoneMatch: '*', ChecksumSHA256, ObjectLockMode: 'COMPLIANCE' as const, ObjectLockRetainUntilDate: until };
    await expect(writerClient.send(new sdk.PutObjectCommand({ ...object, Body }))).rejects.toMatchObject({ $metadata: { httpStatusCode: 403 } });
    await expect(writerClient.send(new sdk.PutObjectCommand({ ...ingest, ObjectLockRetainUntilDate: new Date(Date.now() + 60000) })))
      .rejects.toMatchObject({ $metadata: { httpStatusCode: 403 } });
    const { VersionId } = await writerClient.send(new sdk.PutObjectCommand(ingest));
    expect(VersionId).toBeTruthy();
    const large = Buffer.alloc(32 * 1024 * 1024, 0x41);
    const batch = { ...ingest, Key: 'week/batch.gz', Body: large, ChecksumSHA256: checksumOf('sha256', large) };
    const saved = await writerClient.send(new sdk.PutObjectCommand(batch));
    const batchHead = await archive.send(new sdk.HeadObjectCommand({ Bucket, Key: batch.Key, VersionId: saved.VersionId, ChecksumMode: 'ENABLED' }));
    expect(batchHead.ContentLength).toBe(large.length);
    expect(batchHead.ChecksumSHA256).toBe(batch.ChecksumSHA256);
    const first = { ...object, VersionId };
    // Neither a different tenant nor an administrator naming an external
    // copy source may exercise the independent provider credentials.
    const foreign = await orgWithKey();
    const wrongTenant = await foreign.s3.sign(server.url.origin + '/v1/s3-archive/' + Bucket + '/' + Key + '?versionId=' + VersionId);
    expect((await app.fetch(wrongTenant)).status).toBe(403);
    await expect(archive.send(new sdk.CopyObjectCommand({ Bucket, Key: 'denied', CopySource: 'another-bucket/source' })))
      .rejects.toMatchObject({ $metadata: { httpStatusCode: 403 } });
    expect((await archive.send(new sdk.HeadObjectCommand({ ...first, ChecksumMode: 'ENABLED' }))).ChecksumSHA256).toBe(ChecksumSHA256);
    await expect(archive.send(new sdk.PutObjectCommand(ingest))).rejects.toMatchObject({ $metadata: { httpStatusCode: 412 } });
    await archive.send(new sdk.PutObjectCommand({ ...object, Body: 'second' }));
    await o.writeFile(Bucket, '/' + Key, 'mounted');
    expect((await archive.send(new sdk.DeleteObjectCommand(object))).DeleteMarker).toBe(true);
    const list = await archive.send(new sdk.ListObjectVersionsCommand({ Bucket, Prefix: Key }));
    expect([list.Versions?.length, list.DeleteMarkers?.length]).toEqual([2, 1]);
    const old = await archive.send(new sdk.GetObjectCommand(first));
    expect(await old.Body!.transformToString()).toBe(Body);
    const copy = await archive.send(new sdk.CopyObjectCommand({ Bucket, Key: 'copy', CopySource: Bucket + '/' + Key + '?versionId=' + VersionId }));
    expect(copy.VersionId).toBeTruthy();
    expect((await archive.send(new sdk.GetObjectRetentionCommand(first))).Retention?.Mode).toBe('COMPLIANCE');
    for (const store of [archive, backend]) {
      const status = await store.send(new sdk.DeleteObjectCommand({ ...first, BypassGovernanceRetention: true }))
        .then(() => 200, e => e.$metadata.httpStatusCode);
      // MinIO returns InvalidRequest (400) for bypass on a COMPLIANCE version.
      expect([400, 403]).toContain(status);
      expect((await store.send(new sdk.HeadObjectCommand(first))).ObjectLockMode).toBe('COMPLIANCE');
    }
    await expect(writerClient.send(new sdk.DeleteObjectCommand(first))).rejects.toMatchObject({ $metadata: { httpStatusCode: 403 } });
    // Nobody shortens the lock, not the storage owner either. It may only grow.
    const retain = (ms: number) => new sdk.PutObjectRetentionCommand({ ...first, BypassGovernanceRetention: true,
      Retention: { Mode: 'COMPLIANCE', RetainUntilDate: new Date(until.getTime() + ms) } });
    for (const store of [archive, backend]) await expect(store.send(retain(-3600_000))).rejects.toThrow();
    await expect(writerClient.send(retain(3600_000))).rejects.toMatchObject({ $metadata: { httpStatusCode: 403 } });
    await archive.send(retain(3600_000));
    expect((await backend.send(new sdk.GetObjectRetentionCommand(first))).Retention?.RetainUntilDate?.getTime()).toBeGreaterThan(until.getTime() + 3590_000);
    expect(await (await backend.send(new sdk.GetObjectCommand(first))).Body!.transformToString()).toBe(Body);
    const gov = { Bucket, Key: 'governance' };
    const g = await archive.send(new sdk.PutObjectCommand({ ...gov, Body, ChecksumSHA256, ObjectLockMode: 'GOVERNANCE', ObjectLockRetainUntilDate: until }));
    const held = { ...gov, VersionId: g.VersionId };
    await archive.send(new sdk.PutObjectLegalHoldCommand({ ...held, LegalHold: { Status: 'ON' } }));
    expect((await archive.send(new sdk.GetObjectLegalHoldCommand(held))).LegalHold?.Status).toBe('ON');
    const bypass = { ...held, BypassGovernanceRetention: true };
    await expect(archive.send(new sdk.DeleteObjectCommand(bypass))).rejects.toThrow();
    await archive.send(new sdk.PutObjectLegalHoldCommand({ ...held, LegalHold: { Status: 'OFF' } }));
    await archive.send(new sdk.DeleteObjectCommand(bypass));
    const rules = { Rules: [{ ID: 'old', Status: 'Enabled' as const, Filter: { Prefix: '' }, NoncurrentVersionExpiration: { NoncurrentDays: 7 } }] };
    await archive.send(new sdk.PutBucketLifecycleConfigurationCommand({ Bucket, LifecycleConfiguration: rules }));
    expect((await archive.send(new sdk.GetBucketLifecycleConfigurationCommand({ Bucket }))).Rules?.[0]?.NoncurrentVersionExpiration?.NoncurrentDays).toBe(7);
    // Inspect the signed provider request without requiring a live KMS account.
    const kmsKeyArn = 'arn:aws:kms:us-east-1:111122223333:key/12345678-1111-2222-3333-444455556666';
    const received: Headers[] = [];
    const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
      await req.arrayBuffer();
      received.push(req.headers);
      return new Response(null, { status: 403 });
    } });
    try {
      const binding = JSON.parse(await fs.readFile(file, 'utf8'));
      await fs.writeFile(file, JSON.stringify({ ...binding, kmsKeyArn, testEndpoint: probe.url.origin }));
      await expect(writerClient.send(new sdk.PutObjectCommand(ingest))).rejects.toMatchObject({ $metadata: { httpStatusCode: 403 } });
      expect(received).toHaveLength(1);
      expect(received[0]!.get('x-amz-server-side-encryption')).toBe('aws:kms');
      expect(received[0]!.get('x-amz-server-side-encryption-aws-kms-key-id')).toBe(kmsKeyArn);
      expect(received[0]!.has('x-amz-server-side-encryption-bucket-key-enabled')).toBe(false);
      expect(received[0]!.get('authorization')).toContain('x-amz-server-side-encryption-aws-kms-key-id');
      await expect(writerClient.send(new sdk.PutObjectCommand({ ...ingest, ServerSideEncryption: 'AES256' }))).rejects.toThrow();
      expect(received).toHaveLength(1);
      // The other provider names its key by id.
      const kmsKeyId = '7b2d1f5e-6f0c-4c55-9f0e-0f6f3a5c9d11';
      await fs.writeFile(file, JSON.stringify({ ...binding, provider: 'scaleway', region: 'nl-ams', kmsKeyId, testEndpoint: probe.url.origin }));
      await expect(writerClient.send(new sdk.PutObjectCommand(ingest))).rejects.toMatchObject({ $metadata: { httpStatusCode: 403 } });
      expect(received[1]!.get('x-amz-server-side-encryption')).toBe('aws:kms');
      expect(received[1]!.get('x-amz-server-side-encryption-aws-kms-key-id')).toBe(kmsKeyId);
      expect(received[1]!.get('x-amz-server-side-encryption-bucket-key-enabled')).toBe('true');
      expect(received[1]!.get('authorization')).toContain('/nl-ams/s3/');
      // Or encrypts with a key of its own, when the binding says so.
      await fs.writeFile(file, JSON.stringify({ ...binding, provider: 'scaleway', region: 'nl-ams', providerEncryption: true, testEndpoint: probe.url.origin }));
      await expect(writerClient.send(new sdk.PutObjectCommand(ingest))).rejects.toMatchObject({ $metadata: { httpStatusCode: 403 } });
      expect(received[2]!.get('x-amz-server-side-encryption')).toBe('AES256');
      expect(received[2]!.has('x-amz-server-side-encryption-aws-kms-key-id')).toBe(false);
    } finally {
      probe.stop(true);
    }
    writerClient.destroy();
    archive.destroy();
  } finally {
    if (original === undefined) delete process.env.PT_S3_ARCHIVE_FILE;
    else process.env.PT_S3_ARCHIVE_FILE = original;
    server.stop(true);
    backend.destroy();
    minio.kill();
    await minio.exited;
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 60000);
