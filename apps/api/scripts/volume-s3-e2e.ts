// The volume S3 API driven by the real AWS SDK for JavaScript v3 (S3Client,
// custom endpoint, path-style), the way an existing app moving its object
// store onto Platinum volumes would drive it, over HTTP against a local
// control plane: the S3 front and the /v1/volumes routes as server.ts mounts
// them, authenticating bearer API keys with the real auth path, a real
// Postgres, a real `sharedfs metad` for the volumes' bytes, and an in-memory
// S3 server for the control plane's own bucket (multipart staging).
//
// It prints one JSON document of measured results and exits non-zero on the
// first assertion that fails.
//
//   # the SDK is not a dependency of this repo: install it anywhere, point E2E_SDK_DIR at it
//   (cd /some/dir && bun add @aws-sdk/client-s3@3.758.0 @aws-sdk/s3-request-presigner@3.758.0 @aws-sdk/lib-storage@3.758.0)
//   cd apps/api && PATH=<go>/bin:$PATH DATABASE_URL=postgres://… E2E_SDK_DIR=/some/dir bun scripts/volume-s3-e2e.ts
//
// E2E_BIG_MIB (default 512) is the single-PUT size.
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { startMemS3Server } from '../src/test/memS3Server';

// A local control plane in test mode, as bun test runs one (no production secrets are read).
process.env.NODE_ENV ??= 'test';
const SDK = process.env.E2E_SDK_DIR;
if (!SDK) { console.error('E2E_SDK_DIR must name a directory where @aws-sdk/client-s3 is installed'); process.exit(2); }
const BIG_MIB = Number(process.env.E2E_BIG_MIB ?? 512);

const staging = startMemS3Server();
staging.use();
const s3sdk: any = await import(join(SDK, 'node_modules/@aws-sdk/client-s3/dist-cjs/index.js'));
const presigner: any = await import(join(SDK, 'node_modules/@aws-sdk/s3-request-presigner/dist-cjs/index.js'));
const libStorage: any = await import(join(SDK, 'node_modules/@aws-sdk/lib-storage/dist-cjs/index.js'));
const { Hono } = await import('hono');
const postgres = (await import('postgres')).default;
const { loadConfig } = await import('../src/config');
const { makeHost, makeOrg } = await import('../src/test/factories');
const { hasGo, startTestMetad } = await import('../src/test/sharedfsMetad');
const { volumesRoute } = await import('../src/api/volumes');
const { volumeS3Front, volumeS3Credential, sweepS3Lifecycle } = await import('../src/api/volumeS3');
const { internalAuth } = await import('../src/internalRequest');
const { authenticateRequest } = await import('../src/auth');
const { STREAMED_BODY_MAX_BYTES } = await import('../src/limits');

if (!hasGo) { console.error('needs a Go toolchain on PATH (the test metad is built from source)'); process.exit(2); }
const pg = postgres(process.env.DATABASE_URL!, { max: 2 });
await loadConfig();
const hostId = await makeHost(pg);
await pg`UPDATE hosts SET metadata = jsonb_build_object('sharedfsV', 1), last_heartbeat = now() + interval '1 hour' WHERE id = ${hostId}`;
const metad = await startTestMetad();

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', volumeS3Front((req) => app.fetch(req)));
app.use('/v1/*', async (c, next) => {
  const a = internalAuth(c.req.raw) ?? await authenticateRequest(c.req.header('authorization'), undefined, c.req.raw);
  if (!a) return c.json({ error: 'unauthorized' }, 401);
  c.set('auth', a);
  await next();
});
app.route('/v1/volumes', volumesRoute);
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', maxRequestBodySize: STREAMED_BODY_MAX_BYTES, idleTimeout: 255, fetch: (req) => app.fetch(req) });
const base = `http://127.0.0.1:${server.port}`;

// An org and an API key, as a user has them.
const org = await makeOrg(pg);
const keyId = `key_e2e${randomBytes(8).toString('hex')}`;
const prefix = `pt_live_${randomBytes(6).toString('hex')}`;
const token = `${prefix}_${randomBytes(16).toString('hex')}`;
await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name) VALUES (${keyId}, ${org}, ${prefix}, ${createHash('sha256').update(token).digest('hex')}, ${pg.json(['*'])}, 'e2e')`;
const rest = async (method: string, path: string, json?: unknown) => {
  const r = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(json !== undefined ? { 'content-type': 'application/json' } : {}) }, body: json !== undefined ? JSON.stringify(json) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) as any };
};

const credResp = await rest('POST', '/v1/volumes/s3-credentials', {});
const cred = credResp.body ?? (await volumeS3Credential(keyId));
const mk = (accessKeyId: string, secretAccessKey: string, endpoint = `${base}/v1/s3`) => new s3sdk.S3Client({
  endpoint, region: 'auto', forcePathStyle: true, credentials: { accessKeyId, secretAccessKey }, maxAttempts: 3,
});
const s3 = mk(cred.access_key_id, cred.secret_access_key);
const send = (c: any, cmd: string, input: any) => c.send(new s3sdk[`${cmd}Command`](input));
const fail = async (p: Promise<unknown>) => { try { await p; return null; } catch (e: any) { return { name: e?.name ?? e?.Code, status: e?.$metadata?.httpStatusCode }; } };

const results: Record<string, unknown> = { sdk: '@aws-sdk/client-s3@3.758.0', endpoint: 'http://127.0.0.1:<port>/v1/s3 (path-style)', big_put_mib: BIG_MIB };
let failed = 0;
const check = (name: string, ok: boolean, detail: unknown) => {
  results[name] = { ok, ...(typeof detail === 'object' && detail ? detail : { detail }) };
  if (!ok) failed++;
};
/** One section: what it asserts is recorded; a section that throws is recorded as failed with the error, and the next runs. */
const section = async (name: string, f: () => Promise<void>) => {
  try { await f(); } catch (e: any) {
    failed++;
    results[name] = { ok: false, error: `${e?.name ?? 'Error'}: ${String(e?.message ?? e).slice(0, 300)}`, status: e?.$metadata?.httpStatusCode };
  }
};
let body = Buffer.alloc(0);
let big = Buffer.alloc(0);
let t0 = 0;
const ms = (t0: number) => Math.round(performance.now() - t0);

const B = `e2e-${Date.now().toString(36)}`;
await send(s3, 'CreateBucket', { Bucket: B });
const B2 = `${B}-other`;
await send(s3, 'CreateBucket', { Bucket: B2 });

try {
  // 1. Content-Type and user metadata on a key with no extension.
  await section('content_type_and_metadata', async () => {
    await send(s3, 'PutObject', { Bucket: B, Key: 'att/5c1e9b', Body: '{"x":1}', ContentType: 'application/json', Metadata: { owner: 'u-1', session: 's 9' } });
    const h1 = await send(s3, 'HeadObject', { Bucket: B, Key: 'att/5c1e9b' });
    // Over the wire: the SDK reads ContentLength from the GET's own header (an app's size guard does).
    // 300 KB: a body that does not end before the answer starts (a tiny one is sent sized either way).
    await send(s3, 'PutObject', { Bucket: B, Key: 'att/sized', Body: randomBytes(300_000), ContentType: 'image/webp' });
    const g1 = await send(s3, 'GetObject', { Bucket: B, Key: 'att/sized' });
    await g1.Body.transformToByteArray();
    check('content_type_and_metadata', h1.ContentType === 'application/json' && h1.Metadata?.owner === 'u-1' && h1.Metadata?.session === 's 9'
      && g1.ContentType === 'image/webp' && g1.ContentLength === 300_000, { content_type: h1.ContentType, metadata: h1.Metadata, get_300kb_content_length: g1.ContentLength ?? null });
  });
  // 2. Publish once: If-None-Match: * twice.
  await section('create_only_put_repeat', async () => {
    body = randomBytes(64 * 1024);
    await send(s3, 'PutObject', { Bucket: B, Key: 'cas/ab/cdef', Body: body, IfNoneMatch: '*' });
    const again = await fail(send(s3, 'PutObject', { Bucket: B, Key: 'cas/ab/cdef', Body: body, IfNoneMatch: '*' }));
    check('create_only_put_repeat', again?.status === 412, { second_put: again });
  });
  // 3. Head-then-put fallback: a missing key is NotFound, then the put lands.
  await section('head_then_put', async () => {
    const miss = await fail(send(s3, 'HeadObject', { Bucket: B, Key: 'cas/zz/none' }));
    await send(s3, 'PutObject', { Bucket: B, Key: 'cas/zz/none', Body: 'v' });
    check('head_then_put', miss?.status === 404, { head_before: miss });
  });
  // 4. Checksums: the SDK's own CRC32 on PutObject, an explicit SHA-256, and HEAD with ChecksumMode.
  await section('head_checksum_mode', async () => {
    const p4 = await send(s3, 'PutObject', { Bucket: B, Key: 'ck/sha', Body: body, ChecksumAlgorithm: 'SHA256' });
    const h4 = await send(s3, 'HeadObject', { Bucket: B, Key: 'ck/sha', ChecksumMode: 'ENABLED' });
    const sha = createHash('sha256').update(body).digest('base64');
    const p4b = await send(s3, 'PutObject', { Bucket: B, Key: 'ck/default', Body: body });
    const h4b = await send(s3, 'HeadObject', { Bucket: B, Key: 'ck/default', ChecksumMode: 'ENABLED' });
    const g4 = await send(s3, 'GetObject', { Bucket: B, Key: 'ck/sha', ChecksumMode: 'ENABLED' });
    const g4bytes = Buffer.from(await g4.Body.transformToByteArray());
    check('head_checksum_mode', h4.ChecksumSHA256 === sha && p4.ChecksumSHA256 === sha && !!p4b.ChecksumCRC32 && h4b.ChecksumCRC32 === p4b.ChecksumCRC32 && g4bytes.equals(body), {
      put_sha256: p4.ChecksumSHA256 === sha, head_sha256: h4.ChecksumSHA256, sdk_default_crc32_put: p4b.ChecksumCRC32, head_crc32: h4b.ChecksumCRC32, get_validated: g4bytes.equals(body),
    });
  });
  // 5. A whole-object PUT of BIG_MIB without multipart, to a shared volume, read back by checksum.
  await section('big_single_put', async () => {
    big = Buffer.alloc(BIG_MIB * 1024 * 1024);
    for (let o = 0; o < big.length; o += 1 << 20) randomBytes(64).copy(big, o);
    t0 = performance.now();
    const pBig = await send(s3, 'PutObject', { Bucket: B, Key: 'archives/big.tar', Body: big, ContentType: 'application/x-tar' });
    const putMs = ms(t0);
    const hBig = await send(s3, 'HeadObject', { Bucket: B, Key: 'archives/big.tar', ChecksumMode: 'ENABLED' });
    check('big_single_put', hBig.ContentLength === big.length && hBig.ChecksumCRC32 === pBig.ChecksumCRC32 && hBig.ContentType === 'application/x-tar', {
      bytes: big.length, put_ms: putMs, mib_per_s: Math.round((BIG_MIB / (putMs / 1000)) * 10) / 10, head_length: hBig.ContentLength,
    });
  });
  // 6. Presigned GET signed for a public host other than the SDK's endpoint, Content-Disposition, Range bytes=N- resume.
  await section('presigned_ranged_get', async () => {
    const pub = mk(cred.access_key_id, cred.secret_access_key, `http://s3.platinum.test:${server.port}`);
    const url = await presigner.getSignedUrl(pub, new s3sdk.GetObjectCommand({ Bucket: B, Key: 'archives/big.tar', ResponseContentDisposition: 'attachment; filename="big.tar"' }), { expiresIn: 600 });
    const resumeAt = big.length - 3 * 1024 * 1024 - 17;
    t0 = performance.now();
    const viaProxy = (u: string, init: RequestInit = {}) => { const x = new URL(u); return fetch(`${base}${x.pathname}${x.search}`, { ...init, headers: { ...(init.headers as any), host: x.host } }); };
    const ranged = await viaProxy(url, { headers: { range: `bytes=${resumeAt}-` } });
    const rbytes = Buffer.from(await ranged.arrayBuffer());
    check('presigned_ranged_get', ranged.status === 206 && rbytes.equals(big.subarray(resumeAt)) && ranged.headers.get('content-disposition') === 'attachment; filename="big.tar"'
      && ranged.headers.get('content-range') === `bytes ${resumeAt}-${big.length - 1}/${big.length}`, {
      status: ranged.status, content_range: ranged.headers.get('content-range'), content_disposition: ranged.headers.get('content-disposition'), ms: ms(t0),
    });
  });
  // 7. Browser direct upload: CORS rules, preflight, a presigned PUT from the page; limits refuse what they should.
  await section('browser_upload', async () => {
    await send(s3, 'PutBucketCors', { Bucket: B, CORSConfiguration: { CORSRules: [{ AllowedOrigins: ['https://app.example.test'], AllowedMethods: ['PUT', 'GET'], AllowedHeaders: ['*'], ExposeHeaders: ['ETag'], MaxAgeSeconds: 300 }] } });
    const cfg = await rest('PATCH', `/v1/volumes/${B}/s3-config`, { upload: { max_object_bytes: 1024 * 1024, content_types: ['image/*'] } });
    // A presigned PUT made with the SDK's default checksum setting declares the CRC32 of
    // an empty body in its query (x-amz-checksum-crc32=AAAAAA==); the bytes a browser
    // sends then fail it, BadDigest. Presign with requestChecksumCalculation WHEN_REQUIRED.
    const signer = new s3sdk.S3Client({ endpoint: `${base}/v1/s3`, region: 'auto', forcePathStyle: true, credentials: { accessKeyId: cred.access_key_id, secretAccessKey: cred.secret_access_key }, requestChecksumCalculation: 'WHEN_REQUIRED' });
    const defaultUrl = await presigner.getSignedUrl(s3, new s3sdk.PutObjectCommand({ Bucket: B, Key: 'uploads/default', ContentType: 'image/png' }), { expiresIn: 600 });
    const defaultPut = await fetch(defaultUrl, { method: 'PUT', body: randomBytes(10), headers: { 'content-type': 'image/png' } });
    const defaultCode = /<Code>([^<]*)</.exec(await defaultPut.text())?.[1];
    const putUrl = await presigner.getSignedUrl(signer, new s3sdk.PutObjectCommand({ Bucket: B, Key: 'uploads/avatar', ContentType: 'image/png' }), { expiresIn: 600 });
    const origin = 'https://app.example.test';
    const pre = await fetch(putUrl, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'PUT', 'access-control-request-headers': 'content-type' } });
    const preBad = await fetch(putUrl, { method: 'OPTIONS', headers: { origin: 'https://evil.test', 'access-control-request-method': 'PUT' } });
    const up = await fetch(putUrl, { method: 'PUT', body: randomBytes(2048), headers: { origin, 'content-type': 'image/png' } });
    const tooBig = await fetch(await presigner.getSignedUrl(signer, new s3sdk.PutObjectCommand({ Bucket: B, Key: 'uploads/huge', ContentType: 'image/png' }), { expiresIn: 600 }),
      { method: 'PUT', body: randomBytes(1024 * 1024 + 1), headers: { origin, 'content-type': 'image/png' } });
    const wrongType = await fetch(await presigner.getSignedUrl(signer, new s3sdk.PutObjectCommand({ Bucket: B, Key: 'uploads/page', ContentType: 'text/html' }), { expiresIn: 600 }),
      { method: 'PUT', body: '<p>', headers: { origin, 'content-type': 'text/html' } });
    check('browser_upload', cfg.status === 200 && pre.status === 200 && pre.headers.get('access-control-allow-origin') === origin && preBad.status === 403
      && up.status === 200 && up.headers.get('access-control-allow-origin') === origin && up.headers.get('access-control-expose-headers') === 'ETag'
      && tooBig.status === 400 && wrongType.status === 403, {
      preflight: pre.status, preflight_other_origin: preBad.status, presigned_put: up.status, over_size: tooBig.status, wrong_type: wrongType.status,
      default_checksum_presigned_put: `${defaultPut.status} ${defaultCode}`,
    });
    await rest('PATCH', `/v1/volumes/${B}/s3-config`, { upload: null });
  });
  // 8. Multipart with SHA-256 per part, ListParts, abort, and the composite on Complete.
  await section('multipart_checksums', async () => {
    const parts = Buffer.concat([randomBytes(5 * 1024 * 1024), randomBytes(5 * 1024 * 1024), randomBytes(777)]);
    t0 = performance.now();
    const upl = new libStorage.Upload({ client: s3, params: { Bucket: B, Key: 'snapshots/snap-1', Body: parts, ChecksumAlgorithm: 'SHA256', ContentType: 'application/zstd' }, partSize: 5 * 1024 * 1024, queueSize: 3 });
    await upl.done();
    const hm = await send(s3, 'HeadObject', { Bucket: B, Key: 'snapshots/snap-1', ChecksumMode: 'ENABLED' });
    const cmu = await send(s3, 'CreateMultipartUpload', { Bucket: B, Key: 'snapshots/aborted', ChecksumAlgorithm: 'SHA256' });
    await send(s3, 'UploadPart', { Bucket: B, Key: 'snapshots/aborted', UploadId: cmu.UploadId, PartNumber: 1, Body: randomBytes(1000), ChecksumAlgorithm: 'SHA256' });
    const lp = await send(s3, 'ListParts', { Bucket: B, Key: 'snapshots/aborted', UploadId: cmu.UploadId });
    await send(s3, 'AbortMultipartUpload', { Bucket: B, Key: 'snapshots/aborted', UploadId: cmu.UploadId });
    const gone = await fail(send(s3, 'ListParts', { Bucket: B, Key: 'snapshots/aborted', UploadId: cmu.UploadId }));
    check('multipart_checksums', hm.ContentLength === parts.length && /-3$/.test(hm.ChecksumSHA256 ?? '') && hm.ContentType === 'application/zstd'
      && lp.Parts?.[0]?.ChecksumSHA256 && gone?.status === 404, {
      upload_ms: ms(t0), composite: hm.ChecksumSHA256, part_checksum_listed: !!lp.Parts?.[0]?.ChecksumSHA256, after_abort: gone,
    });
  });
  // 9. ListObjectsV2: LastModified in write order, continuation, delimiter, start-after, unicode and space keys.
  await section('list_objects_v2', async () => {
    const order = ['l/one', 'l/two', 'l/three wörd', 'l/四', 'l/sub/x', 'l/sub/y'];
    for (const k of order) { await send(s3, 'PutObject', { Bucket: B, Key: k, Body: k }); await Bun.sleep(15); }
    const all: any[] = [];
    let tokenL: string | undefined;
    let pages = 0;
    do {
      const r = await send(s3, 'ListObjectsV2', { Bucket: B, Prefix: 'l/', MaxKeys: 2, ContinuationToken: tokenL });
      all.push(...(r.Contents ?? [])); tokenL = r.NextContinuationToken; pages++;
    } while (tokenL);
    const byTime = [...all].sort((a, b) => +a.LastModified - +b.LastModified).map((o) => o.Key);
    const delim = await send(s3, 'ListObjectsV2', { Bucket: B, Prefix: 'l/', Delimiter: '/' });
    const after = await send(s3, 'ListObjectsV2', { Bucket: B, Prefix: 'l/', StartAfter: 'l/three wörd' });
    check('list_objects_v2', all.length === order.length && JSON.stringify(byTime) === JSON.stringify(order)
      && (delim.CommonPrefixes ?? []).map((p: any) => p.Prefix).join() === 'l/sub/'
      && (after.Contents ?? []).map((o: any) => o.Key).join() === 'l/two,l/四', {
      keys: all.length, pages, sorted_by_last_modified_matches_write_order: JSON.stringify(byTime) === JSON.stringify(order),
      common_prefixes: (delim.CommonPrefixes ?? []).map((p: any) => p.Prefix), start_after: (after.Contents ?? []).map((o: any) => o.Key),
    });
  });
  // 10. DeleteObjects, 1,000 keys in one call.
  await section('delete_objects_1000', async () => {
    const keys = Array.from({ length: 1000 }, (_, i) => `bulk/${String(i).padStart(4, '0')}`);
    t0 = performance.now();
    for (let i = 0; i < keys.length; i += 25) await Promise.all(keys.slice(i, i + 25).map((k) => send(s3, 'PutObject', { Bucket: B, Key: k, Body: 'x' })));
    const putThousandMs = ms(t0);
    t0 = performance.now();
    const del = await send(s3, 'DeleteObjects', { Bucket: B, Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true } });
    const delMs = ms(t0);
    const left = await send(s3, 'ListObjectsV2', { Bucket: B, Prefix: 'bulk/' });
    check('delete_objects_1000', !(del.Errors?.length) && (left.KeyCount ?? 0) === 0, { put_1000_ms: putThousandMs, delete_1000_ms: delMs, errors: del.Errors?.length ?? 0, left: left.KeyCount });
  });
  // 11. CopyObject keeps the source's Content-Type and metadata.
  await section('copy_object', async () => {
    await send(s3, 'CopyObject', { Bucket: B, Key: 'att/copy', CopySource: `${B}/att/5c1e9b` });
    const hc = await send(s3, 'HeadObject', { Bucket: B, Key: 'att/copy' });
    check('copy_object', hc.ContentType === 'application/json' && hc.Metadata?.owner === 'u-1', { content_type: hc.ContentType, metadata: hc.Metadata });
  });
  // 12. Lifecycle: prefix + Expiration.Days 30, fired by the sweep on a clock 31 days on.
  await section('lifecycle_expiry', async () => {
    await send(s3, 'PutObject', { Bucket: B, Key: 'tmp/expire-me', Body: 'x' });
    await send(s3, 'PutBucketLifecycleConfiguration', { Bucket: B, LifecycleConfiguration: { Rules: [
      { ID: 'tmp-30d', Status: 'Enabled', Filter: { Prefix: 'tmp/' }, Expiration: { Days: 30 }, AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 } },
    ] } });
    const lc = await send(s3, 'GetBucketLifecycleConfiguration', { Bucket: B });
    const now = await sweepS3Lifecycle((req: Request) => app.fetch(req));
    const stillThere = await send(s3, 'HeadObject', { Bucket: B, Key: 'tmp/expire-me' }).then(() => true, () => false);
    const later = await sweepS3Lifecycle((req: Request) => app.fetch(req), Date.now() + 31 * 86_400_000);
    const expired = await fail(send(s3, 'HeadObject', { Bucket: B, Key: 'tmp/expire-me' }));
    const kept = await send(s3, 'HeadObject', { Bucket: B, Key: 'att/5c1e9b' }).then(() => true, () => false);
    check('lifecycle_expiry', lc.Rules?.[0]?.Expiration?.Days === 30 && now.deleted === 0 && stillThere && later.deleted >= 1 && expired?.status === 404 && kept, {
      rule_read_back: lc.Rules?.[0]?.Expiration, sweep_now_deleted: now.deleted, sweep_plus_31d_deleted: later.deleted, after: expired,
    });
  });
  // 13. A scoped credential: its bucket and prefix, nothing else.
  await section('scoped_credential', async () => {
    const sc = await rest('POST', '/v1/volumes/s3-credentials', { volume: B, prefix: 'users/1/', access: 'read-write', ttl_seconds: 900 });
    const scoped = mk(sc.body.access_key_id, sc.body.secret_access_key);
    await send(scoped, 'PutObject', { Bucket: B, Key: 'users/1/a', Body: 'mine' });
    const own = await send(scoped, 'GetObject', { Bucket: B, Key: 'users/1/a' });
    const ownText = await own.Body.transformToString();
    const otherKey = await fail(send(scoped, 'GetObject', { Bucket: B, Key: 'att/5c1e9b' }));
    const otherBucket = await fail(send(scoped, 'PutObject', { Bucket: B2, Key: 'users/1/a', Body: 'x' }));
    const listOut = await fail(send(scoped, 'ListObjectsV2', { Bucket: B, Prefix: '' }));
    const listIn = await send(scoped, 'ListObjectsV2', { Bucket: B, Prefix: 'users/1/' });
    const ro = await rest('POST', '/v1/volumes/s3-credentials', { volume: B, prefix: 'users/1/' });
    const roWrite = await fail(send(mk(ro.body.access_key_id, ro.body.secret_access_key), 'PutObject', { Bucket: B, Key: 'users/1/b', Body: 'x' }));
    check('scoped_credential', sc.status === 200 && ownText === 'mine' && otherKey?.status === 403 && otherBucket?.status === 403 && listOut?.status === 403
      && listIn.KeyCount === 1 && roWrite?.status === 403, {
      expires_at: sc.body.expires_at, outside_prefix: otherKey, other_bucket: otherBucket, list_outside_prefix: listOut, read_only_write: roWrite,
    });
  });
} finally {
  // Clean up what this run made.
  await pg`DELETE FROM volume_s3_objects WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${org})`.catch(() => {});
  await pg`DELETE FROM api_keys WHERE org_id = ${org}`.catch(() => {});
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`.catch(() => {});
  await pg`DELETE FROM volumes WHERE org_id = ${org}`.catch(() => {});
  await pg`DELETE FROM volume_org_usage WHERE org_id = ${org}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${hostId}`.catch(() => {});
  server.stop(true);
  metad.stop();
  staging.stop();
}
results.failed = failed;
console.log(JSON.stringify(results, null, 2));
await pg.end();
process.exit(failed ? 1 : 0);
