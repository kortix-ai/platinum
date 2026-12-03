// THE VOLUME S3 API: an org's volumes as S3 buckets, a file's path as its key.
//
//   aws s3 cp model.bin s3://my-volume/models/model.bin --endpoint-url https://s3.platinum.dev
//
// The endpoint is path-style, /<bucket>/<key>, on a host whose first label is
// `s3` (s3.<domain>) or under /v1/s3 on the API's own host. The access key id
// is an org API key's public prefix and the secret is derived from that key
// (volumeS3Secret): POST /v1/volumes/s3-credentials, called with the key,
// answers both. Nothing new is stored, and the credential is exactly that
// key: its org, its scopes, and its life (revoke the key, the S3 credential
// stops).
//
// This module is a protocol translator and nothing else. Every S3 call is
// answered by sending /v1/volumes requests through the app as the key
// (internalRequest.ts), so the files API stays the one owner of what a write,
// read, list or delete does on a block or a shared volume, and every gate it
// has (scopes, suspension, credits and spend limits, volume and org quotas,
// rate and transfer limits, audit) holds for S3 unchanged. Only a multipart
// upload's parts live elsewhere until it completes (vol/s3Multipart.ts).
//
// docs/internal/volume-s3-api.md has the op-by-op mapping and what is left out.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { authenticateApiKeyPrefix, type AuthCtx } from '../auth';
import { db } from '../db/client';
import { apiKeys } from '../db/schema';
import { internalRequest } from '../internalRequest';
import { SigV4BodyError, credentialKey, parseSigV4, signingKeyIfValid, verifiedBody, type SigV4Request } from '../sigv4';
import { orgWriteDecision } from '../writeLimit';
import { scopeAllows } from '../scopes';
import { orgVolumesEnabled, volumesAvailable } from '../config';
import { getOrgSuspension } from '../orgSuspension';
import { isOverLimit } from '../spendLimits';
import { isUserOverLimit } from '../userSpendLimits';
import { creditGateBlockReason } from '../billingGate';
import { resolveVolume } from '../vol/service';
import { isSharedfs } from '../vol/sharedfs';
import { SINGLE_PUT_MAX_BYTES } from '../vol/limits';
import { MAX_REQUEST_BODY_BYTES } from '../limits';
import { keyCmp, LIST_CALLS_MAX, listKeys, type DirEntry, type Lister } from '../vol/s3Listing';
import {
  BLOCK, MAX_PARTS, PartTooLarge, StagingUnavailable, createUpload, dropUpload, openUploads, partInfos, partStream, putPart, uploadMeta, validUploadId,
  type PartInfo,
} from '../vol/s3Multipart';

export const VOLUME_S3_PATH = '/v1/s3';
const NS = 'http://s3.amazonaws.com/doc/2006-03-01/';
const BUCKET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const MAX_KEY_BYTES = 4096;
const XML_BODY_MAX = 2 << 20;
const EMPTY_MD5 = 'd41d8cd98f00b204e9800998ecf8427e';
/** Block uploads in flight while a big file is written through a block volume's upload plan. */
const BLOCK_PUTS_IN_FLIGHT = 8;
/** Sources (staged parts) read at once while a big file is written through an upload plan. */
const SEGMENTS_IN_FLIGHT = 4;
/** A slow answer (a completed multipart upload, a big copy) starts its 200 after this, then keeps the connection alive. */
const SLOW_ANSWER_AFTER_MS = 2_000;
const KEEPALIVE_MS = 10_000;

type Dispatch = (req: Request) => Response | Promise<Response>;

// ── credentials ─────────────────────────────────────────────────────────────

/**
 * The S3 secret of an API key: an HMAC, under the control plane's own
 * secret, of the key's prefix and stored hash. Only the control plane can
 * make it, a database read alone does not give it, and it changes with nothing
 * but the key.
 */
export function volumeS3Secret(key: { prefix: string; hash: string }): string {
  return createHmac('sha256', credentialKey('platinum/volume-s3/v1')).update(`${key.prefix}\n${key.hash}`).digest('hex');
}

/** The S3 credential an API key acts as, or null when the key is not live. */
export async function volumeS3Credential(apiKeyId: string): Promise<{ access_key_id: string; secret_access_key: string } | null> {
  const [k] = await db.select({ prefix: apiKeys.prefix, hash: apiKeys.hash }).from(apiKeys)
    .where(and(eq(apiKeys.id, apiKeyId), isNull(apiKeys.revokedAt))).limit(1);
  return k ? { access_key_id: k.prefix, secret_access_key: volumeS3Secret(k) } : null;
}

// ── errors and XML ──────────────────────────────────────────────────────────

class S3Err extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly headers: Record<string, string> = {}) { super(message); }
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** A character reference names a Unicode scalar value, or the document is MalformedXML (never a RangeError's 500). */
function codePoint(ref: string): string {
  const n = ref[1] === 'x' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
  if (!(n <= 0x10ffff) || (n >= 0xd800 && n <= 0xdfff)) throw new S3Err(400, 'MalformedXML', `&${ref}; is not a character`);
  return String.fromCodePoint(n);
}
const unesc = (s: string) => s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_, e: string) =>
  e === 'amp' ? '&' : e === 'lt' ? '<' : e === 'gt' ? '>' : e === 'quot' ? '"' : e === 'apos' ? "'" : codePoint(e));
const el = (tag: string, v: string | number | boolean) => `<${tag}>${esc(String(v))}</${tag}>`;
const xmlDoc = (body: string) => `<?xml version="1.0" encoding="UTF-8"?>\n${body}`;
const CTRL_ESC: Record<string, string> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };
/** A value for a log line: a key is the client's, and a control character in it must not start a line (or a terminal sequence) of its own. */
const logSafe = (v: unknown) => String(v).replace(/[\x00-\x1f\x7f-\x9f]/g, (c) => CTRL_ESC[c] ?? `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
const iso = (ms: number) => new Date(ms > 0 ? ms : 0).toISOString();
const httpDate = (ms: number) => new Date(ms > 0 ? ms : 0).toUTCString();
const quoted = (etag: string) => `"${etag}"`;
const unquoted = (etag: string) => etag.trim().replace(/^W\//, '').replace(/^"|"$/g, '');

function errorXml(e: S3Err, resource: string, rid: string): string {
  return xmlDoc(`<Error>${el('Code', e.code)}${el('Message', e.message)}${el('Resource', resource)}${el('RequestId', rid)}</Error>`);
}

function xmlResponse(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { 'content-type': 'application/xml', ...headers } });
}

/** A files-API refusal as the S3 error a client expects. */
async function fromApi(res: Response, what: 'key' | 'bucket' | 'upload' = 'key'): Promise<S3Err> {
  let b: any = {};
  try { b = await res.json(); } catch { /* not JSON */ }
  const code = String(b?.code ?? ''), msg = String(b?.error ?? `the volume API answered ${res.status}`);
  const retry = res.headers.get('retry-after');
  const later: Record<string, string> = retry ? { 'retry-after': retry } : {};
  switch (res.status) {
    case 400: return new S3Err(400, 'InvalidArgument', msg);
    case 401: return new S3Err(403, 'AccessDenied', 'access denied');
    case 402: return new S3Err(403, 'AccessDenied', msg);
    case 403: return new S3Err(403, code === 'quota_exceeded' ? 'QuotaExceeded' : 'AccessDenied', msg);
    case 404:
      if (code === 'volume_not_found' || code === 'not_found' || what === 'bucket') return new S3Err(404, 'NoSuchBucket', 'the bucket (volume) does not exist');
      return new S3Err(404, 'NoSuchKey', 'the key does not exist');
    case 409:
      if (code === 'volume_exists') return new S3Err(409, 'BucketAlreadyOwnedByYou', msg);
      if (code === 'path_exists') return new S3Err(412, 'PreconditionFailed', msg);
      return new S3Err(409, 'InvalidRequest', msg);
    case 410: return new S3Err(403, 'AccessDenied', msg);
    case 412: return new S3Err(412, 'PreconditionFailed', msg);
    case 413: return new S3Err(400, code === 'file_too_large' ? 'EntityTooLarge' : 'EntityTooLarge', msg);
    case 416: return new S3Err(416, 'InvalidRange', msg);
    case 422: return new S3Err(501, 'NotImplemented', msg);
    case 429: return new S3Err(503, 'SlowDown', msg, later);
    case 503: return new S3Err(503, 'ServiceUnavailable', msg, later);
    default: return new S3Err(500, 'InternalError', msg);
  }
}

// ── the request ─────────────────────────────────────────────────────────────

type Target = { bucket: string; key: string };

/** Whether `host` (a Host header, port and all) is the S3 host, s3.<domain>, where every path is /<bucket>/<key>. Pure. */
export function isS3Host(host: string): boolean {
  return /^s3\.[^.]/.test(host.toLowerCase().replace(/:\d+$/, ''));
}

/** The bucket and key of an S3 request, or null when the request is not one. */
function s3Target(req: Request): Target | null {
  const url = new URL(req.url);
  let path: string;
  if (isS3Host(req.headers.get('host') ?? url.host)) path = url.pathname;
  else if (url.pathname === VOLUME_S3_PATH || url.pathname.startsWith(`${VOLUME_S3_PATH}/`)) path = url.pathname.slice(VOLUME_S3_PATH.length) || '/';
  else return null;
  const rest = path.replace(/^\//, '');
  const i = rest.indexOf('/');
  try {
    return { bucket: decodeURIComponent(i < 0 ? rest : rest.slice(0, i)), key: i < 0 ? '' : decodeURIComponent(rest.slice(i + 1)) };
  } catch {
    return { bucket: '\0', key: '' };
  }
}

type Ctx = {
  req: Request; q: URLSearchParams; auth: AuthCtx; dispatch: Dispatch; sig: SigV4Request; signingKey: Buffer;
  bucket: string; key: string; rid: string; fwd: Headers;
};

/** The client's own headers an audit row reads (its address, its agent), carried onto each internal request. */
const FORWARDED = ['x-pt-peer-ip', 'x-forwarded-for', 'x-real-ip', 'cf-connecting-ip', 'user-agent'];

/** One files-API request for this S3 call, on `bucket` (default: the call's own). */
function api(ctx: Ctx, method: string, sub: string, query: Record<string, string | number | undefined> = {}, init: { headers?: Record<string, string>; body?: ReadableStream<Uint8Array> | Uint8Array | string | null; json?: unknown; bucket?: string } = {}): Promise<Response> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined) qs.set(k, String(v));
  const headers = new Headers(ctx.fwd);
  for (const [k, v] of Object.entries(init.headers ?? {})) headers.set(k, v);
  let body = init.body ?? null;
  if (init.json !== undefined) { body = JSON.stringify(init.json); headers.set('content-type', 'application/json'); }
  const bucket = init.bucket ?? ctx.bucket;
  const path = `/v1/volumes${bucket ? `/${encodeURIComponent(bucket)}` : ''}${sub}${qs.size ? `?${qs}` : ''}`;
  return Promise.resolve(ctx.dispatch(internalRequest(path, { method, headers, body }, ctx.auth)));
}

async function apiJson(ctx: Ctx, method: string, sub: string, query: Record<string, string | number | undefined> = {}, init: Parameters<typeof api>[4] = {}, what: 'key' | 'bucket' = 'key'): Promise<any> {
  const res = await api(ctx, method, sub, query, init);
  if (!res.ok) throw await fromApi(res, what);
  return res.status === 204 ? {} : res.json();
}

/** A key as a volume path ("/a/b"), refusing what a path cannot spell back exactly. */
function objectPath(key: string): { path: string; folder: boolean } {
  const folder = key.endsWith('/');
  const body = folder ? key.slice(0, -1) : key;
  if (!body) throw new S3Err(400, 'InvalidArgument', 'the key is empty');
  if (Buffer.byteLength(key) > MAX_KEY_BYTES) throw new S3Err(400, 'KeyTooLongError', `a key is at most ${MAX_KEY_BYTES} bytes`);
  for (const seg of body.split('/')) {
    if (seg === '' || seg === '.' || seg === '..' || seg.includes('\0') || Buffer.byteLength(seg) > 255) {
      throw new S3Err(400, 'InvalidArgument', 'a key is a file path: no empty, "." or ".." segments, each at most 255 bytes');
    }
  }
  return { path: `/${body}`, folder };
}

/** A bucket is never versioned: the one version a key has is `null`; any other id names nothing. */
function versionOk(v: string | null): void {
  if (v !== null && v !== 'null') throw new S3Err(400, 'InvalidArgument', 'Invalid version id specified');
}

function bucketOk(b: string): void {
  if (!BUCKET_RE.test(b)) throw new S3Err(404, 'NoSuchBucket', 'the bucket (volume) does not exist');
}

const SUBRESOURCES_SERVED = new Set([
  'list-type', 'prefix', 'delimiter', 'continuation-token', 'start-after', 'max-keys', 'encoding-type', 'fetch-owner', 'marker',
  'uploads', 'uploadId', 'partNumber', 'part-number-marker', 'max-parts', 'max-uploads', 'key-marker', 'upload-id-marker',
  'delete', 'location', 'versioning', 'x-id', 'versionId',
  'response-content-type', 'response-content-disposition', 'response-content-encoding', 'response-content-language',
  'response-cache-control', 'response-expires',
  'X-Amz-Algorithm', 'X-Amz-Credential', 'X-Amz-Date', 'X-Amz-Expires', 'X-Amz-SignedHeaders', 'X-Amz-Signature', 'X-Amz-Security-Token',
]);

/** Hono middleware: an S3 request is answered here; any other passes on. */
export function volumeS3Front(dispatch: Dispatch) {
  return async (c: any, next: () => Promise<void>) => {
    const t = s3Target(c.req.raw);
    if (!t) return next();
    const res = await serve(c.req.raw, t, dispatch, (auth) => c.set('auth', auth));
    // Errors, listings and 304s too: nothing the S3 front answers is a page.
    for (const [k, v] of Object.entries(S3_RESPONSE_GUARD)) res.headers.set(k, v);
    return res;
  };
}

async function serve(req: Request, t: Target, dispatch: Dispatch, seen: (a: AuthCtx) => void): Promise<Response> {
  const rid = randomBytes(8).toString('hex').toUpperCase();
  const url = new URL(req.url);
  const resource = `/${t.bucket}${t.key ? `/${t.key}` : ''}`;
  const fail = (e: S3Err) => req.method === 'HEAD'
    ? new Response(null, { status: e.status, headers: { 'x-amz-request-id': rid, ...e.headers } })
    : xmlResponse(errorXml(e, resource, rid), e.status, { 'x-amz-request-id': rid, ...e.headers });
  try {
    const sig = parseSigV4(req, { presign: true, streaming: true });
    if (!sig) throw new S3Err(403, 'AccessDenied', 'the request is not signed with AWS Signature Version 4, or its signature has expired');
    const write = req.method !== 'GET' && req.method !== 'HEAD';
    let signingKey: Buffer | null = null;
    const auth = await authenticateApiKeyPrefix(sig.accessKeyId, write, req, (k) => (signingKey = signingKeyIfValid(sig, volumeS3Secret(k))) !== null);
    if (!auth || !signingKey || auth.role !== 'org') {
      throw new S3Err(403, 'SignatureDoesNotMatch', 'the signature does not match, or the access key is not a live API key; make credentials with POST /v1/volumes/s3-credentials');
    }
    seen(auth);
    for (const k of url.searchParams.keys()) if (!SUBRESOURCES_SERVED.has(k)) throw new S3Err(501, 'NotImplemented', `?${k} is not served by the volume S3 API`);
    const q = url.searchParams;
    versionOk(q.get('versionId'));
    const fwd = new Headers();
    for (const h of FORWARDED) { const v = req.headers.get(h); if (v !== null) fwd.set(h, v); }
    const ctx: Ctx = { req, q, auth, dispatch, sig, signingKey, bucket: t.bucket, key: t.key, rid, fwd };
    // One S3 call is one write against the org's mutation budget, however many
    // files-API requests it takes (those are exempt: server.ts), but for
    // DeleteObjects, which charges each key it deletes. A part's bytes are
    // exempt, as a block upload's are; a copied part (UploadPartCopy) is a
    // server-side copy and is charged.
    const partUpload = req.method === 'PUT' && q.has('uploadId') && !req.headers.has('x-amz-copy-source');
    if (write && !partUpload) {
      const d = orgWriteDecision(auth.orgId, req.method, '/v1/volumes');
      if (!d.ok) throw new S3Err(503, 'SlowDown', `too many write requests for this org (${d.ratePerS}/s sustained); retry shortly`, { 'retry-after': String(d.retryAfterS) });
    }
    const res = await route(ctx);
    res.headers.set('x-amz-request-id', rid);
    return res;
  } catch (e) {
    if (e instanceof S3Err) return fail(e);
    if (e instanceof SigV4BodyError) return fail(new S3Err(400, e.code, e.message));
    if (e instanceof StagingUnavailable) return fail(new S3Err(503, 'ServiceUnavailable', e.message));
    if (e instanceof PartTooLarge) return fail(new S3Err(400, 'EntityTooLarge', e.message));
    console.warn(`[volume-s3] ${logSafe(req.method)} ${logSafe(resource.slice(0, 200))}: ${logSafe((e as any)?.message ?? e)}`);
    return fail(new S3Err(500, 'InternalError', 'internal error'));
  }
}

function route(ctx: Ctx): Promise<Response> {
  const { req, q, bucket, key } = ctx;
  const m = req.method;
  if (!bucket) {
    if (m === 'GET') return listBuckets(ctx);
    throw new S3Err(405, 'MethodNotAllowed', 'only GET is served at the root');
  }
  bucketOk(bucket);
  if (!key) {
    if (m === 'GET') {
      if (q.has('location')) return bucketLocation(ctx);
      if (q.has('versioning')) return Promise.resolve(xmlResponse(xmlDoc(`<VersioningConfiguration xmlns="${NS}"/>`)));
      if (q.has('uploads')) return listUploads(ctx);
      return listObjects(ctx, q.get('list-type') === '2');
    }
    if (m === 'HEAD') return headBucket(ctx);
    if (m === 'PUT') return createBucket(ctx);
    if (m === 'DELETE') return deleteBucket(ctx);
    if (m === 'POST' && q.has('delete')) return deleteObjects(ctx);
    throw new S3Err(405, 'MethodNotAllowed', `${m} is not served on a bucket`);
  }
  if (m === 'GET' || m === 'HEAD') return q.has('uploadId') ? listParts(ctx) : getObject(ctx, m === 'HEAD');
  if (m === 'PUT') {
    if (q.has('uploadId') || q.has('partNumber')) return uploadPart(ctx);
    if (req.headers.has('x-amz-copy-source')) return copyObject(ctx);
    return putObject(ctx);
  }
  if (m === 'DELETE') return q.has('uploadId') ? abortUpload(ctx) : deleteObject(ctx);
  if (m === 'POST') {
    if (q.has('uploads')) return createMultipart(ctx);
    if (q.has('uploadId')) return completeMultipart(ctx);
  }
  throw new S3Err(405, 'MethodNotAllowed', `${m} is not served on an object`);
}

/** The request body, with its signature's digest checked (read whole: small XML only). */
async function smallBody(ctx: Ctx): Promise<string> {
  const { body } = verifiedBody(ctx.req, ctx.sig, ctx.signingKey);
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > XML_BODY_MAX) { await reader.cancel().catch(() => {}); throw new S3Err(400, 'MalformedXML', 'the request body is too large'); }
    parts.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(parts));
}

/**
 * The verified body of a write, and what went wrong with it: a stream that
 * failed its digest errors the write it feeds, and the S3 answer must name the
 * digest, not the write's failure.
 */
function watchedBody(ctx: Ctx): { body: ReadableStream<Uint8Array>; length: number | null; failure: () => unknown } {
  const v = verifiedBody(ctx.req, ctx.sig, ctx.signingKey);
  let failed: unknown = null;
  const reader = v.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      try {
        const r = await reader.read();
        if (r.done) c.close(); else c.enqueue(r.value);
      } catch (e) { failed = e; c.error(e); }
    },
    cancel(r) { return reader.cancel(r); },
  });
  return { body, length: v.length, failure: () => failed };
}

function bodyFailure(e: unknown): S3Err | null {
  return e instanceof SigV4BodyError ? new S3Err(400, e.code, e.message) : null;
}

// ── buckets ─────────────────────────────────────────────────────────────────

async function listBuckets(ctx: Ctx): Promise<Response> {
  const rows: Array<{ name: string; created_at: string }> = [];
  let before: string | undefined;
  for (let i = 0; i < 50; i++) {
    const page = await apiJson({ ...ctx, bucket: '' }, 'GET', '', { limit: 200, before });
    rows.push(...page.volumes);
    if (!page.next_cursor) break;
    before = page.next_cursor;
  }
  rows.sort((a, b) => keyCmp(a.name, b.name));
  const owner = `<Owner>${el('ID', ctx.auth.orgId)}${el('DisplayName', ctx.auth.orgId)}</Owner>`;
  const buckets = rows.map((v) => `<Bucket>${el('Name', v.name)}${el('CreationDate', new Date(v.created_at).toISOString())}</Bucket>`).join('');
  return xmlResponse(xmlDoc(`<ListAllMyBucketsResult xmlns="${NS}">${owner}<Buckets>${buckets}</Buckets></ListAllMyBucketsResult>`));
}

/** The volume's root listed (one entry): it exists and the key may read it. */
async function rootPeek(ctx: Ctx): Promise<{ entries: unknown[] }> {
  return apiJson(ctx, 'GET', '/files', { path: '/', limit: 1 }, {}, 'bucket');
}

async function headBucket(ctx: Ctx): Promise<Response> {
  await rootPeek(ctx);
  return new Response(null, { status: 200 });
}

async function bucketLocation(ctx: Ctx): Promise<Response> {
  await rootPeek(ctx);
  return xmlResponse(xmlDoc(`<LocationConstraint xmlns="${NS}"></LocationConstraint>`));
}

/** A volume of the type a create that names none gets (vol/sharedfs.ts createFsType). */
async function createBucket(ctx: Ctx): Promise<Response> {
  const res = await api({ ...ctx, bucket: '' }, 'POST', '', {}, { json: { name: ctx.bucket } });
  if (!res.ok) {
    const e = await fromApi(res, 'bucket');
    if (e.code === 'InvalidArgument') throw new S3Err(400, 'InvalidBucketName', e.message);
    if (e.code === 'QuotaExceeded') throw new S3Err(400, 'TooManyBuckets', e.message);
    throw e;
  }
  return new Response(null, { status: 200, headers: { location: `/${ctx.bucket}` } });
}

/**
 * Anything but folders anywhere in the volume (a file, a symlink): what S3
 * would call a non-empty bucket. A volume LIST_CALLS_MAX folder listings do
 * not prove empty counts as holding something.
 */
async function holdsAnything(ctx: Ctx): Promise<boolean> {
  await rootPeek(ctx);
  const l = volumeLister(ctx, undefined);
  const dirs = [''];
  let calls = 0;
  while (dirs.length) {
    const dir = dirs.pop()!;
    let after: string | undefined;
    for (;;) {
      if (++calls > LIST_CALLS_MAX) return true;
      const page = await l.list(dir, after, 1000);
      for (const e of page.entries) {
        if (e.type !== 'dir') return true;
        dirs.push(`${dir}${e.name}/`);
      }
      if (!page.more || !page.entries.length) break;
      after = page.entries[page.entries.length - 1]!.name;
    }
  }
  return false;
}

/**
 * Only a volume with no files: S3 deletes a bucket with nothing in it, never
 * its contents. Empty folders are not S3 objects and go with the volume.
 */
async function deleteBucket(ctx: Ctx): Promise<Response> {
  if (await holdsAnything(ctx)) {
    throw new S3Err(409, 'BucketNotEmpty', `the bucket (volume) is not empty, or has more folders than ${LIST_CALLS_MAX} listings read; delete its files first, or delete the volume with DELETE /v1/volumes/:volume`);
  }
  const vol = await resolveVolume(ctx.auth.orgId, ctx.bucket);
  const res = await api(ctx, 'DELETE', '');
  if (!res.ok) {
    const e = await fromApi(res, 'bucket');
    throw e.code === 'InvalidRequest' ? new S3Err(409, 'OperationAborted', 'the volume is mounted by a sandbox; detach it first') : e;
  }
  if (vol) {
    for (const u of await openUploads(vol.orgId, vol.id).catch(() => [])) await dropUpload(vol.orgId, vol.id, u.id).catch(() => {});
  }
  return new Response(null, { status: 204 });
}

// ── listing ─────────────────────────────────────────────────────────────────

/** The volume, read as of one commit (a block volume) or stamp (a shared one), pinned by the first answer. */
function volumeLister(ctx: Ctx, at: string | undefined): Lister & { at(): string | undefined } {
  const pin = (b: any) => { if (at === undefined) at = b.commit_id ?? b.stamp ?? undefined; };
  return {
    at: () => at,
    async list(dir, after, limit) {
      const res = await api(ctx, 'GET', '/files', { path: `/${dir.replace(/\/$/, '')}`, limit, at, after });
      if (!res.ok) {
        const e = await fromApi(res, 'key');
        if (e.code === 'NoSuchKey' || (e.status === 409)) return { entries: [], more: false };
        throw e;
      }
      const b: any = await res.json();
      pin(b);
      const entries: DirEntry[] = (b.entries ?? []).map((e: any) => ({
        name: String(e.path).slice(String(e.path).lastIndexOf('/') + 1), type: String(e.type), size: Number(e.size ?? 0), mtime: Number(e.mtime ?? 0),
      }));
      return { entries, more: !!b.next_cursor };
    },
    async isDir(path) {
      const res = await api(ctx, 'GET', '/files/stat', { path: `/${path}`, at });
      if (!res.ok) {
        const e = await fromApi(res, 'key');
        if (e.code === 'NoSuchKey' || e.status === 409) return false;
        throw e;
      }
      const b: any = await res.json();
      pin(b);
      return b.type === 'dir';
    },
  };
}

const encodeToken = (k: string, at: string | undefined) => Buffer.from(JSON.stringify({ k, a: at ?? null })).toString('base64url');
function decodeToken(t: string): { k: string; a: string | undefined } {
  try {
    const v = JSON.parse(Buffer.from(t, 'base64url').toString('utf8'));
    if (typeof v?.k !== 'string' || (v.a !== null && typeof v.a !== 'string')) throw new Error();
    return { k: v.k, a: v.a ?? undefined };
  } catch {
    throw new S3Err(400, 'InvalidArgument', 'the continuation token is not one this listing gave');
  }
}

async function listObjects(ctx: Ctx, v2: boolean): Promise<Response> {
  const q = ctx.q;
  const prefix = q.get('prefix') ?? '';
  const delim = q.get('delimiter') ?? '';
  if (delim && delim !== '/') throw new S3Err(501, 'NotImplemented', 'the only delimiter served is "/"');
  const maxRaw = q.get('max-keys');
  const max = maxRaw === null ? 1000 : Number(maxRaw);
  if (!Number.isInteger(max) || max < 0) throw new S3Err(400, 'InvalidArgument', 'max-keys must be a non-negative integer');
  const urlEnc = q.get('encoding-type') === 'url';
  const token = v2 ? q.get('continuation-token') : null;
  const resume = token ? decodeToken(token) : null;
  const after = resume?.k ?? (v2 ? q.get('start-after') : q.get('marker')) ?? undefined;
  // A missing folder lists as nothing; a missing bucket throws NoSuchBucket.
  const lister = volumeLister(ctx, resume?.a);
  const page = await listKeys(lister, { prefix, delimiter: delim === '/', after: after || undefined, max: Math.min(max, 1000) });
  const enc = (s: string) => (urlEnc ? encodeURIComponent(s).replace(/%2F/g, '/') : s);
  let out = `<ListBucketResult xmlns="${NS}">${el('Name', ctx.bucket)}${el('Prefix', enc(prefix))}`;
  if (v2) {
    out += el('KeyCount', page.items.length);
    if (token) out += el('ContinuationToken', token);
    if (q.has('start-after')) out += el('StartAfter', enc(q.get('start-after')!));
  } else {
    out += el('Marker', enc(q.get('marker') ?? ''));
  }
  out += el('MaxKeys', max);
  if (delim) out += el('Delimiter', enc(delim));
  if (urlEnc) out += el('EncodingType', 'url');
  out += el('IsTruncated', page.truncated);
  // Where the next page starts: the last key given, or (a page that read its
  // folder-listing bound first) the position its walk reached.
  if (page.truncated && page.next !== undefined) out += v2 ? el('NextContinuationToken', encodeToken(page.next, lister.at())) : el('NextMarker', enc(page.next));
  for (const it of page.items) {
    if (!it.entry) continue;
    out += `<Contents>${el('Key', enc(it.key))}${el('LastModified', iso(it.entry.mtime))}${el('Size', it.entry.size)}${el('StorageClass', 'STANDARD')}</Contents>`;
  }
  for (const it of page.items) if (!it.entry) out += `<CommonPrefixes>${el('Prefix', enc(it.key))}</CommonPrefixes>`;
  return xmlResponse(xmlDoc(`${out}</ListBucketResult>`));
}

// ── objects ─────────────────────────────────────────────────────────────────

type Stat = { type: string; size: number; mtime: number; version: string; at: string | undefined };

async function statObject(ctx: Ctx, path: string, bucket = ctx.bucket): Promise<Stat> {
  const b = await apiJson({ ...ctx, bucket }, 'GET', '/files/stat', { path });
  return { type: String(b.type), size: Number(b.size ?? 0), mtime: Number(b.mtime ?? 0), version: String(b.version ?? b.commit_id ?? ''), at: b.commit_id ?? b.stamp ?? undefined };
}

/** A key's file (or, for a key ending in "/", its folder), or NoSuchKey. */
async function objectAt(ctx: Ctx, key: string, bucket = ctx.bucket): Promise<{ path: string; folder: boolean; st: Stat }> {
  const { path, folder } = objectPath(key);
  const st = await statObject(ctx, path, bucket);
  if (folder ? st.type !== 'dir' : st.type !== 'file') throw new S3Err(404, 'NoSuchKey', 'the key does not exist');
  return { path, folder, st };
}

const etagOf = (o: { folder: boolean; st: Stat }) => quoted(o.folder ? EMPTY_MD5 : o.st.version);

function contentType(key: string, folder: boolean): string {
  if (folder) return 'application/x-directory';
  const t = Bun.file(key.slice(key.lastIndexOf('/') + 1) || 'x').type;
  return t || 'application/octet-stream';
}

/** If-Match / If-None-Match / If-(Un)Modified-Since against the object, as S3 reads them. */
function preconditions(req: Request, etag: string, mtime: number): Response | null {
  const h = req.headers;
  const tags = (v: string) => v.split(',').map(unquoted);
  const im = h.get('if-match'), inm = h.get('if-none-match'), ims = h.get('if-modified-since'), ius = h.get('if-unmodified-since');
  const sec = Math.floor(mtime / 1000) * 1000;
  if (im !== null && !tags(im).some((t) => t === '*' || t === unquoted(etag))) throw new S3Err(412, 'PreconditionFailed', 'If-Match does not match');
  if (im === null && ius !== null && !Number.isNaN(Date.parse(ius)) && sec > Date.parse(ius)) throw new S3Err(412, 'PreconditionFailed', 'modified since If-Unmodified-Since');
  if (inm !== null && tags(inm).some((t) => t === '*' || t === unquoted(etag))) return new Response(null, { status: 304, headers: { etag } });
  if (inm === null && ims !== null && !Number.isNaN(Date.parse(ims)) && sec <= Date.parse(ims)) return new Response(null, { status: 304, headers: { etag } });
  return null;
}

/** One satisfiable byte range of `size` bytes, null for the whole object; a range past the end is InvalidRange. */
function byteRange(raw: string | null, size: number): { start: number; end: number } | null {
  const m = raw ? /^bytes=(\d*)-(\d*)$/.exec(raw.trim()) : null;
  if (!m || (m[1] === '' && m[2] === '')) return null;
  const bad = () => new S3Err(416, 'InvalidRange', 'the requested range is not satisfiable', { 'content-range': `bytes */${size}` });
  if (m[1] === '') {
    const n = Number(m[2]);
    if (n === 0 || size === 0) throw bad();
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (m[2] !== '' && Number(m[2]) < start) return null;
  if (start >= size) throw bad();
  return { start, end };
}

// An object is never a page. The S3 API answers on the API's own origin
// (/v1/s3 on api.<domain>, and on the dashboard's origin through its /v1
// rewrite), whose session cookie a browser sends with every request. A key
// ending in .html (or a presigned URL with response-content-type=text/html)
// was served as text/html there, so a tenant's script ran as whoever opened
// the link: same-origin to /v1, with that user's session. Every S3 answer
// therefore carries a CSP sandbox (no script, an opaque origin), and an
// object whose type is not on the passive list below is an attachment
// whatever the request asked for.
export const S3_RESPONSE_GUARD: Readonly<Record<string, string>> = {
  'content-security-policy': "default-src 'none'; sandbox",
  'x-content-type-options': 'nosniff',
};
const PASSIVE_TYPE = /^(?:image\/(?:png|jpeg|gif|webp|avif|bmp|tiff|x-icon|vnd\.microsoft\.icon|heic|heif)|audio\/[\w.+-]+|video\/[\w.+-]+|font\/[\w.+-]+|text\/(?:plain|csv|tab-separated-values)|application\/(?:octet-stream|json|x-ndjson|pdf|zip|gzip|x-gzip|x-tar|zstd|x-bzip2|x-xz|x-7z-compressed|wasm|x-directory|vnd\.apache\.parquet))$/;

/** Whether a browser would only display or download this type, never run it. Pure. */
export function passiveContentType(t: string | undefined): boolean {
  return PASSIVE_TYPE.test((t ?? '').split(';')[0]!.trim().toLowerCase());
}

/** The object headers with a non-passive type made an attachment. Pure; mutates and returns `h`. */
export function guardObjectHeaders(h: Record<string, string>): Record<string, string> {
  Object.assign(h, S3_RESPONSE_GUARD);
  if (!passiveContentType(h['content-type'])) {
    const asked = h['content-disposition'];
    h['content-disposition'] = asked && /^\s*attachment\b/i.test(asked) ? asked : 'attachment';
  }
  return h;
}

const RESPONSE_OVERRIDES: Array<[string, string]> = [
  ['response-content-type', 'content-type'], ['response-content-disposition', 'content-disposition'],
  ['response-content-encoding', 'content-encoding'], ['response-content-language', 'content-language'],
  ['response-cache-control', 'cache-control'], ['response-expires', 'expires'],
];

async function getObject(ctx: Ctx, head: boolean): Promise<Response> {
  const o = await objectAt(ctx, ctx.key);
  const etag = etagOf(o);
  const headers: Record<string, string> = {
    etag, 'last-modified': httpDate(o.st.mtime), 'content-type': contentType(ctx.key, o.folder), 'accept-ranges': 'bytes',
  };
  for (const [qk, hk] of RESPONSE_OVERRIDES) { const v = ctx.q.get(qk); if (v !== null) headers[hk] = v; }
  guardObjectHeaders(headers);
  const not = preconditions(ctx.req, etag, o.st.mtime);
  if (not) return not;
  const size = o.folder ? 0 : o.st.size;
  const range = o.folder ? null : byteRange(ctx.req.headers.get('range'), size);
  const len = range ? range.end - range.start + 1 : size;
  headers['content-length'] = String(len);
  if (range) headers['content-range'] = `bytes ${range.start}-${range.end}/${size}`;
  if (head || o.folder || len === 0) return new Response(head ? null : '', { status: range ? 206 : 200, headers });
  const res = await api(ctx, 'GET', '/files/content', { path: o.path, at: o.st.at }, range ? { headers: { range: `bytes=${range.start}-${range.end}` } } : {});
  if (!res.ok) throw await fromApi(res);
  return new Response(res.body, { status: range ? 206 : 200, headers });
}

async function putObject(ctx: Ctx): Promise<Response> {
  const { path, folder } = objectPath(ctx.key);
  const w = watchedBody(ctx);
  if (w.length === null) throw new S3Err(411, 'MissingContentLength', 'a PUT needs a Content-Length');
  if (folder) {
    if (w.length > 0) throw new S3Err(400, 'InvalidRequest', 'a key ending in "/" is a folder: it holds no bytes');
    await w.body.cancel().catch(() => {});
    await apiJson(ctx, 'POST', '/files/folder', {}, { json: { path } });
    return new Response(null, { status: 200, headers: { etag: quoted(EMPTY_MD5) } });
  }
  const headers: Record<string, string> = { 'content-length': String(w.length), 'content-type': 'application/octet-stream' };
  const im = ctx.req.headers.get('if-match');
  if (im !== null) headers['if-match'] = im;
  const createOnly = ctx.req.headers.get('if-none-match')?.trim() === '*';
  const res = await api(ctx, 'PUT', '/files/content', { path, overwrite: createOnly ? 'false' : 'true' }, { headers, body: w.body });
  const broken = bodyFailure(w.failure());
  if (broken) throw broken;
  if (!res.ok) throw await fromApi(res);
  const b: any = await res.json();
  return new Response(null, { status: 200, headers: { etag: quoted(String(b.version ?? b.commit_id)) } });
}

async function deleteOne(ctx: Ctx, key: string): Promise<void> {
  const { path } = objectPath(key);
  const res = await api(ctx, 'DELETE', '/files', { path });
  if (res.ok) return;
  const e = await fromApi(res);
  // Deleting what is not there succeeds, in S3; so does a folder key whose
  // folder still holds files (the files are the folder).
  if (e.code === 'NoSuchKey' || e.status === 409) return;
  throw e;
}

async function deleteObject(ctx: Ctx): Promise<Response> {
  await deleteOne(ctx, ctx.key);
  return new Response(null, { status: 204 });
}

const DELETE_MAX = 1000;
const DELETES_IN_FLIGHT = 8;

/**
 * DeleteObjects and the org's write budget. Each key is a commit and an audit
 * row, so one call used to be up to 1000 of each for a single write token
 * (20 calls/s = 20k commits/s for one org). Now every DELETE_KEYS_PER_TOKEN
 * keys draw one more org write (the call's own charge, in serve, covers the
 * first block): a 1000-key delete draws 100, so a bulk `aws s3 rm --recursive`
 * runs at ~200 keys/s sustained past the burst, 100x below the old ceiling
 * and near its old speed. A block waits for its token rather than being
 * refused: SDKs do not retry a per-key error inside a DeleteResult (boto3
 * hands it back in Errors and the object stays). Blocks take their tokens in
 * order; only keys whose block is still waiting at the deadline answer
 * SlowDown, unattempted. The answer streams (slowXml) while it waits.
 */
export const DELETE_KEYS_PER_TOKEN = 10;
let deletePaceDeadlineMs = 300_000;
export function __setDeletePaceDeadlineForTests(ms: number): void { deletePaceDeadlineMs = ms; }

async function deleteWriteToken(ctx: Ctx, deadline: number): Promise<void> {
  for (;;) {
    const d = orgWriteDecision(ctx.auth.orgId, 'DELETE', '/v1/volumes');
    if (d.ok) return;
    const step = Math.max(10, Math.ceil(1000 / Math.max(1, d.ratePerS)));
    if (Date.now() + step > deadline) throw new S3Err(503, 'SlowDown', `too many write requests for this org (${d.ratePerS}/s sustained); retry shortly`);
    await Bun.sleep(step);
  }
}

async function deleteObjects(ctx: Ctx): Promise<Response> {
  const xml = await smallBody(ctx);
  if (!/<Delete[\s>]/.test(xml)) throw new S3Err(400, 'MalformedXML', 'the body is not a <Delete> document');
  const quiet = /<Quiet>\s*true\s*<\/Quiet>/i.test(xml);
  const keys: string[] = [];
  for (const m of xml.matchAll(/<Object>([\s\S]*?)<\/Object>/g)) {
    const k = /<Key>([\s\S]*?)<\/Key>/.exec(m[1]!);
    if (!k) throw new S3Err(400, 'MalformedXML', 'an <Object> without a <Key>');
    keys.push(unesc(k[1]!));
  }
  if (!keys.length || keys.length > DELETE_MAX) throw new S3Err(400, 'MalformedXML', `a DeleteObjects names 1 to ${DELETE_MAX} keys`);
  const deadline = Date.now() + deletePaceDeadlineMs;
  const work = async (): Promise<string> => {
    const results: Array<{ key: string; err: S3Err | null }> = keys.map((key) => ({ key, err: null }));
    // Block b's gate resolves once blocks 1..b each drew their token, in order.
    const gates: Promise<void>[] = [Promise.resolve()];
    const gate = (b: number): Promise<void> => {
      while (gates.length <= b) gates.push(gates[gates.length - 1]!.then(() => deleteWriteToken(ctx, deadline)));
      return gates[b]!;
    };
    let next = 0;
    const worker = async () => {
      for (let i = next++; i < results.length; i = next++) {
        try {
          objectPath(results[i]!.key);
          await gate(Math.floor(i / DELETE_KEYS_PER_TOKEN));
          await deleteOne(ctx, results[i]!.key);
        } catch (e) {
          results[i]!.err = e instanceof S3Err ? e : new S3Err(500, 'InternalError', 'internal error');
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(DELETES_IN_FLIGHT, keys.length) }, worker));
    let out = `<DeleteResult xmlns="${NS}">`;
    for (const r of results) {
      if (r.err) out += `<Error>${el('Key', r.key)}${el('Code', r.err.code)}${el('Message', r.err.message)}</Error>`;
      else if (!quiet) out += `<Deleted>${el('Key', r.key)}</Deleted>`;
    }
    return `${out}</DeleteResult>`;
  };
  return slowXml(ctx, work());
}

// ── writing a whole file from a stream ──────────────────────────────────────

/** Exact 1 MiB blocks of a stream (the last one shorter). */
async function* blocksOf(s: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = s.getReader();
  let buf = new Uint8Array(BLOCK), n = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (let o = 0; o < value.byteLength;) {
        const take = Math.min(BLOCK - n, value.byteLength - o);
        buf.set(value.subarray(o, o + take), n);
        n += take; o += take;
        if (n === BLOCK) { yield buf; buf = new Uint8Array(BLOCK); n = 0; }
      }
    }
    if (n > 0) yield buf.slice(0, n);
  } finally {
    // Stopped early (every missing block sent, or a failure): let go of the source.
    await reader.cancel().catch(() => {});
  }
}

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/** Streams read one after another as one. */
function concat(open: Array<() => ReadableStream<Uint8Array>>): ReadableStream<Uint8Array> {
  let i = 0;
  let cur: any = null;
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      for (;;) {
        if (!cur) {
          if (i >= open.length) { c.close(); return; }
          cur = open[i++]!().getReader();
        }
        const r = await cur.read();
        if (r.done) { cur = null; continue; }
        c.enqueue(r.value);
        return;
      }
    },
    cancel(r) { return cur?.cancel(r); },
  });
}

type Segment = { open: () => ReadableStream<Uint8Array>; size: number };

/** At most `n` at once: `take()` resolves to the slot's release once one is free. */
function slots(n: number) {
  let busy = 0;
  const waiting: Array<() => void> = [];
  return {
    async take(): Promise<() => void> {
      while (busy >= n) await new Promise<void>((r) => waiting.push(r));
      busy++;
      let done = false;
      return () => { if (!done) { done = true; busy--; waiting.shift()?.(); } };
    },
  };
}

/**
 * Write the segments, in order, as the file at `path` of `bucket`, replacing
 * what is there; the file's new version. A shared volume, and a file a block
 * volume takes in one write, is one streamed PUT. A bigger file on a block
 * volume goes through its upload plan: the blocks' hashes (`blocks`, else one
 * pass over the segments), then only the blocks the store lacks, then the
 * commit. With `blocks` every segment but the last is a whole number of blocks,
 * so segments are read side by side (a staged part is one object-store read
 * each, and one stream is slow), and a segment with no missing block is not
 * read at all.
 */
async function writeWhole(ctx: Ctx, bucket: string, path: string, segments: Segment[], blocks: string[] | null): Promise<string> {
  const vol = await resolveVolume(ctx.auth.orgId, bucket);
  if (!vol) throw new S3Err(404, 'NoSuchBucket', 'the bucket (volume) does not exist');
  return writeToVolume({ ...ctx, bucket }, vol, path, segments, blocks);
}

/** writeWhole once the volume is known; `c.bucket` is the volume. */
async function writeToVolume(c: Ctx, vol: { fsType?: string | null }, path: string, segments: readonly Segment[], blocks: string[] | null): Promise<string> {
  const size = segments.reduce((n, sg) => n + sg.size, 0);
  // The sources' openers, taken once: the whole file reopened always reads
  // them, never a segment list that now holds `whole` itself (that reopened
  // itself without end and held the event loop).
  const sources = segments.map((sg) => sg.open);
  const whole = () => concat(sources);
  if (isSharedfs(vol) || size <= SINGLE_PUT_MAX_BYTES) {
    const b = await apiJson(c, 'PUT', '/files/content', { path, overwrite: 'true' }, { headers: { 'content-length': String(size), 'content-type': 'application/octet-stream' }, body: whole() });
    return String(b.version ?? b.commit_id);
  }
  let send = segments;
  if (!blocks) {
    blocks = [];
    for await (const b of blocksOf(whole())) blocks.push(sha256(b));
    send = [{ open: whole, size }];
  }
  const all = blocks;
  // A plan can be lost under us (its gateway restarted, its lease lapsed): the
  // file is planned again, and the blocks already sent are in the store, so
  // the new plan asks only for the rest.
  for (let attempt = 1; ; attempt++) {
    try {
      await sendPlan(c, path, size, send, all);
      break;
    } catch (e) {
      if (!(e instanceof PlanLost) || attempt >= PLAN_ATTEMPTS) throw e instanceof PlanLost ? e.cause : e;
      console.warn(`[volume-s3] upload plan for ${logSafe(c.bucket + path)} lost (${logSafe((e.cause as any)?.message ?? e.cause)}); planning again`);
    }
  }
  return (await statObject(c, path)).version;
}

/** writeToVolume on a stand-in files API (`dispatch`), for tests. */
export function __writeToVolumeForTests(dispatch: Dispatch, vol: { fsType?: string | null }, path: string, segments: Segment[], blocks: string[] | null): Promise<string> {
  const c = { dispatch, auth: { orgId: 'org_test', apiKeyId: null }, bucket: 'vol', fwd: new Headers() } as unknown as Ctx;
  return writeToVolume(c, vol, path, segments, blocks);
}

/** A plan the gateway no longer has: planning again picks up where it stopped. */
class PlanLost extends Error {
  constructor(readonly cause: unknown) { super('upload plan lost'); }
}
const PLAN_ATTEMPTS = 3;
const BLOCK_PUT_TRIES = 5;

/** One block, sent again on a refusal that is the gateway's moment (429, 503); a plan it no longer has is PlanLost. */
async function putBlock(c: Ctx, id: string, sha: string, b: Uint8Array): Promise<void> {
  for (let t = 1; ; t++) {
    const res = await api(c, 'PUT', `/files/upload/${id}/blocks/${sha}`, {}, { headers: { 'content-length': String(b.byteLength) }, body: b });
    if (res.ok) return;
    const e = await fromApi(res);
    if (res.status === 404 || res.status === 410) throw new PlanLost(e);
    if ((res.status !== 429 && res.status !== 503) || t >= BLOCK_PUT_TRIES) throw e;
    const wait = Number(res.headers.get('retry-after'));
    await Bun.sleep(Math.min(10, Number.isFinite(wait) && wait > 0 ? wait : t) * 1000);
  }
}

/** Plan the file, send the blocks the store lacks (segments read side by side), commit. */
async function sendPlan(c: Ctx, path: string, size: number, segments: readonly Segment[], all: string[]): Promise<void> {
  const plan = await apiJson(c, 'POST', '/files/upload', {}, { json: { overwrite: true, files: [{ path, size, blocks: all }] } });
  const missing = new Set<string>(plan.missing ?? []);
  const id = encodeURIComponent(String(plan.upload_id));
  const putSlots = slots(BLOCK_PUTS_IN_FLIGHT);
  const readSlots = slots(SEGMENTS_IN_FLIGHT);
  const claimed = new Set<string>();
  const sendSegment = async (sg: Segment, base: number) => {
    const count = Math.ceil(sg.size / BLOCK);
    const mine = all.slice(base, base + count).filter((sha) => missing.has(sha) && !claimed.has(sha));
    if (!mine.length) return;
    for (const sha of mine) claimed.add(sha);
    const want = new Set(mine);
    const sends: Promise<unknown>[] = [];
    let failed = false;
    let j = 0;
    for await (const b of blocksOf(sg.open())) {
      const sha = all[base + j]!;
      const expect = Math.min(BLOCK, size - (base + j) * BLOCK);
      j++;
      if (!want.delete(sha)) continue;
      if (b.byteLength !== expect) throw new S3Err(500, 'InternalError', 'the source does not match its declared size');
      // A free slot before the next block is read: at most BLOCK_PUTS_IN_FLIGHT blocks in memory.
      const release = await putSlots.take();
      const sent = putBlock(c, id, sha, b).finally(release);
      sent.catch(() => { failed = true; });
      sends.push(sent);
      if (!want.size || failed) break;
    }
    await Promise.all(sends);
    if (want.size) throw new S3Err(500, 'InternalError', 'the source ended before its declared size');
  };
  try {
    let base = 0;
    const work: Promise<void>[] = [];
    for (const sg of segments) {
      const at = base;
      work.push(readSlots.take().then((release) => sendSegment(sg, at).finally(release)));
      base += Math.ceil(sg.size / BLOCK);
    }
    const settled = await Promise.allSettled(work);
    const failed = settled.find((r) => r.status === 'rejected');
    if (failed) throw (failed as PromiseRejectedResult).reason;
    const res = await api(c, 'POST', `/files/upload/${id}/commit`);
    if (!res.ok) {
      const e = await fromApi(res);
      throw res.status === 404 || res.status === 410 ? new PlanLost(e) : e;
    }
  } catch (e) {
    await api(c, 'DELETE', `/files/upload/${id}`).catch(() => {});
    throw e;
  }
}

/**
 * An answer that may take minutes: a 200 is started after SLOW_ANSWER_AFTER_MS
 * and kept alive with whitespace (the edge and the server close a silent
 * connection), then ends with the result or an <Error> document, as S3 does
 * for these calls; clients read an error from a 200 here.
 */
async function slowXml(ctx: Ctx, work: Promise<string>): Promise<Response> {
  const settled = work.then((xml) => ({ xml }), (e) => ({ e }));
  const early = await Promise.race([settled, Bun.sleep(SLOW_ANSWER_AFTER_MS).then(() => null)]);
  if (early) {
    if ('e' in early) throw early.e;
    return xmlResponse(xmlDoc(early.xml));
  }
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(c) {
      c.enqueue(enc.encode('<?xml version="1.0" encoding="UTF-8"?>\n'));
      const tick = setInterval(() => { try { c.enqueue(enc.encode(' ')); } catch { /* closed */ } }, KEEPALIVE_MS);
      const r = await settled;
      clearInterval(tick);
      if ('xml' in r) c.enqueue(enc.encode(r.xml));
      else {
        const e = r.e instanceof S3Err ? r.e : bodyFailure(r.e) ?? new S3Err(500, 'InternalError', 'internal error');
        // Logged whatever it was: the client only sees it inside a 200, and may retry.
        console.warn(`[volume-s3] slow answer failed: ${e.code} ${logSafe((r.e as any)?.message ?? r.e)}`);
        c.enqueue(enc.encode(`<Error>${el('Code', e.code)}${el('Message', e.message)}${el('RequestId', ctx.rid)}</Error>`));
      }
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'application/xml' } });
}

// ── copy ────────────────────────────────────────────────────────────────────

function copySource(ctx: Ctx): { bucket: string; key: string } {
  let raw = ctx.req.headers.get('x-amz-copy-source') ?? '';
  const qi = raw.indexOf('?');
  if (qi >= 0) {
    versionOk(new URLSearchParams(raw.slice(qi + 1)).get('versionId'));
    raw = raw.slice(0, qi);
  }
  let s: string;
  try { s = decodeURIComponent(raw).replace(/^\//, ''); } catch { throw new S3Err(400, 'InvalidArgument', 'x-amz-copy-source is not a valid /bucket/key'); }
  const i = s.indexOf('/');
  if (i <= 0 || i === s.length - 1) throw new S3Err(400, 'InvalidArgument', 'x-amz-copy-source must name /bucket/key');
  const bucket = s.slice(0, i);
  bucketOk(bucket);
  return { bucket, key: s.slice(i + 1) };
}

/** The source file's bytes (a range of them) as of the version just read. */
function sourceStream(ctx: Ctx, bucket: string, path: string, st: Stat, range?: { start: number; end: number }): () => ReadableStream<Uint8Array> {
  return () => {
    const start = range?.start ?? 0, end = range?.end ?? st.size - 1;
    if (end < start) return new ReadableStream({ start(c) { c.close(); } });
    let reader: any = null;
    return new ReadableStream<Uint8Array>({
      async pull(c) {
        if (!reader) {
          const res = await api({ ...ctx, bucket }, 'GET', '/files/content', { path, at: st.at }, { headers: { range: `bytes=${start}-${end}` } });
          if (!res.ok || !res.body) { c.error(await fromApi(res)); return; }
          reader = res.body.getReader();
        }
        const r = await reader.read();
        if (r.done) c.close(); else c.enqueue(r.value);
      },
      cancel(r) { return reader?.cancel(r); },
    });
  };
}

/**
 * A CopyObject whose bytes go through this server (another volume, or a
 * shared volume, which has no copy of its own) is S3's own CopyObject: a
 * source of at most 5 GiB (larger copies are multipart, UploadPartCopy by
 * range, which every SDK does by itself), and one of the org's server-side
 * copy slots while it runs. Before, one write token started an unbounded
 * copy that kept running after its client left.
 */
export const COPY_OBJECT_MAX_BYTES = 5 * 1024 ** 3;

async function copyObject(ctx: Ctx): Promise<Response> {
  const src = copySource(ctx);
  const dst = objectPath(ctx.key);
  if (dst.folder) throw new S3Err(400, 'InvalidRequest', 'a copy must name a file key, not a folder');
  const from = await objectAt(ctx, src.key, src.bucket);
  if (from.folder) throw new S3Err(400, 'InvalidRequest', 'a copy source must be a file key, not a folder');
  const streamed = () => {
    if (from.st.size > COPY_OBJECT_MAX_BYTES) {
      throw new S3Err(400, 'InvalidRequest', `The specified copy source is larger than the maximum allowable size for a copy source: ${COPY_OBJECT_MAX_BYTES}; copy it with a multipart upload (UploadPartCopy by range)`);
    }
    const release = takePartSlot(ctx.auth.orgId, 'copy');
    return writeWhole(ctx, ctx.bucket, dst.path, [{ open: sourceStream(ctx, src.bucket, from.path, from.st), size: from.st.size }], null).finally(release);
  };
  const sameVolume = src.bucket.toLowerCase() === ctx.bucket.toLowerCase();
  // Refused before the answer starts: a too-large or over-slot copy is a plain error, not one inside a 200.
  if (!sameVolume) {
    const run = streamed();
    return slowXml(ctx, run.then((version) => `<CopyObjectResult xmlns="${NS}">${el('LastModified', iso(Date.now()))}${el('ETag', quoted(version))}</CopyObjectResult>`));
  }
  const work = (async () => {
    let version: string;
    if (from.path === dst.path) {
      version = from.st.version;   // onto itself: nothing to copy (no metadata here to replace)
    } else {
      // The volume's own copy (a block volume shares the blocks); a shared
      // volume has none (422) and is streamed.
      const res = await api(ctx, 'POST', '/files/copy', {}, { json: { src: from.path, dst: dst.path, overwrite: true } });
      if (res.ok) version = (await statObject(ctx, dst.path)).version;
      else if (res.status === 422) version = await streamed();
      else throw await fromApi(res);
    }
    return `<CopyObjectResult xmlns="${NS}">${el('LastModified', iso(Date.now()))}${el('ETag', quoted(version))}</CopyObjectResult>`;
  })();
  return slowXml(ctx, work);
}

// ── multipart ───────────────────────────────────────────────────────────────

/**
 * The volume a multipart call works on, and the gates the files API would
 * apply to a write, asked here because staging a part is not a files-API call.
 */
async function writableVolume(ctx: Ctx, opening = false) {
  const a = ctx.auth;
  if (!volumesAvailable() || !orgVolumesEnabled(a.orgId)) throw new S3Err(404, 'NoSuchBucket', 'the bucket (volume) does not exist');
  if (Array.isArray(a.scopes) && !scopeAllows(a.scopes, 'volumes', 'write')) throw new S3Err(403, 'AccessDenied', 'this API key may not write volumes');
  if (await getOrgSuspension(a.orgId)) throw new S3Err(403, 'AccessDenied', 'this organization is suspended');
  if (isOverLimit(a.orgId) || (a.userId && isUserOverLimit(a.orgId, a.userId))) throw new S3Err(403, 'AccessDenied', 'usage limit reached; raise it under Billing or wait for the period to reset');
  if (opening) {
    const why = await creditGateBlockReason(a.orgId);
    if (why) throw new S3Err(403, 'AccessDenied', why === 'insufficient_credits' ? 'insufficient credits; add credits to write to volumes' : 'this organization cannot write volumes');
  }
  const vol = await resolveVolume(a.orgId, ctx.bucket);
  if (!vol) throw new S3Err(404, 'NoSuchBucket', 'the bucket (volume) does not exist');
  return vol;
}

async function liveUpload(ctx: Ctx) {
  const vol = await writableVolume(ctx);
  const id = ctx.q.get('uploadId') ?? '';
  const meta = validUploadId(id) ? await uploadMeta(vol.orgId, vol.id, id) : null;
  if (!meta || meta.key !== ctx.key) throw new S3Err(404, 'NoSuchUpload', 'the upload does not exist: it was completed, aborted, or expired');
  return { vol, id, meta };
}

async function createMultipart(ctx: Ctx): Promise<Response> {
  const { folder } = objectPath(ctx.key);
  if (folder) throw new S3Err(400, 'InvalidRequest', 'a key ending in "/" is a folder: it holds no bytes');
  const vol = await writableVolume(ctx, true);
  const id = await createUpload(vol.orgId, vol.id, ctx.key);
  if (!id) throw new S3Err(503, 'SlowDown', 'this volume has too many multipart uploads open; complete or abort some');
  return xmlResponse(xmlDoc(`<InitiateMultipartUploadResult xmlns="${NS}">${el('Bucket', ctx.bucket)}${el('Key', ctx.key)}${el('UploadId', id)}</InitiateMultipartUploadResult>`));
}

/** S3's own largest part: a copied part (a whole source, or its range) past it is EntityTooLarge. */
export const PART_COPY_MAX_BYTES = 5 * 1024 ** 3;

/** The bytes an UploadPartCopy copies from a source of `size` bytes: the asked range, else the whole source. Pure. */
export function partCopyRange(raw: string | null, size: number): { start: number; end: number } {
  const r = (raw ? byteRange(raw, size) : null) ?? { start: 0, end: size - 1 };
  if (r.end - r.start + 1 > PART_COPY_MAX_BYTES) {
    throw new S3Err(400, 'EntityTooLarge', `a copied part is at most ${PART_COPY_MAX_BYTES} bytes; name a range of the source (x-amz-copy-source-range)`);
  }
  return r;
}

/**
 * Part writes one org may have running on this server: a body part streams
 * from its client; a copied part runs server-side to its end, whether or not
 * its client still waits. Common clients run 4 to 16 parts at once.
 */
const PARTS_IN_FLIGHT = { upload: 64, copy: 16 } as const;
const partsInFlight = new Map<string, number>();

/** A part write's slot (call the release when it ends), or SlowDown when the org has its cap running. */
export function takePartSlot(org: string, kind: keyof typeof PARTS_IN_FLIGHT): () => void {
  const k = `${kind}:${org}`;
  const n = partsInFlight.get(k) ?? 0;
  if (n >= PARTS_IN_FLIGHT[kind]) {
    throw new S3Err(503, 'SlowDown', `this organization has ${n} part ${kind === 'copy' ? 'copies' : 'uploads'} in flight; retry shortly`, { 'retry-after': '1' });
  }
  partsInFlight.set(k, n + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const m = (partsInFlight.get(k) ?? 1) - 1;
    if (m > 0) partsInFlight.set(k, m); else partsInFlight.delete(k);
  };
}

function partNumber(ctx: Ctx): number {
  const n = Number(ctx.q.get('partNumber'));
  if (!Number.isInteger(n) || n < 1 || n > MAX_PARTS) throw new S3Err(400, 'InvalidArgument', `partNumber must be 1 to ${MAX_PARTS}`);
  return n;
}

async function uploadPart(ctx: Ctx): Promise<Response> {
  const { vol, id } = await liveUpload(ctx);
  const n = partNumber(ctx);
  if (ctx.req.headers.has('x-amz-copy-source')) {
    // UploadPartCopy: the part's bytes from a file (a range of one).
    const src = copySource(ctx);
    const from = await objectAt(ctx, src.key, src.bucket);
    if (from.folder) throw new S3Err(400, 'InvalidRequest', 'a copy source must be a file key');
    const range = partCopyRange(ctx.req.headers.get('x-amz-copy-source-range'), from.st.size);
    const release = takePartSlot(vol.orgId, 'copy');
    const work = putPart(vol.orgId, vol.id, id, n, sourceStream(ctx, src.bucket, from.path, from.st, range)(), PART_COPY_MAX_BYTES)
      .then((p) => `<CopyPartResult xmlns="${NS}">${el('LastModified', iso(p.at))}${el('ETag', quoted(p.etag))}</CopyPartResult>`)
      .finally(release);
    return slowXml(ctx, work);
  }
  const w = watchedBody(ctx);
  if (w.length === null) throw new S3Err(411, 'MissingContentLength', 'a part needs a Content-Length');
  const release = takePartSlot(vol.orgId, 'upload');
  let p: PartInfo;
  try {
    // Counted here too: the ingress cap is the only other bound on a part's bytes.
    p = await putPart(vol.orgId, vol.id, id, n, w.body, MAX_REQUEST_BODY_BYTES);
  } catch (e) {
    throw bodyFailure(w.failure()) ?? e;
  } finally {
    release();
  }
  return new Response(null, { status: 200, headers: { etag: quoted(p.etag) } });
}

async function completeMultipart(ctx: Ctx): Promise<Response> {
  const { vol, id } = await liveUpload(ctx);
  const { path } = objectPath(ctx.key);
  const xml = await smallBody(ctx);
  const asked: Array<{ n: number; etag: string }> = [];
  for (const m of xml.matchAll(/<Part>([\s\S]*?)<\/Part>/g)) {
    const n = /<PartNumber>\s*(\d+)\s*<\/PartNumber>/.exec(m[1]!);
    const e = /<ETag>([\s\S]*?)<\/ETag>/.exec(m[1]!);
    if (!n || !e) throw new S3Err(400, 'MalformedXML', 'each <Part> needs a <PartNumber> and an <ETag>');
    asked.push({ n: Number(n[1]), etag: unquoted(unesc(e[1]!)) });
  }
  if (!asked.length) throw new S3Err(400, 'MalformedXML', 'a CompleteMultipartUpload names at least one part');
  for (let i = 1; i < asked.length; i++) if (asked[i]!.n <= asked[i - 1]!.n) throw new S3Err(400, 'InvalidPartOrder', 'parts must be listed in ascending order');
  const have = new Map((await partInfos(vol.orgId, vol.id, id)).map((p) => [p.n, p]));
  const parts = asked.map((a) => {
    const p = have.get(a.n);
    if (!p || p.etag !== a.etag) throw new S3Err(400, 'InvalidPart', `part ${a.n} was not uploaded with that ETag`);
    return p;
  });
  const size = parts.reduce((s, p) => s + p.size, 0);
  // The parts' own block hashes are the file's when every part but the last
  // is a whole number of blocks (every common client's part size is).
  const aligned = parts.every((p, i) => i === parts.length - 1 || p.size % BLOCK === 0);
  const blocks = aligned ? parts.flatMap((p) => p.blocks) : null;
  const work = (async () => {
    const version = await writeWhole(ctx, ctx.bucket, path, parts.map((p) => ({ open: () => partStream(vol.orgId, vol.id, id, p.n), size: p.size })), blocks);
    await dropUpload(vol.orgId, vol.id, id).catch((e) => console.warn(`[volume-s3] upload ${id} written, its parts not deleted: ${logSafe(e?.message ?? e)}`));
    return `<CompleteMultipartUploadResult xmlns="${NS}">${el('Location', `/${ctx.bucket}/${ctx.key}`)}${el('Bucket', ctx.bucket)}${el('Key', ctx.key)}${el('ETag', quoted(version))}</CompleteMultipartUploadResult>`;
  })();
  return slowXml(ctx, work);
}

async function abortUpload(ctx: Ctx): Promise<Response> {
  const { vol, id } = await liveUpload(ctx);
  await dropUpload(vol.orgId, vol.id, id);
  return new Response(null, { status: 204 });
}

async function listParts(ctx: Ctx): Promise<Response> {
  const { vol, id } = await liveUpload(ctx);
  const marker = Number(ctx.q.get('part-number-marker') ?? 0) || 0;
  const max = Math.min(1000, Math.max(1, Number(ctx.q.get('max-parts') ?? 1000) || 1000));
  const all = (await partInfos(vol.orgId, vol.id, id)).filter((p) => p.n > marker);
  const page = all.slice(0, max);
  const truncated = all.length > max;
  let out = `<ListPartsResult xmlns="${NS}">${el('Bucket', ctx.bucket)}${el('Key', ctx.key)}${el('UploadId', id)}${el('PartNumberMarker', marker)}`;
  if (page.length) out += el('NextPartNumberMarker', page[page.length - 1]!.n);
  out += `${el('MaxParts', max)}${el('IsTruncated', truncated)}`;
  for (const p of page) out += `<Part>${el('PartNumber', p.n)}${el('LastModified', iso(p.at))}${el('ETag', quoted(p.etag))}${el('Size', p.size)}</Part>`;
  return xmlResponse(xmlDoc(`${out}</ListPartsResult>`));
}

async function listUploads(ctx: Ctx): Promise<Response> {
  const vol = await writableVolume(ctx);
  const prefix = ctx.q.get('prefix') ?? '';
  const ups = (await openUploads(vol.orgId, vol.id)).filter((u) => u.meta && u.meta.key.startsWith(prefix));
  let out = `<ListMultipartUploadsResult xmlns="${NS}">${el('Bucket', ctx.bucket)}<KeyMarker></KeyMarker><UploadIdMarker></UploadIdMarker>${el('MaxUploads', 1000)}${el('IsTruncated', false)}`;
  for (const u of ups) out += `<Upload>${el('Key', u.meta!.key)}${el('UploadId', u.id)}${el('Initiated', iso(u.meta!.created))}<StorageClass>STANDARD</StorageClass></Upload>`;
  return xmlResponse(xmlDoc(`${out}</ListMultipartUploadsResult>`));
}
