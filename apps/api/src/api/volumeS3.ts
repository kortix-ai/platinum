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
import { and, eq, isNull, sql } from 'drizzle-orm';
import { authenticateApiKeyPrefix, type AuthCtx } from '../auth';
import { db } from '../db/client';
import { apiKeys, volumes } from '../db/schema';
import { internalRequest } from '../internalRequest';
import { auditAs } from '../audit';
import { SigV4BodyError, credentialKey, parseSigV4, signingKeyIfValid, verifiedBody, type SigV4Request } from '../sigv4';
import { orgS3WriteDecision } from '../writeLimit';
import { S3Err, archiveBinding, archiveRequest } from '../vol/s3Archive';
import { scopedVolumeIds } from '../volumeScope';
import { scopeAllows } from '../scopes';
import { orgVolumesEnabled, volumesAvailable } from '../config';
import { getOrgSuspension } from '../orgSuspension';
import { isOrgTombstoned } from '../orgTombstone';
import { isOverLimit } from '../spendLimits';
import { isUserOverLimit } from '../userSpendLimits';
import { creditGateBlockReason } from '../billingGate';
import { resolveVolume } from '../vol/service';
import { isSharedfs } from '../vol/sharedfs';
import { VOLUME_ID_RE, VolPathError, normalizeVolPath } from '../vol/paths';
import { SINGLE_PUT_MAX_BYTES, volumeSizeCap } from '../vol/limits';
import { MAX_REQUEST_BODY_BYTES } from '../limits';
import { isBackingPath, mappedName, mergeMappedKeys } from '../vol/s3MappedKeys';
import { keyCmp, LIST_CALLS_MAX, listKeys, readAhead, type DirEntry, type Lister } from '../vol/s3Listing';
import {
  BLOCK, MAX_PARTS, PartTooLarge, StagingUnavailable, createUpload, dropUpload, openUploads, partInfos, partStream, putPart, stagedBytes, uploadMeta, uploadStaged, validUploadId, volumeStagedExcept,
  type PartInfo,
} from '../vol/s3Multipart';
import { apiKeys as apiKeysTable } from '../db/schema';
import { compositeChecksum, isChecksumAlgo, type ChecksumAlgo } from '../s3Checksum';
import {
  S3ConfigError, contentTypeAllowed, corsFromXml, corsHeaders, corsRuleFor, corsToXml, lifecycleFromXml, lifecycleToXml, type S3Config,
} from '../vol/s3Config';
import {
  MetadataTooLarge, forgetDeleted, forgetDeletedVolumesObjects, forgetIfVersion, forgetObjects, metaFromRequest, objectMeta, objectRecord, objectsAfter, objectsWrittenBefore, recordObject,
  type S3Checksum, type S3ObjectMeta,
} from '../vol/s3Objects';
import { grantAllowsMutation, grantReaches, isScopedAccessKey, parseVolumeS3AccessKey, scopedVolumeS3Secret, type VolumeS3Grant } from '../vol/s3Credentials';
import type { VolumeRecord } from '../vol/commits';
import { VolConflict } from '../vol/volConflict';
import { assertNotLostFound } from '../vol/validate';
import { LAT_MAX_BYTES, recordS3Answer } from '../vol/volApiStats';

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
    default: return Object.assign(new S3Err(500, 'InternalError', msg), { cause: `${dispatchedCall.get(res) ?? 'the files API'} answered ${res.status}${code ? ` ${code}` : ''}` });
  }
}

/**
 * What a log line says of an error the S3 front answers 500 for: its name,
 * code and message, its cause's (two deep), and where it was thrown. The
 * object store's own errors carry little else ("an unexpected error has
 * occurred"), so the name, code and frames are what tell one apart. Fields
 * are picked, never the whole object: nothing here holds a credential.
 */
export function describeError(e: unknown, depth = 0): string {
  if (!(e instanceof Error) && (typeof e !== 'object' || e === null)) return String(e);
  const x = e as { name?: unknown; code?: unknown; errno?: unknown; syscall?: unknown; message?: unknown; cause?: unknown; stack?: unknown };
  const tags = [x.code, x.errno, x.syscall].filter((v) => v !== undefined && v !== null && v !== '').map(String);
  let out = `${String(x.name ?? 'Error')}${tags.length ? ` [${tags.join(' ')}]` : ''}: ${String(x.message ?? '')}`;
  if (depth === 0 && typeof x.stack === 'string') {
    const frames = x.stack.split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 3).map((l) => l.trim());
    if (frames.length) out += ` (${frames.join(' < ')})`;
  }
  if (x.cause !== undefined && depth < 2) out += `; cause: ${describeError(x.cause, depth + 1)}`;
  return out;
}

// ── the request ─────────────────────────────────────────────────────────────

const ARCHIVE_PATH = '/v1/s3-archive';
type Target = { archive?: boolean; bucket: string; key: string };

/** Whether `host` (a Host header, port and all) is the S3 host, s3.<domain>, where every path is /<bucket>/<key>. Pure. */
export function isS3Host(host: string): boolean {
  return /^s3\.[^.]/.test(host.toLowerCase().replace(/:\d+$/, ''));
}

/** The bucket and key of an S3 request, or null when the request is not one. */
function s3Target(req: Request): Target | null {
  const url = new URL(req.url);
  let path: string;
  const archive = url.pathname.startsWith(ARCHIVE_PATH + '/') && !isS3Host(req.headers.get('host') ?? url.host);
  if (archive) path = url.pathname.slice(ARCHIVE_PATH.length);
  else if (isS3Host(req.headers.get('host') ?? url.host)) path = url.pathname;
  else if (url.pathname === VOLUME_S3_PATH || url.pathname.startsWith(`${VOLUME_S3_PATH}/`)) path = url.pathname.slice(VOLUME_S3_PATH.length) || '/';
  else return null;
  const rest = path.replace(/^\//, '');
  const i = rest.indexOf('/');
  try {
    return { archive, bucket: decodeURIComponent(i < 0 ? rest : rest.slice(0, i)), key: i < 0 ? '' : decodeURIComponent(rest.slice(i + 1)) };
  } catch {
    return { archive, bucket: '\0', key: '' };
  }
}

type Ctx = {
  req: Request; q: URLSearchParams; auth: AuthCtx; dispatch: Dispatch; sig: SigV4Request; signingKey: Buffer;
  bucket: string; key: string; rid: string; fwd: Headers;
  /** A scoped credential's grant (vol/s3Credentials.ts); null for an API key's own credential. */
  grant: VolumeS3Grant | null;
  /** The call's bucket as a volume, read once (null: no such live volume). */
  volume: () => Promise<VolumeRecord | null>;
  /** That read, when it is done, found the volume and is at most VOLUME_READ_MAX_AGE_MS old; else null. Never reads. */
  volumeRead: () => VolumeRecord | null;
};

/**
 * How long one read of the call's volume serves it. A call this short reads
 * the row once; a longer one (a paced DeleteObjects, a large Complete) reads
 * it again this often, so what it acts on, and hands the files API, is never
 * older than this.
 */
export const VOLUME_READ_MAX_AGE_MS = 1_000;

/** The call's bucket as a volume, read at most once per VOLUME_READ_MAX_AGE_MS. */
function volumeOnce(orgId: string, bucket: string, now: () => number = performance.now.bind(performance)): Pick<Ctx, 'volume' | 'volumeRead'> {
  let p: Promise<VolumeRecord | null> | null = null;
  let at = 0;
  let done: VolumeRecord | null = null;
  const volume = () => {
    if (p && now() - at <= VOLUME_READ_MAX_AGE_MS) return p;
    at = now();
    done = null;
    const mine: Promise<VolumeRecord | null> = bucket ? resolveVolume(orgId, bucket) : Promise.resolve(null);
    p = mine;
    mine.then((v) => { if (p === mine) done = v; }, () => { if (p === mine) p = null; });
    return mine;
  };
  return { volume, volumeRead: () => (done && now() - at <= VOLUME_READ_MAX_AGE_MS ? done : null) };
}

async function liveVolume(ctx: Ctx): Promise<VolumeRecord> {
  const v = await ctx.volume();
  if (!v) throw new S3Err(404, 'NoSuchBucket', 'the bucket (volume) does not exist');
  return v;
}

/** The client's own headers an audit row reads (its address, its agent), carried onto each internal request. */
const FORWARDED = ['x-pt-peer-ip', 'x-forwarded-for', 'x-real-ip', 'cf-connecting-ip', 'user-agent'];

/** One files-API request for this S3 call, on `bucket` (default: the call's own). */
function api(ctx: Ctx, method: string, sub: string, query: Record<string, string | number | undefined> = {}, init: { headers?: Record<string, string>; body?: ReadableStream<Uint8Array> | Uint8Array | string | null; json?: unknown; bucket?: string; auditedBySender?: boolean; remove?: string[] } = {}): Promise<Response> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined) qs.set(k, String(v));
  const headers = new Headers(ctx.fwd);
  for (const [k, v] of Object.entries(init.headers ?? {})) headers.set(k, v);
  let body = init.body ?? null;
  if (init.json !== undefined) { body = JSON.stringify(init.json); headers.set('content-type', 'application/json'); }
  const bucket = init.bucket ?? ctx.bucket;
  const path = `/v1/volumes${bucket ? `/${encodeURIComponent(bucket)}` : ''}${sub}${qs.size ? `?${qs}` : ''}`;
  // The volume this call just read goes with the request, and the files API
  // takes it rather than reading the row again; but not to a block volume's
  // read, which answers at the head the row names, and is often sent right
  // after this call's own write moved it.
  // (`bucket` may be another call's, a copy's source: the files API takes the
  // record only for the volume the path names, internalRequest.ts.)
  const vol = ctx.volumeRead();
  const known = vol && (method !== 'GET' || isSharedfs(vol)) ? vol : undefined;
  return Promise.resolve(ctx.dispatch(internalRequest(path, { method, headers, body }, ctx.auth, { volume: known, auditedBySender: init.auditedBySender, remove: init.remove }))).then((res) => {
    if (res.status >= 500) dispatchedCall.set(res, `${method} ${path.split('?')[0]}`);
    return res;
  });
}
/** The files-API call a 5xx answered, for the log line that names it (its own stack is logged by the files API, under that path). */
const dispatchedCall = new WeakMap<Response, string>();

async function apiJson(ctx: Ctx, method: string, sub: string, query: Record<string, string | number | undefined> = {}, init: Parameters<typeof api>[4] = {}, what: 'key' | 'bucket' = 'key'): Promise<any> {
  const res = await api(ctx, method, sub, query, init);
  if (!res.ok) throw await fromApi(res, what);
  return res.status === 204 ? {} : res.json();
}

// Ordinary file keys take no extra volume read. Reserved backing files
// cannot be addressed by a second S3 key, even through a scoped credential.
async function storagePath(ctx: Ctx, key: string, bucket = ctx.bucket) {
  if (ctx.grant && isBackingPath(key)) throw denied('reserved object name');
  if (key.endsWith('/') || key.startsWith('.pt-s3-') || Buffer.byteLength(key) > 255) {
    const vol = bucket === ctx.bucket ? await ctx.volume() : await resolveVolume(ctx.auth.orgId, bucket);
    const keys = vol && configOf(vol).mapped_keys;
    if (keys?.includes(key)) return { path: '/' + mappedName(key), folder: false };
    if (keys && key.startsWith('.pt-s3-') && keys.some(k => mappedName(k) === key.split('/')[0])) {
      throw new S3Err(404, 'NoSuchKey', 'the key does not exist');
    }
  }
  return objectPath(key);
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

const OBJECT_LOCK_HEADERS = ['x-amz-bucket-object-lock-enabled', 'x-amz-bypass-governance-retention', 'x-amz-object-lock-mode', 'x-amz-object-lock-retain-until-date', 'x-amz-object-lock-legal-hold'];

const SUBRESOURCES_SERVED = new Set([
  'list-type', 'prefix', 'delimiter', 'continuation-token', 'start-after', 'max-keys', 'encoding-type', 'fetch-owner', 'marker',
  'uploads', 'uploadId', 'partNumber', 'part-number-marker', 'max-parts', 'max-uploads', 'key-marker', 'upload-id-marker',
  'delete', 'location', 'versioning', 'x-id', 'versionId', 'cors', 'lifecycle', 'object-lock',
  'response-content-type', 'response-content-disposition', 'response-content-encoding', 'response-content-language',
  'response-cache-control', 'response-expires',
  'X-Amz-Algorithm', 'X-Amz-Credential', 'X-Amz-Date', 'X-Amz-Expires', 'X-Amz-SignedHeaders', 'X-Amz-Signature', 'X-Amz-Security-Token',
  // What S3 clients (the JavaScript S3 SDK v3 from 3.729) put on a presigned
  // URL: the payload mode, and the checksum headers hoisted into the query.
  // A query checksum is a declared checksum, verified as a header's is (sigv4.ts).
  'X-Amz-Content-Sha256', 'x-amz-checksum-mode', 'x-amz-sdk-checksum-algorithm',
  'x-amz-checksum-crc32', 'x-amz-checksum-crc32c', 'x-amz-checksum-sha1', 'x-amz-checksum-sha256', 'x-amz-checksum-crc64nvme',
  // Hoisted the same way; refused (noObjectLock), as S3 refuses them on a bucket without Object Lock.
  ...OBJECT_LOCK_HEADERS,
]);

/**
 * A bucket here never has Object Lock (nothing could hold a lock: a volume's
 * files change through mounts too), and S3 refuses a lock asked of a bucket
 * without one rather than writing the object unlocked.
 */
function noObjectLock(ctx: Ctx): void {
  const asked = OBJECT_LOCK_HEADERS.some((h) => ctx.req.headers.has(h) || (ctx.sig.presigned && ctx.q.has(h)));
  if (asked) throw new S3Err(400, 'InvalidRequest', 'Bucket is missing Object Lock Configuration');
}

/** Hono middleware: an S3 request is answered here; any other passes on. */
export function volumeS3Front(dispatch: Dispatch) {
  return async (c: any, next: () => Promise<void>) => {
    const t = s3Target(c.req.raw);
    if (!t) return next();
    const started = performance.now();
    const res = await serve(c.req.raw, t, dispatch, (auth) => c.set('auth', auth));
    noteAnswer(c.req.raw, res, performance.now() - started);
    // Cloudflare can inject a beacon into HTML, changing the bytes under
    // the object's ETag. Apply this after response-* overrides and 304s.
    const req: Request = c.req.raw;
    if (req.headers.has('cf-ray') && (req.method === 'GET' || req.method === 'HEAD')) {
      const cc = res.headers.get('cache-control');
      if (!cc?.split(',').some(v => v.trim().toLowerCase() === 'no-transform')) {
        res.headers.set('cache-control', cc ? `${cc}, no-transform` : 'no-transform');
      }
      // Shared edge caches must not replay a signed read to another caller.
      if (!unsigned(req)) res.headers.set('cloudflare-cdn-cache-control', 'no-store');
    }
    // Errors, listings and 304s too: nothing the S3 front answers is a page.
    for (const [k, v] of Object.entries(S3_RESPONSE_GUARD)) res.headers.set(k, v);
    return res;
  };
}

/** Answers that are a throttle (503 SlowDown): the client's to slow down, not our failure. */
const throttled = new WeakSet<Response>();

/** A size header as a byte count, or null when absent or not a number. */
const sizeOf = (v: string | null) => (v !== null && /^\d+$/.test(v) ? Number(v) : null);

/**
 * Count one answer for alerting (vol/volApiStats.ts). Latency is the time to
 * the answer's headers, sampled only for a GET/HEAD/PUT of at most
 * LAT_MAX_BYTES: a big object's time is its size, not our health.
 */
export function noteAnswer(req: Request, res: Response, ms: number, now = Date.now()): void {
  const m = req.method;
  let small = false;
  if (m === 'HEAD') small = true;
  else if (m === 'GET') {
    // An error answer is a short XML body that carries no length here.
    const n = sizeOf(res.headers.get('content-length'));
    small = n !== null ? n <= LAT_MAX_BYTES : res.status >= 400;
  }
  else if (m === 'PUT') {
    const n = sizeOf(req.headers.get('x-amz-decoded-content-length')) ?? sizeOf(req.headers.get('content-length'));
    small = n !== null && n <= LAT_MAX_BYTES;
  }
  recordS3Answer(res.status, throttled.has(res), small ? ms : null, now);
}

async function serve(req: Request, t: Target, dispatch: Dispatch, seen: (a: AuthCtx) => void): Promise<Response> {
  const rid = randomBytes(8).toString('hex').toUpperCase();
  const url = new URL(req.url);
  const resource = `/${t.bucket}${t.key ? `/${t.key}` : ''}`;
  // CORS answer headers for this call, once its bucket's rules are known.
  let cors: Record<string, string> = {};
  const finish = (res: Response) => {
    res.headers.set('x-amz-request-id', rid);
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    return res;
  };
  const fail = (e: S3Err) => {
    const res = req.method === 'HEAD'
      ? new Response(null, { status: e.status, headers: { 'x-amz-request-id': rid, ...cors, ...e.headers } })
      : xmlResponse(errorXml(e, resource, rid), e.status, { 'x-amz-request-id': rid, ...cors, ...e.headers });
    if (e.code === 'SlowDown') throttled.add(res);
    return res;
  };
  if (t.archive && (unsigned(req) || req.method === 'OPTIONS')) return fail(new S3Err(403, 'AccessDenied', 'signed archive requests only'));
  if (req.method === 'OPTIONS') {
    try { return await preflight(req, t, rid); } catch (e) { return fail(e instanceof S3Err ? e : new S3Err(500, 'InternalError', 'internal error')); }
  }
  try {
    if (unsigned(req)) return finish(await anonymousRead(req, t, dispatch, rid, (h) => { cors = h; }));
    const sig = parseSigV4(req, { presign: true, streaming: true });
    if (!sig) throw new S3Err(403, 'AccessDenied', 'the request is not signed with AWS Signature Version 4, or its signature has expired');
    const write = req.method !== 'GET' && req.method !== 'HEAD';
    let signingKey: Buffer | null = null;
    let grant: VolumeS3Grant | null = null;
    let auth: AuthCtx | null;
    if (isScopedAccessKey(sig.accessKeyId)) {
      // A scoped credential: its minting key, narrowed (vol/s3Credentials.ts).
      grant = parseVolumeS3AccessKey(sig.accessKeyId);
      if (!grant || grant.expiresAt * 1000 <= Date.now()) {
        throw new S3Err(403, grant ? 'ExpiredToken' : 'InvalidAccessKeyId', grant ? 'the scoped credential has expired' : 'the access key id is not a credential this endpoint issued');
      }
      const g = grant;
      auth = await authenticateApiKeyPrefix(g.apiKeyPrefix, write, req, (k) =>
        k.id === g.apiKeyId && k.orgId === g.orgId && (signingKey = signingKeyIfValid(sig, scopedVolumeS3Secret(sig.accessKeyId))) !== null);
    } else {
      auth = await authenticateApiKeyPrefix(sig.accessKeyId, write, req, (k) => (signingKey = signingKeyIfValid(sig, volumeS3Secret(k))) !== null);
    }
    if (!auth || !signingKey || auth.role !== 'org') {
      throw new S3Err(403, 'SignatureDoesNotMatch', 'the signature does not match, or the access key is not a live API key; make credentials with POST /v1/volumes/s3-credentials');
    }
    seen(auth);
    const { volume, volumeRead } = volumeOnce(auth.orgId, t.bucket);
    if (t.archive) {
      const deny = () => new S3Err(403, 'AccessDenied', 'archive access denied');
      if (grant || sig.presigned || !volumesAvailable() || !orgVolumesEnabled(auth.orgId) ||
          !Array.isArray(auth.scopes) || !scopeAllows(auth.scopes, 'volumes', write ? 'write' : 'read')) throw deny();
      const { b, admin } = await archiveBinding(auth.orgId, t.bucket, auth.apiKeyId);
      const ids = scopedVolumeIds(auth.scopes);
      if (ids.length && !ids.includes(b.volumeId)) throw deny();
      const ctx: Ctx = { req, q: url.searchParams, auth, dispatch, sig, signingKey, bucket: t.bucket, key: t.key,
        rid, fwd: new Headers(), grant, volume, volumeRead };
      if (write && !orgS3WriteDecision(auth.orgId).ok) throw new S3Err(503, 'SlowDown', 'too many writes');
      if (!write && await getOrgSuspension(auth.orgId)) throw deny();
      const vol = write ? await writableVolume(ctx, true) : await volume();
      if (!vol || vol.id !== b.volumeId || (req.headers.has('x-amz-copy-source') && configOf(vol).upload)) throw deny();
      let res: Response | undefined;
      try {
        res = await archiveRequest(b, admin, t.key, req, sig, signingKey, (n, type) => uploadAllowed(ctx, n, type));
      } finally {
        if (write) await auditAs(auth, req.headers, 'volume.s3.archive', {
          resourceType: 'volume', resourceId: vol.id, status: res?.ok ? 'ok' : 'error',
          metadata: { method: req.method, key: t.key, operation: [...ctx.q.keys()].filter(k => ['versioning', 'object-lock', 'lifecycle', 'retention', 'legal-hold'].includes(k)),
            version: ctx.q.get('versionId') ?? res?.headers.get('x-amz-version-id'), bypass: req.headers.get('x-amz-bypass-governance-retention') === 'true' },
        });
      }
      for (const [k, v] of Object.entries(guardObjectHeaders(Object.fromEntries(res.headers)))) res.headers.set(k, v);
      res.headers.set('x-amz-request-id', rid);
      return res;
    }
    const origin = req.headers.get('origin');
    if (origin && t.bucket) {
      cors = await volume().then((v) => {
        const rule = v ? corsRuleFor(configOf(v).cors, origin, req.method) : null;
        return rule ? corsHeaders(rule, origin) : {};
      }).catch(() => ({}));
    }
    // A presigned PUT carries its x-amz-meta-* in the query (the SDK hoists them there); they are the object's metadata.
    for (const k of url.searchParams.keys()) {
      if (!SUBRESOURCES_SERVED.has(k) && !(sig.presigned && k.startsWith('x-amz-meta-'))) throw new S3Err(501, 'NotImplemented', `?${k} is not served by the volume S3 API`);
    }
    const q = url.searchParams;
    for (const id of q.getAll('versionId')) versionOk(id);
    const fwd = new Headers();
    for (const h of FORWARDED) { const v = req.headers.get(h); if (v !== null) fwd.set(h, v); }
    const ctx: Ctx = { req, q, auth, dispatch, sig, signingKey, bucket: t.bucket, key: t.key, rid, fwd, grant, volume, volumeRead };
    if (grant) await withinGrant(ctx, grant);
    noObjectLock(ctx);
    if (req.method === 'PUT' || req.method === 'POST') {
      const match = req.headers.get('if-match');
      const none = req.headers.get('if-none-match');
      if (match !== null && (match === '"absent"' || !/^(?:\*|"[^",*]+")$/.test(match))) throw new S3Err(400, 'InvalidRequest', 'expected If-Match: * or one quoted ETag');
      if (none !== null && (none !== '*' || match !== null)) throw new S3Err(400, 'InvalidRequest', 'expected If-None-Match: * alone');
    }
    // One S3 call is one write against the org's S3 object write budget
    // (writeLimit.ts orgS3WriteDecision; never the mutation budget a sandbox
    // create draws from), however many files-API requests it takes (those are
    // exempt: server.ts), but for DeleteObjects, which charges each key it
    // deletes. A part's bytes are exempt, as a block upload's are; a copied
    // part (UploadPartCopy) is a server-side copy and is charged.
    const partUpload = req.method === 'PUT' && q.has('uploadId') && !req.headers.has('x-amz-copy-source');
    if (write && !partUpload) {
      const d = orgS3WriteDecision(auth.orgId);
      if (!d.ok) throw new S3Err(503, 'SlowDown', `too many write requests for this org (${d.ratePerS}/s sustained); retry shortly`, { 'retry-after': String(d.retryAfterS) });
    }
    return finish(await route(ctx));
  } catch (e) {
    // An answer that failed before the bucket's rules were read (a credential
    // refused, a grant exceeded) carries them when its preflight just read them
    // (credentialBucket's cache), so a page reads the S3 error rather than an
    // opaque network failure. Never a database read here: a refused request
    // costs nothing it would not have cost without an Origin.
    const origin = req.headers.get('origin');
    if (origin && t.bucket && !Object.keys(cors).length) {
      const akid = new URL(req.url).searchParams.get('X-Amz-Credential')?.split('/')[0];
      const vol = akid ? credentialBucketCached(akid, t.bucket) : undefined;
      const rule = vol ? corsRuleFor(configOf(vol).cors, origin, req.method) : null;
      if (rule) cors = corsHeaders(rule, origin);
    }
    if (e instanceof S3Err) {
      if (e.status === 500) console.warn(`[volume-s3] ${logSafe(req.method)} ${logSafe(resource.slice(0, 200))} -> 500 ${e.code} (${rid}): ${logSafe(describeError(e))}`);
      return fail(e);
    }
    if (e instanceof S3ConfigError) return fail(new S3Err(e.code === 'NotImplemented' ? 501 : 400, e.code, e.message));
    if (e instanceof MetadataTooLarge) return fail(new S3Err(400, 'MetadataTooLarge', e.message));
    if (e instanceof SigV4BodyError) return fail(new S3Err(400, e.code, e.message));
    if (e instanceof StagingUnavailable) return fail(new S3Err(503, 'ServiceUnavailable', e.message));
    if (e instanceof PartTooLarge) return fail(new S3Err(400, 'EntityTooLarge', e.message));
    console.warn(`[volume-s3] ${logSafe(req.method)} ${logSafe(resource.slice(0, 200))} -> 500 (${rid}): ${logSafe(describeError(e))}`);
    return fail(new S3Err(500, 'InternalError', 'internal error'));
  }
}

const configOf = (v: Pick<VolumeRecord, 's3Config'>): S3Config => (v.s3Config ?? {}) as S3Config;

// ── public-read volumes ─────────────────────────────────────────────────────

/** A request that carries no credential at all: no Authorization header, no presigned query. */
const unsigned = (req: Request) => !req.headers.has('authorization') && !new URL(req.url).searchParams.has('X-Amz-Credential') && !new URL(req.url).searchParams.has('X-Amz-Signature');

/** How long a CDN or browser may keep an anonymous read, unless the object was written with its own Cache-Control. */
export const PUBLIC_READ_CACHE_CONTROL = 'public, max-age=300';

/**
 * The live volume `id` names, when its S3 configuration says public_read;
 * else null. By id only: a name is unique within its org alone, and an
 * unsigned request names no org.
 */
async function publicVolume(id: string): Promise<VolumeRecord | null> {
  if (!VOLUME_ID_RE.test(id)) return null;
  const [row] = await db.select({ orgId: volumes.orgId }).from(volumes).where(eq(volumes.id, id)).limit(1);
  if (!row || await isOrgTombstoned(row.orgId)) return null;
  const vol = await resolveVolume(row.orgId, id);
  return vol && configOf(vol).public_read === true ? vol : null;
}

/**
 * An unsigned GET or HEAD of one object in a public-read volume, at
 * /<volume id>/<key>. Read through the files API as the volume's org with
 * volumes:read only, so its gates (volumes switched off, the org's file rate)
 * hold. Nothing else is answered unsigned: no listing, no write, no bucket
 * call. A volume that is missing, private, or not named by id is refused
 * with one answer, the same for each; a missing key of a public volume is
 * NoSuchKey. The query is ignored (a cache-buster is not an error), so a
 * response-* override cannot change what a public object is served as.
 */
async function anonymousRead(req: Request, t: Target, dispatch: Dispatch, rid: string, setCors: (h: Record<string, string>) => void): Promise<Response> {
  const noStore = { 'cache-control': 'no-store' };
  const refused = new S3Err(403, 'AccessDenied', 'Access Denied', noStore);
  if ((req.method !== 'GET' && req.method !== 'HEAD') || !t.key) throw refused;
  const vol = await publicVolume(t.bucket);
  if (!vol) throw refused;
  const origin = req.headers.get('origin');
  const rules = configOf(vol).cors;
  const rule = origin ? corsRuleFor(rules, origin, req.method) : null;
  if (rule) setCors(corsHeaders(rule, origin!));
  // Plain and unmatched public reads are cacheable variants of the same URL.
  else if (rules?.length) setCors({ vary: 'Origin' });
  const auth: AuthCtx = { orgId: vol.orgId, apiKeyId: null, role: 'org', scopes: ['volumes:read'] };
  const fwd = new Headers();
  for (const h of FORWARDED) { const v = req.headers.get(h); if (v !== null) fwd.set(h, v); }
  const ctx: Ctx = {
    req, q: new URLSearchParams(), auth, dispatch, sig: { presigned: false } as SigV4Request, signingKey: Buffer.alloc(0),
    bucket: vol.id, key: t.key, rid, fwd, grant: null, volume: async () => vol, volumeRead: () => vol,
  };
  let res: Response;
  try {
    res = await getObject(ctx, req.method === 'HEAD');
  } catch (e) {
    if (e instanceof S3Err && e.code === 'NoSuchBucket') throw refused;
    if (e instanceof S3Err) Object.assign(e.headers, noStore);
    throw e;
  }
  if (!res.headers.has('cache-control')) res.headers.set('cache-control', PUBLIC_READ_CACHE_CONTROL);
  return res;
}

/**
 * The bucket a credential names, without its signature (a preflight carries
 * none): the org of a live API key whose public prefix it is, and its volume
 * `bucket`. A scoped credential's grant is read unverified, so it counts only
 * when its minting key is a live key of the org it names and its volume is
 * that bucket: a made-up grant names no org's bucket.
 */
async function credentialBucket(accessKeyId: string, bucket: string): Promise<VolumeRecord | null> {
  const g = isScopedAccessKey(accessKeyId) ? parseVolumeS3AccessKey(accessKeyId) : null;
  const prefix = g ? g.apiKeyPrefix : accessKeyId;
  // A credential that cannot be a key's prefix, or a name no bucket has, asks nothing.
  if (!/^pt_live_[A-Za-z0-9]{1,64}$/.test(prefix) || !BUCKET_RE.test(bucket)) return null;
  const k = await liveKeyOf(prefix);
  if (!k || (g && (g.apiKeyId !== k.id || g.orgId !== k.orgId))) return null;
  const vol = await orgBucket(k.orgId, bucket);
  return vol && (!g || vol.id === g.volumeId) ? vol : null;
}

/**
 * A small LRU of answers a moment each: a full one drops its oldest entry,
 * never the rest, so a flood of new keys costs the flood's own entries only.
 */
class Recent<V> {
  private m = new Map<string, { v: V; until: number }>();
  constructor(private ttlMs: number, private max: number) {}
  get(k: string): { v: V } | undefined {
    const e = this.m.get(k);
    if (!e) return undefined;
    if (e.until <= Date.now()) { this.m.delete(k); return undefined; }
    this.m.delete(k); this.m.set(k, e);
    return { v: e.v };
  }
  set(k: string, v: V): void {
    this.m.delete(k);
    if (this.m.size >= this.max) this.m.delete(this.m.keys().next().value!);
    this.m.set(k, { v, until: Date.now() + this.ttlMs });
  }
  clear(): void { this.m.clear(); }
}

/**
 * credentialBucket's answers, a moment each: a preflight costs at most one
 * key lookup a credential prefix, and one volume lookup an org's bucket, a
 * CORS_LOOKUP_TTL_MS, however many arrive. A preflight is unauthenticated, so
 * an unknown prefix is cached apart from live keys (a flood of made-up ones
 * evicts only its own), and a bucket is looked up only under a live key's org
 * (made-up bucket names under a made-up prefix cost nothing past the first).
 * A bucket configuration written in this process clears the buckets
 * (forgetCorsLookups); one written in another lands within CORS_LOOKUP_TTL_MS.
 */
const CORS_LOOKUP_TTL_MS = 10_000;
const CORS_LOOKUP_MAX = 10_000;
type LiveKey = { id: string; orgId: string };
const liveKeys = new Recent<LiveKey>(CORS_LOOKUP_TTL_MS, CORS_LOOKUP_MAX);
const unknownKeys = new Recent<true>(CORS_LOOKUP_TTL_MS, CORS_LOOKUP_MAX);
const orgBuckets = new Recent<VolumeRecord | null>(CORS_LOOKUP_TTL_MS, CORS_LOOKUP_MAX);
let keyQueries = 0;

async function liveKeyOf(prefix: string): Promise<LiveKey | null> {
  const hit = liveKeys.get(prefix);
  if (hit) return hit.v;
  if (unknownKeys.get(prefix)) return null;
  keyQueries++;
  const [k] = await db.select({ id: apiKeysTable.id, orgId: apiKeysTable.orgId }).from(apiKeysTable).where(and(eq(apiKeysTable.prefix, prefix), isNull(apiKeysTable.revokedAt))).limit(1);
  if (k?.orgId) { liveKeys.set(prefix, { id: k.id, orgId: k.orgId }); return { id: k.id, orgId: k.orgId }; }
  unknownKeys.set(prefix, true);
  return null;
}

async function orgBucket(orgId: string, bucket: string): Promise<VolumeRecord | null> {
  const ck = `${orgId}\0${bucket.toLowerCase()}`;
  const hit = orgBuckets.get(ck);
  if (hit) return hit.v;
  const vol = await resolveVolume(orgId, bucket);
  orgBuckets.set(ck, vol);
  return vol;
}

/** What credentialBucket last answered for this credential and bucket, without asking again; undefined when it was not asked lately. */
function credentialBucketCached(accessKeyId: string, bucket: string): VolumeRecord | null | undefined {
  const g = isScopedAccessKey(accessKeyId) ? parseVolumeS3AccessKey(accessKeyId) : null;
  const k = liveKeys.get(g ? g.apiKeyPrefix : accessKeyId)?.v;
  if (!k || (g && (g.apiKeyId !== k.id || g.orgId !== k.orgId))) return undefined;
  const vol = orgBuckets.get(`${k.orgId}\0${bucket.toLowerCase()}`);
  if (!vol) return undefined;
  return vol.v && (!g || vol.v.id === g.volumeId) ? vol.v : null;
}
/** Drop every cached bucket answer: a bucket's S3 configuration changed. */
export function forgetCorsLookups(): void { orgBuckets.clear(); }
export function __clearCorsLookupsForTests(): void { orgBuckets.clear(); liveKeys.clear(); unknownKeys.clear(); }
/** api_keys lookups preflights have made in this process. */
export const __corsKeyQueriesForTests = () => keyQueries;

/**
 * A CORS preflight, answered before any credential as S3 does: by the rules
 * of the bucket the URL names. A bucket name is an org's own, so the org is
 * the one the URL's presigned credential (X-Amz-Credential) names; a preflight
 * without one names no bucket and is refused. The answer says only whether
 * this origin may send this request; the request itself is still signed.
 */
async function preflight(req: Request, t: Target, rid: string): Promise<Response> {
  const origin = req.headers.get('origin');
  const method = req.headers.get('access-control-request-method');
  if (!origin || !method) throw new S3Err(400, 'BadRequest', 'Insufficient information. Origin request header needed.');
  const asked = (req.headers.get('access-control-request-headers') ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  const refused = new S3Err(403, 'AccessForbidden', 'CORSResponse: This CORS request is not allowed. This is usually because the evalution of Origin, request method / Access-Control-Request-Method or Access-Control-Request-Headers are not whitelisted by the resource\'s CORS spec.');
  // A browser preflights a presigned URL: its query names the credential. A
  // request signed in a header has none, and names no org's bucket (bucket
  // names are an org's own): it is refused, and browsers upload by presigned URL.
  const cred = new URL(req.url).searchParams.get('X-Amz-Credential')?.split('/')[0];
  const vol = cred && t.bucket ? await credentialBucket(cred, t.bucket) : null;
  const rule = vol ? corsRuleFor(configOf(vol).cors, origin, method, asked) : null;
  // No such credential, no such bucket, no rules, or none for this origin: one answer, the same for each.
  if (!rule) throw refused;
  return new Response(null, { status: 200, headers: { 'x-amz-request-id': rid, ...corsHeaders(rule, origin, { method, headers: asked }) } });
}

const denied = (why: string) => new S3Err(403, 'AccessDenied', `Access Denied: ${why}`);

/**
 * A scoped credential's bounds on this call: its bucket (the volume it was
 * minted for, by id), its key prefix, read or read-write, and no bucket
 * administration. Keys a call names in its body (DeleteObjects) and a copy's
 * source are checked where they are read.
 */
async function withinGrant(ctx: Ctx, g: VolumeS3Grant): Promise<void> {
  const { req, q, bucket, key } = ctx;
  const read = req.method === 'GET' || req.method === 'HEAD';
  if (!read && g.access !== 'read-write') throw denied('the credential is read-only');
  if (!bucket) return;   // ListBuckets lists the granted bucket only
  const vol = await ctx.volume();
  if (!vol || vol.id !== g.volumeId) throw denied('the credential does not reach this bucket');
  if (!key) {
    if (req.method === 'PUT' || req.method === 'DELETE' || q.has('cors') || q.has('lifecycle')) throw denied('a scoped credential cannot change a bucket');
    if (req.method === 'GET' && !q.has('location') && !q.has('versioning') && !grantReaches(g, q.get('prefix') ?? '')) {
      throw denied(`a scoped credential lists only under its prefix ${JSON.stringify(g.prefix)}`);
    }
    return;
  }
  if (read) {
    if (grantReaches(g, key) || (g.readOnlyKeys?.includes(key) && !q.has('uploadId'))) return;
  } else if (grantAllowsMutation(g, key)) return;
  throw denied('the credential does not allow this object operation');
}

/**
 * The bounds on an object written through S3: the bucket's upload limits
 * (s3_config.upload) and a scoped credential's, both. `size` null: not known yet.
 */
async function uploadAllowed(ctx: Ctx, size: number | null, contentType: string | null | undefined): Promise<void> {
  const vol = await ctx.volume();
  const lim = vol ? configOf(vol).upload : undefined;
  const g = ctx.grant;
  if (size !== null) {
    for (const max of [lim?.max_object_bytes, g?.maxObjectBytes]) {
      if (max !== undefined && size > max) throw new S3Err(400, 'EntityTooLarge', `Your proposed upload exceeds the maximum allowed size: this bucket takes objects of at most ${max} bytes`);
    }
  }
  if (contentType !== undefined) {
    for (const types of [lim?.content_types, g?.contentTypes]) {
      if (!contentTypeAllowed(types, contentType)) throw denied(`Content-Type ${JSON.stringify(contentType ?? '')} is not one this bucket takes (${types!.join(', ')})`);
    }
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
    if (q.has('object-lock')) return objectLockConfig(ctx);
    if (q.has('cors') || q.has('lifecycle')) return bucketConfig(ctx, q.has('cors') ? 'cors' : 'lifecycle');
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
function watchedBody(ctx: Ctx): { body: ReadableStream<Uint8Array>; length: number | null; failure: () => unknown; algo: ChecksumAlgo | null; checksum: () => { algo: ChecksumAlgo; value: string } | null } {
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
  return { body, length: v.length, failure: () => failed, algo: v.algo, checksum: v.checksum };
}

function bodyFailure(e: unknown): S3Err | null {
  return e instanceof SigV4BodyError ? new S3Err(400, e.code, e.message) : null;
}

// ── buckets ─────────────────────────────────────────────────────────────────

async function listBuckets(ctx: Ctx): Promise<Response> {
  const rows: Array<{ name: string; created_at: string }> = [];
  let before: string | undefined;
  if (ctx.grant) {
    // A scoped credential sees its own bucket, while it is the volume it was minted for.
    const v = await resolveVolume(ctx.auth.orgId, ctx.grant.volumeId);
    if (v && v.id === ctx.grant.volumeId) rows.push({ name: v.name ?? ctx.grant.bucket, created_at: new Date(v.createdAt as any).toISOString() });
  }
  for (let i = 0; i < 50 && !ctx.grant; i++) {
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

/** ?object-lock: a bucket has none (noObjectLock), and cannot be given one: it is never versioned. */
async function objectLockConfig(ctx: Ctx): Promise<Response> {
  await rootPeek(ctx);
  if (ctx.req.method === 'GET') throw new S3Err(404, 'ObjectLockConfigurationNotFoundError', 'Object Lock configuration does not exist for this bucket');
  if (ctx.req.method === 'PUT') throw new S3Err(409, 'InvalidBucketState', "Versioning must be 'Enabled' on the bucket to apply a Object Lock configuration");
  throw new S3Err(405, 'MethodNotAllowed', `${ctx.req.method} is not served on ?object-lock`);
}

async function bucketLocation(ctx: Ctx): Promise<Response> {
  await rootPeek(ctx);
  return xmlResponse(xmlDoc(`<LocationConstraint xmlns="${NS}"></LocationConstraint>`));
}

/**
 * GET/PUT/DELETE ?cors and ?lifecycle: the bucket's rules, read and set through
 * the files API's own route (PUT /v1/volumes/:v/s3-config), so its scope,
 * audit and validation hold. One section changes; the others stay.
 */
async function bucketConfig(ctx: Ctx, section: 'cors' | 'lifecycle'): Promise<Response> {
  const m = ctx.req.method;
  const missing = section === 'cors'
    ? new S3Err(404, 'NoSuchCORSConfiguration', 'The CORS configuration does not exist')
    : new S3Err(404, 'NoSuchLifecycleConfiguration', 'The lifecycle configuration does not exist');
  if (m === 'GET') {
    const cfg: S3Config = (await apiJson(ctx, 'GET', '/s3-config', {}, {}, 'bucket')) ?? {};
    const rules = cfg[section];
    if (!rules?.length) throw missing;
    return xmlResponse(xmlDoc(section === 'cors' ? corsToXml(rules as any) : lifecycleToXml(rules as any)));
  }
  if (m !== 'PUT' && m !== 'DELETE') throw new S3Err(405, 'MethodNotAllowed', `${m} is not served on ?${section}`);
  const rules = m === 'PUT' ? (section === 'cors' ? corsFromXml(await smallBody(ctx)) : lifecycleFromXml(await smallBody(ctx))) : null;
  await apiJson(ctx, 'PATCH', '/s3-config', {}, { json: { [section]: rules } }, 'bucket');
  return new Response(null, { status: m === 'PUT' ? 200 : 204 });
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
function volumeLister(ctx: Ctx, at: string | undefined, hidden = new Set<string>()): Lister & {
  at(): string | undefined;
  mapped(name: string): Promise<DirEntry | null>;
} {
  const pin = (b: any) => { if (at === undefined) at = b.commit_id ?? b.stamp ?? undefined; };
  return {
    at: () => at,
    async mapped(name) {
      const res = await api(ctx, 'GET', '/files/stat', { path: '/' + name, at });
      if (!res.ok) {
        const err = await fromApi(res, 'key');
        if (err.code === 'NoSuchKey') return null;
        throw err;
      }
      const b: any = await res.json();
      pin(b);
      return { name, type: b.type, size: Number(b.size ?? 0), mtime: Number(b.mtime ?? 0) };
    },
    async list(dir, after, limit) {
      if (hidden.has(dir.split('/')[0]!)) return { entries: [], more: false };
      // Only the physical cursor is limited to NAME_MAX. The walk keeps
      // the complete S3 floor and filters any shorter names before it.
      if (after && hidden.size && Buffer.byteLength(after) > 255) {
        const bytes = Buffer.from(after);
        let end = 255;
        while ((bytes[end]! & 0xc0) === 0x80) end--;
        after = bytes.subarray(0, end).toString();
      }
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
      // Preserve the physical cursor even if the entire page is hidden.
      if (!dir && hidden.size) for (const e of entries) if (hidden.has(e.name)) e.type = 'hidden';
      return { entries, more: !!b.next_cursor };
    },
    async isDir(path) {
      if (hidden.has(path.split('/')[0]!)) return false;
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
  // The files API normalizes directory aliases. Never pass a prefix or
  // resume position that can leave the caller's logical directory.
  const delim = q.get('delimiter') ?? '';
  if (delim && delim !== '/') throw new S3Err(501, 'NotImplemented', 'the only delimiter served is "/"');
  const maxRaw = q.get('max-keys');
  const max = maxRaw === null ? 1000 : Number(maxRaw);
  if (!Number.isInteger(max) || max < 0) throw new S3Err(400, 'InvalidArgument', 'max-keys must be a non-negative integer');
  const urlEnc = q.get('encoding-type') === 'url';
  const token = v2 ? q.get('continuation-token') : null;
  const resume = token ? decodeToken(token) : null;
  const after = resume?.k ?? (v2 ? q.get('start-after') : q.get('marker')) ?? undefined;
  for (const value of [prefix, after]) {
    if (!value) continue;
    const dirs = value.split('/').slice(0, -1);
    if (dirs.some(s => !s || s === '.' || s === '..' || s.includes('\0'))) {
      throw new S3Err(400, 'InvalidArgument', 'invalid listing directory');
    }
  }
  // A missing folder lists as nothing; a missing bucket throws NoSuchBucket.
  const keys = configOf(await liveVolume(ctx)).mapped_keys ?? [];
  const lister = volumeLister(ctx, resume?.a, new Set(keys.map(mappedName)));
  const query = { prefix, delimiter: delim === '/', after: after || undefined, max: Math.min(max, 1000) };
  const files = await listKeys(readAhead(lister), query);
  const page = keys.length ? await mergeMappedKeys(keys, files, query, lister.mapped) : files;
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
  const { path, folder } = await storagePath(ctx, key, bucket);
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

/** The S3 record of the object `o` names, at its current version (null: none, or the file changed since). */
async function metaOf(ctx: Ctx, path: string, st: Stat, bucket = ctx.bucket): Promise<S3ObjectMeta | null> {
  const vol = bucket === ctx.bucket ? await ctx.volume() : await resolveVolume(ctx.auth.orgId, bucket);
  return vol ? objectMeta(vol.id, path, st.version) : null;
}

/**
 * The call's key and its S3 record, read side by side: neither needs the
 * other's answer, only their versions compared. A record of another version
 * is read once more: a write of the key may have landed between the two.
 */
async function objectWithMeta(ctx: Ctx): Promise<{ o: Awaited<ReturnType<typeof objectAt>>; meta: S3ObjectMeta | null }> {
  const record = ctx.volume().then(async (vol) => vol ? { volumeId: vol.id, r: await objectRecord(vol.id, (await storagePath(ctx, ctx.key)).path) } : null);
  record.catch(() => {}); // the object's own refusal is the answer when both fail
  const o = await objectAt(ctx, ctx.key);
  if (o.folder) return { o, meta: null };
  const got = await record;
  if (!got?.r) return { o, meta: null };
  return { o, meta: got.r.version === o.st.version ? got.r.meta : await objectMeta(got.volumeId, o.path, o.st.version) };
}

/** x-amz-checksum-<algo> and its type, as S3 answers them. Pure. */
const checksumHeaders = (c: S3Checksum): Record<string, string> => ({ [`x-amz-checksum-${c.algo}`]: c.value, 'x-amz-checksum-type': c.type });

async function getObject(ctx: Ctx, head: boolean): Promise<Response> {
  const { o, meta } = await objectWithMeta(ctx);
  const etag = etagOf(o);
  const headers: Record<string, string> = {
    etag, 'last-modified': httpDate(o.st.mtime), 'content-type': meta?.contentType ?? contentType(ctx.key, o.folder), 'accept-ranges': 'bytes',
    ...(meta?.headers ?? {}),
  };
  for (const [qk, hk] of RESPONSE_OVERRIDES) { const v = ctx.q.get(qk); if (v !== null) headers[hk] = v; }
  guardObjectHeaders(headers);
  const not = preconditions(ctx.req, etag, o.st.mtime);
  if (not) {
    // A 304 updates a cached response. Keep the same freshness policy as
    // the 200, including signed overrides, before anonymous defaults apply.
    for (const k of ['cache-control', 'expires']) {
      if (headers[k] !== undefined) not.headers.set(k, headers[k]);
    }
    return not;
  }
  const size = o.folder ? 0 : o.st.size;
  const range = o.folder ? null : byteRange(ctx.req.headers.get('range'), size);
  const len = range ? range.end - range.start + 1 : size;
  headers['content-length'] = String(len);
  if (range) headers['content-range'] = `bytes ${range.start}-${range.end}/${size}`;
  // The whole object's checksum, asked for: a part of it has none.
  const mode = ctx.req.headers.get('x-amz-checksum-mode') ?? (ctx.sig.presigned ? ctx.q.get('x-amz-checksum-mode') : null);
  if (meta?.checksum && !range && mode?.toUpperCase() === 'ENABLED') Object.assign(headers, checksumHeaders(meta.checksum));
  if (head || o.folder || len === 0) return new Response(head ? null : '', { status: range ? 206 : 200, headers });
  const res = await api(ctx, 'GET', '/files/content', { path: o.path, at: o.st.at }, range ? { headers: { range: `bytes=${range.start}-${range.end}` } } : {});
  if (!res.ok) throw await fromApi(res);
  // Bun's server sends a streamed body chunked, dropping the Content-Length
  // set on it, and S3 clients read an object's size from that header (the SDK's
  // ContentLength; an app's "at most N bytes" guard before reading the body).
  // A body up to GET_BUFFER_MAX_BYTES is read whole first and sent with its
  // length, within GET_BUFFERED_MAX_BYTES across the process; a larger one, or
  // one past that budget, streams (HEAD and Content-Range still carry its size).
  const release = len <= GET_BUFFER_MAX_BYTES ? takeGetBuffer(len) : null;
  if (!release) return new Response(res.body, { status: range ? 206 : 200, headers });
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch (e) {
    release();
    throw e;
  }
  if (bytes.byteLength !== len) { release(); throw new S3Err(500, 'InternalError', `the volume answered ${bytes.byteLength} of ${len} bytes`); }
  // Held until the bytes are sent, as far as the server says: Bun gives no
  // signal for a sized body's last write, so the share is held for the time
  // the body takes at GET_BUFFER_SEND_FLOOR (a slower reader keeps its bytes
  // past it), or until the client goes.
  const held = setTimeout(release, Math.min(GET_BUFFER_HOLD_MAX_MS, Math.max(GET_BUFFER_HOLD_MIN_MS, (len / GET_BUFFER_SEND_FLOOR) * 1000)));
  held.unref?.();
  ctx.req.signal?.addEventListener('abort', () => { clearTimeout(held); release(); }, { once: true });
  return new Response(bytes, { status: range ? 206 : 200, headers });
}

/** The send rate a held GET buffer is reckoned at (bytes/s), and the hold's bounds. */
const GET_BUFFER_SEND_FLOOR = 1024 * 1024;
const GET_BUFFER_HOLD_MIN_MS = 250;
const GET_BUFFER_HOLD_MAX_MS = 30_000;

/** The largest GET body sent with its Content-Length (read whole before it is sent). */
export const GET_BUFFER_MAX_BYTES = 8 * 1024 * 1024;
/** GET bodies held whole at once, across the process. */
export const GET_BUFFERED_MAX_BYTES = 256 * 1024 * 1024;
let getBuffered = 0;
/** A share of the buffered-GET budget (call the release once sent), or null when the budget is spent. */
function takeGetBuffer(n: number): (() => void) | null {
  if (getBuffered + n > GET_BUFFERED_MAX_BYTES) return null;
  getBuffered += n;
  let done = false;
  return () => { if (!done) { done = true; getBuffered -= n; } };
}

async function putObject(ctx: Ctx): Promise<Response> {
  const { path, folder } = await storagePath(ctx, ctx.key);
  const w = watchedBody(ctx);
  if (w.length === null) throw new S3Err(411, 'MissingContentLength', 'a PUT needs a Content-Length');
  const written = metaFromRequest(writeHeaders(ctx));
  if (!folder) await uploadAllowed(ctx, w.length, written.contentType);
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
  const version = String(b.version ?? b.commit_id);
  const ck = w.checksum();
  const checksum: S3Checksum | null = ck ? { ...ck, type: 'FULL_OBJECT' } : null;
  await remember(ctx, path, version, { ...written, checksum });
  return new Response(null, { status: 200, headers: { etag: quoted(version), ...(checksum ? checksumHeaders(checksum) : {}) } });
}

/**
 * Keep what an object was written as (vol/s3Objects.ts). The file is already
 * written: a record that cannot be kept is logged, and reads answer as for a
 * file with none, rather than failing a write that happened.
 */
async function remember(ctx: Ctx, path: string, version: string, m: S3ObjectMeta, bucket = ctx.bucket): Promise<void> {
  try {
    const vol = bucket === ctx.bucket ? await ctx.volume() : await resolveVolume(ctx.auth.orgId, bucket);
    // Only while the file is still this write's: a later write that recorded
    // first must not have its record replaced by this older one.
    if (vol && (await statObject(ctx, path, bucket)).version === version) await recordObject(vol.id, path, version, m);
  } catch (e) {
    console.warn(`[volume-s3] ${logSafe(bucket + path)} written, its S3 record not kept: ${logSafe((e as any)?.message ?? e)}`);
  }
}

/**
 * Delete one key. Its S3 record is dropped by `forget` when given (a
 * DeleteObjects drops its keys' records together, forgetDeleted), else here.
 * `inBatch`: one key of a DeleteObjects, whose one audit row deleteObjects writes.
 */
async function deleteOne(ctx: Ctx, key: string, forget?: (volumeId: string, path: string) => void, inBatch = false): Promise<void> {
  const { path, folder } = await storagePath(ctx, key);
  // "a/" names the folder a; a file a is another key, which this must not delete.
  if (folder) {
    const st = await statObject(ctx, path).catch((e) => {
      if (e instanceof S3Err && e.code === 'NoSuchKey') return null;
      throw e;
    });
    if (st?.type !== 'dir') return;
  }
  // Read first: the files API then takes this read (api) rather than one of its own.
  const vol = await ctx.volume().catch(() => null);
  const res = await api(ctx, 'DELETE', '/files', { path }, { auditedBySender: inBatch });
  if (res.ok) {
    if (!vol) return;
    if (forget) forget(vol.id, path);
    else await forgetObjects(vol.id, [path]).catch(() => {});
    return;
  }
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
 * DeleteObjects and the org's S3 write budget. Each key is a commit and an
 * audit row, so one call used to be up to 1000 of each for a single write
 * token (20 calls/s = 20k commits/s for one org). Now every
 * DELETE_KEYS_PER_TOKEN keys draw one more S3 write (the call's own charge, in
 * serve, covers the first block): a 1000-key delete draws 100, so a bulk
 * `aws s3 rm --recursive` runs at ~2,000 keys/s sustained past the burst at
 * the default 200/s (orgS3WriteDecision), 10x below the old ceiling. A block waits for its token rather than being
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
    const d = orgS3WriteDecision(ctx.auth.orgId);
    if (d.ok) return;
    const step = Math.max(10, Math.ceil(1000 / Math.max(1, d.ratePerS)));
    if (Date.now() + step > deadline) throw new S3Err(503, 'SlowDown', `too many write requests for this org (${d.ratePerS}/s sustained); retry shortly`);
    await Bun.sleep(step);
  }
}

/** Records dropped a statement by a DeleteObjects; a call of more drops them as it goes. */
export const FORGET_BATCH_KEYS = 100;

/**
 * A DeleteObjects' deleted keys' S3 records, dropped FORGET_BATCH_KEYS a
 * statement rather than one each. Each key keeps the time its file was
 * deleted, and its record goes only if no S3 write recorded it since
 * (forgetDeleted): a PUT of the key that lands while the batch fills keeps
 * its record. A failed drop is left to the record GC (gcS3Objects), as the
 * per-key drop's was: a record whose file is gone answers nothing.
 */
function forgetBatcher() {
  let pending: Array<{ volumeId: string; path: string; deletedAt: Date }> = [];
  const inFlight: Promise<void>[] = [];
  const send = () => {
    const batch = pending;
    pending = [];
    const byVolume = new Map<string, Array<{ path: string; deletedAt: Date }>>();
    for (const r of batch) byVolume.set(r.volumeId, [...(byVolume.get(r.volumeId) ?? []), r]);
    for (const [volumeId, rows] of byVolume) inFlight.push(forgetDeleted(volumeId, rows).catch(() => {}));
  };
  return {
    add: (volumeId: string, path: string, at = new Date(Date.now())) => {
      pending.push({ volumeId, path, deletedAt: at }); // the time the file went, for forgetDeleted: no row is deleted here
      if (pending.length >= FORGET_BATCH_KEYS) send();
    },
    flush: async () => { if (pending.length) send(); await Promise.all(inFlight); },
  };
}

/** Keys an audit row of a DeleteObjects names; the counts cover all of them. */
const DELETE_AUDIT_KEYS = 10;

/**
 * One audit row for a DeleteObjects, not one per key: at the org's S3 write
 * budget a row per key was ~1,900 rows/s, past what the per-org retention trims
 * (auditRetention.ts). Its per-key deletes write none of their own (deleteOne).
 */
async function auditDeleteObjects(ctx: Ctx, results: Array<{ key: string; err: S3Err | null }>): Promise<void> {
  const errors: Record<string, number> = {};
  let failed = 0;
  for (const r of results) if (r.err) { failed++; errors[r.err.code] = (errors[r.err.code] ?? 0) + 1; }
  const vol = await ctx.volume().catch(() => null);
  await auditAs(ctx.auth, ctx.fwd, 'volume.file.remove', {
    resourceType: 'volume', resourceId: vol?.id ?? null,
    status: failed === results.length ? 'error' : 'ok',
    metadata: {
      s3: 'DeleteObjects', bucket: ctx.bucket, keys: results.length, deleted: results.length - failed, failed,
      ...(failed ? { errors } : {}),
      paths: results.slice(0, DELETE_AUDIT_KEYS).map((r) => `/${r.key}`),
    },
  });
}

/**
 * Delete a DeleteObjects' keys from a block volume, where each delete sent on
 * its own is a commit built from a whole image, and those that race another
 * wait for a merge: here the keys the write budget covers now go together, as
 * one commit (DELETE /files with `remove`); a folder key ("a/") goes alone, as deleteOne deletes it. The budget is drawn as it is for
 * single keys, one write a DELETE_KEYS_PER_TOKEN keys: with it full that is
 * one commit for the call, and past it each commit takes what has come in. A
 * batch the volume keeps refusing over one path is sent key by key.
 */
async function deleteTogether(ctx: Ctx, keys: Array<{ key: string; path: string; folder: boolean; fail(e: unknown): void }>, forget: (volumeId: string, path: string, at: Date) => void, deadline: number): Promise<void> {
  let paid = 1;   // the call's own charge covers the first block
  for (let at = 0; at < keys.length;) {
    const want = Math.ceil((keys.length - at) / DELETE_KEYS_PER_TOKEN);
    try {
      if (!paid) { await deleteWriteToken(ctx, deadline); paid = 1; }
    } catch (e) {
      for (const k of keys.slice(at)) k.fail(e);
      return;
    }
    while (paid < want && orgS3WriteDecision(ctx.auth.orgId).ok) paid++;
    const block = keys.slice(at, at + paid * DELETE_KEYS_PER_TOKEN);
    at += block.length;
    paid = 0;
    const one = (k: (typeof keys)[number]) => deleteOne(ctx, k.key, (v, p) => forget(v, p, new Date(Date.now())), true).catch(k.fail);
    // A folder key ("a/") is deleted only where a folder is (deleteOne): never as a path in the batch.
    for (const k of block) if (k.folder) await one(k);
    const batch = block.filter((k) => !k.folder);
    if (!batch.length) continue;
    try {
      const vol = await liveVolume(ctx);
      const sent = new Date(Date.now());   // a record written after this is a later object's (forgetDeleted)
      const res = await api(ctx, 'DELETE', '/files', {}, { remove: batch.map((k) => k.path), auditedBySender: true });
      if (res.ok) {
        const kept = new Set<string>(((await res.json()) as { kept: string[] }).kept);
        for (const k of batch) if (!kept.has(k.path)) forget(vol.id, k.path, sent);
        continue;
      }
      const e = await fromApi(res);
      // A refusal about one path (not there, a folder with files, a path it will not take) is that key's: key by key.
      if (e.code !== 'NoSuchKey' && e.status !== 409 && e.status !== 400) throw e;
      for (const k of batch) await one(k);
    } catch (e) {
      for (const k of batch) k.fail(e);
    }
  }
}

async function deleteObjects(ctx: Ctx): Promise<Response> {
  const xml = await smallBody(ctx);
  if (!/<Delete[\s>]/.test(xml)) throw new S3Err(400, 'MalformedXML', 'the body is not a <Delete> document');
  // This small parser accepts only the SDK subset. Validate the entire
  // document before dispatch so a historical delete cannot target a live file.
  if (xml.includes('<!')) throw new S3Err(400, 'MalformedXML', 'unsupported XML construct');
  if (/<(?:[^<>\s:]+:)?VersionId\b/.test(xml.replaceAll('<VersionId>null</VersionId>', ''))) {
    throw new S3Err(400, 'InvalidArgument', 'Invalid version id specified');
  }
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
    const forgetting = forgetBatcher();
    // Block b's gate resolves once blocks 1..b each drew their token, in order.
    const gates: Promise<void>[] = [Promise.resolve()];
    const gate = (b: number): Promise<void> => {
      while (gates.length <= b) gates.push(gates[gates.length - 1]!.then(() => deleteWriteToken(ctx, deadline)));
      return gates[b]!;
    };
    const answer = async () => {
      await forgetting.flush();
      await auditDeleteObjects(ctx, results);
      let out = `<DeleteResult xmlns="${NS}">`;
      for (const r of results) {
        if (r.err) out += `<Error>${el('Key', r.key)}${el('Code', r.err.code)}${el('Message', r.err.message)}</Error>`;
        else if (!quiet) out += `<Deleted>${el('Key', r.key)}</Deleted>`;
      }
      return `${out}</DeleteResult>`;
    };
    const failed = (i: number) => (e: unknown) => { results[i]!.err = e instanceof S3Err ? e : new S3Err(500, 'InternalError', 'internal error'); };
    /** The key's path, when this call may delete it. */
    const mayDelete = async (key: string): Promise<{ path: string; folder: boolean }> => {
      const at = await storagePath(ctx, key);
      if (ctx.grant && !grantAllowsMutation(ctx.grant, key)) throw denied(`the credential reaches only keys under ${JSON.stringify(ctx.grant.prefix)}`);
      return at;
    };
    const vol = await ctx.volume().catch(() => null);
    if (vol && !isSharedfs(vol)) {
      const together: Parameters<typeof deleteTogether>[1] = [];
      for (const [i, r] of results.entries()) {
        try {
          const { path, folder } = await mayDelete(r.key);
          // What the files API would refuse for this path refuses this key alone, never the batch it would go in.
          assertNotLostFound(normalizeVolPath(path));
          together.push({ key: r.key, path, folder, fail: failed(i) });
        } catch (e) { failed(i)(e instanceof VolConflict || e instanceof VolPathError ? new S3Err(400, 'InvalidArgument', e.message) : e); }
      }
      await deleteTogether(ctx, together, forgetting.add, deadline);
      return answer();
    }
    let next = 0;
    const worker = async () => {
      for (let i = next++; i < results.length; i = next++) {
        try {
          await mayDelete(results[i]!.key);
          await gate(Math.floor(i / DELETE_KEYS_PER_TOKEN));
          await deleteOne(ctx, results[i]!.key, forgetting.add, true);
        } catch (e) { failed(i)(e); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(DELETES_IN_FLIGHT, keys.length) }, worker));
    return answer();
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
  // The call's own bucket is the record this call already read (volumeOnce), not one more read.
  const vol = bucket === ctx.bucket ? await ctx.volume() : await resolveVolume(ctx.auth.orgId, bucket);
  if (!vol) throw new S3Err(404, 'NoSuchBucket', 'the bucket (volume) does not exist');
  return writeToVolume({ ...ctx, bucket }, vol, path, segments, blocks);
}

/** writeWhole once the volume is known; `c.bucket` is the volume. */
async function writeToVolume(c: Ctx, vol: { fsType?: string | null }, path: string, segments: readonly Segment[], blocks: string[] | null): Promise<string> {
  const size = segments.reduce((n, sg) => n + sg.size, 0);
  // The sources' openers, taken once: the whole file reopened always reads
  // them, never a segment list that now holds `whole` itself (that reopened
  // itself without end and held the event loop).
  const match = c.req.headers.get('if-match');
  const none = c.req.headers.get('if-none-match');
  const overwrite = none === null;
  const sources = segments.map((sg) => sg.open);
  const whole = () => concat(sources);
  if (isSharedfs(vol) || size <= SINGLE_PUT_MAX_BYTES) {
    const b = await apiJson(c, 'PUT', '/files/content', { path, overwrite: String(overwrite) }, { headers: { ...(match !== null ? { 'if-match': match } : {}), 'content-length': String(size), 'content-type': 'application/octet-stream' }, body: whole() });
    return String(b.version ?? b.commit_id);
  }
  let base: string | undefined;
  if (match !== null) {
    const st = await statObject(c, path);
    if (!st.at || !match.split(',').some(v => ['*', quoted(st.version)].includes(v.trim()))) {
      throw new S3Err(412, 'PreconditionFailed', 'the destination changed');
    }
    base = st.at;
  }
  if (!overwrite) {
    base = (await statObject(c, '/')).at;
    if (!base) throw new S3Err(409, 'ConditionalRequestConflict', 'no base for create-only upload');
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
      return await sendPlan(c, path, size, send, all, overwrite, base);
    } catch (e) {
      if (!(e instanceof PlanLost) || attempt >= PLAN_ATTEMPTS) throw e instanceof PlanLost ? e.cause : e;
      console.warn(`[volume-s3] upload plan for ${logSafe(c.bucket + path)} lost (${logSafe((e.cause as any)?.message ?? e.cause)}); planning again`);
    }
  }

}

/** writeToVolume on a stand-in files API (`dispatch`), for tests. */
export function __writeToVolumeForTests(dispatch: Dispatch, vol: { fsType?: string | null }, path: string, segments: Segment[], blocks: string[] | null, headers?: Record<string, string>): Promise<string> {
  const c = { req: new Request('http://localhost', { headers }), dispatch, auth: { orgId: 'org_test', apiKeyId: null }, bucket: 'vol', fwd: new Headers(), volumeRead: () => null } as unknown as Ctx;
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
async function sendPlan(c: Ctx, path: string, size: number, segments: readonly Segment[], all: string[], overwrite: boolean, base?: string): Promise<string> {
  const plan = await apiJson(c, 'POST', '/files/upload', {}, { json: { overwrite, base_id: base, files: [{ path, size, blocks: all }] } });
  const missing = new Set<string>(plan.missing ?? []);
  const id = encodeURIComponent(String(plan.upload_id));
  const putSlots = slots(BLOCK_PUTS_IN_FLIGHT);
  const readSlots = slots(SEGMENTS_IN_FLIGHT);
  const claimed = new Set<string>();
  const sendSegment = async (sg: Segment, first: number) => {
    const count = Math.ceil(sg.size / BLOCK);
    const mine = all.slice(first, first + count).filter((sha) => missing.has(sha) && !claimed.has(sha));
    if (!mine.length) return;
    for (const sha of mine) claimed.add(sha);
    const want = new Set(mine);
    const sends: Promise<unknown>[] = [];
    let failed = false;
    let j = 0;
    for await (const b of blocksOf(sg.open())) {
      const sha = all[first + j]!;
      const expect = Math.min(BLOCK, size - (first + j) * BLOCK);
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
    // The index of each segment's first block. Not `base`: that is the commit
    // the upload lands on, sent again with the commit below, and a block count
    // in its place made every such commit a 400 (base_id must be a commit id).
    let firstBlock = 0;
    const work: Promise<void>[] = [];
    for (const sg of segments) {
      const at = firstBlock;
      work.push(readSlots.take().then((release) => sendSegment(sg, at).finally(release)));
      firstBlock += Math.ceil(sg.size / BLOCK);
    }
    const settled = await Promise.allSettled(work);
    const failed = settled.find((r) => r.status === 'rejected');
    if (failed) throw (failed as PromiseRejectedResult).reason;
    const res = await api(c, 'POST', `/files/upload/${id}/commit`, {}, { json: { base_id: base } });
    if (!res.ok) {
      const e = await fromApi(res);
      throw res.status === 404 || res.status === 410 ? new PlanLost(e) : e;
    }
    const { commit_id } = await res.json() as { commit_id: string };
    if (!commit_id) throw new S3Err(500, 'InternalError', 'missing upload commit');
    const st = await apiJson(c, 'GET', '/files/stat', { path, at: commit_id });
    return String(st.version ?? commit_id);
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
    for (const id of new URLSearchParams(raw.slice(qi + 1)).getAll('versionId')) versionOk(id);
    raw = raw.slice(0, qi);
  }
  let s: string;
  try { s = decodeURIComponent(raw).replace(/^\//, ''); } catch { throw new S3Err(400, 'InvalidArgument', 'x-amz-copy-source is not a valid /bucket/key'); }
  const i = s.indexOf('/');
  if (i <= 0 || i === s.length - 1) throw new S3Err(400, 'InvalidArgument', 'x-amz-copy-source must name /bucket/key');
  const bucket = s.slice(0, i);
  bucketOk(bucket);
  const key = s.slice(i + 1);
  // A scoped credential copies only from where it may read.
  const g = ctx.grant;
  if (g && (bucket.toLowerCase() !== ctx.bucket.toLowerCase() || !grantReaches(g, key))) throw denied('the copy source is outside what the credential reaches');
  return { bucket, key };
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
  const dst = await storagePath(ctx, ctx.key);
  if (dst.folder) throw new S3Err(400, 'InvalidRequest', 'a copy must name a file key, not a folder');
  // The destination's volume, read first: every files-API call on it below takes this read (api).
  await ctx.volume().catch(() => null);
  const from = await objectAt(ctx, src.key, src.bucket);
  if (from.folder) throw new S3Err(400, 'InvalidRequest', 'a copy source must be a file key, not a folder');
  // x-amz-metadata-directive: COPY (the default) keeps the source's
  // Content-Type, headers and metadata; REPLACE takes this request's. The
  // bytes are the source's either way, and so is a whole-object checksum.
  const directive = (ctx.req.headers.get('x-amz-metadata-directive') ?? 'COPY').toUpperCase();
  if (directive !== 'COPY' && directive !== 'REPLACE') throw new S3Err(400, 'InvalidArgument', 'x-amz-metadata-directive is COPY or REPLACE');
  const srcMeta = await metaOf(ctx, from.path, from.st, src.bucket);
  const kept = directive === 'REPLACE' ? metaFromRequest(writeHeaders(ctx)) : { contentType: srcMeta?.contentType ?? null, headers: srcMeta?.headers ?? {} };
  const dstMeta: S3ObjectMeta = { ...kept, checksum: srcMeta?.checksum?.type === 'FULL_OBJECT' ? srcMeta.checksum : null };
  await uploadAllowed(ctx, from.st.size, kept.contentType ?? (directive === 'COPY' ? contentType(src.key, false) : null));
  const answer = async (version: string) => {
    await remember(ctx, dst.path, version, dstMeta);
    return `<CopyObjectResult xmlns="${NS}">${el('LastModified', iso(Date.now()))}${el('ETag', quoted(version))}</CopyObjectResult>`;
  };
  const streamed = () => {
    if (from.st.size > COPY_OBJECT_MAX_BYTES) {
      throw new S3Err(400, 'InvalidRequest', `The specified copy source is larger than the maximum allowable size for a copy source: ${COPY_OBJECT_MAX_BYTES}; copy it with a multipart upload (UploadPartCopy by range)`);
    }
    const release = takePartSlot(ctx.auth.orgId, 'copy');
    return writeWhole(ctx, ctx.bucket, dst.path, [{ open: sourceStream(ctx, src.bucket, from.path, from.st), size: from.st.size }], null).finally(release);
  };
  const sameVolume = src.bucket.toLowerCase() === ctx.bucket.toLowerCase();
  // Refused before the answer starts: a too-large or over-slot copy is a plain error, not one inside a 200.
  if (!sameVolume || ctx.req.headers.has('if-match') || ctx.req.headers.has('if-none-match')) return slowXml(ctx, streamed().then(answer));
  const work = (async () => {
    let version: string;
    if (from.path === dst.path) {
      version = from.st.version;   // onto itself: the bytes stay; with REPLACE, the record changes
    } else {
      // The volume's own copy (a block volume shares the blocks); a shared
      // volume has none (422) and is streamed.
      const res = await api(ctx, 'POST', '/files/copy', {}, { json: { src: from.path, dst: dst.path, overwrite: true } });
      if (res.ok) {
        const { commit_id } = await res.json() as { commit_id: string };
        if (!commit_id) throw new S3Err(500, 'InternalError', 'missing copy commit');
        const st = await apiJson(ctx, 'GET', '/files/stat', { path: dst.path, at: commit_id });
        version = String(st.version ?? commit_id);
      } else if (res.status === 422) version = await streamed();
      else throw await fromApi(res);
    }
    return answer(version);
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
  // The record this call reads once (volumeOnce): uploadAllowed, writeWhole and
  // remember read the same one, not one more each.
  const vol = await ctx.volume();
  if (!vol) throw new S3Err(404, 'NoSuchBucket', 'the bucket (volume) does not exist');
  const confined = scopedVolumeIds(a.scopes);
  if (confined.length && !confined.includes(vol.id)) {
    throw new S3Err(403, 'AccessDenied', 'this API key is not scoped to this volume');
  }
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
  const { folder } = await storagePath(ctx, ctx.key);
  if (folder) throw new S3Err(400, 'InvalidRequest', 'a key ending in "/" is a folder: it holds no bytes');
  const vol = await writableVolume(ctx, true);
  const written = metaFromRequest(writeHeaders(ctx));
  await uploadAllowed(ctx, null, written.contentType);
  const algoRaw = ctx.req.headers.get('x-amz-checksum-algorithm')?.trim().toLowerCase();
  if (algoRaw && !isChecksumAlgo(algoRaw) && algoRaw !== 'crc64nvme') throw new S3Err(400, 'InvalidRequest', `x-amz-checksum-algorithm ${algoRaw} is not one of CRC32, CRC32C, SHA1, SHA256`);
  const checksumAlgo = algoRaw && isChecksumAlgo(algoRaw) ? algoRaw : undefined;
  const id = await createUpload(vol.orgId, vol.id, ctx.key, { contentType: written.contentType, headers: written.headers, ...(checksumAlgo ? { checksumAlgo } : {}) });
  if (!id) throw new S3Err(503, 'SlowDown', 'this volume has too many multipart uploads open; complete or abort some');
  return xmlResponse(xmlDoc(`<InitiateMultipartUploadResult xmlns="${NS}">${el('Bucket', ctx.bucket)}${el('Key', ctx.key)}${el('UploadId', id)}</InitiateMultipartUploadResult>`),
    200, checksumAlgo ? { 'x-amz-checksum-algorithm': checksumAlgo.toUpperCase(), 'x-amz-checksum-type': 'COMPOSITE' } : {});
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

/** A write's headers, with the x-amz-meta-* a presigned URL carries in its query as headers. */
function writeHeaders(ctx: Ctx): Headers {
  if (!ctx.sig.presigned) return ctx.req.headers;
  const h = new Headers(ctx.req.headers);
  for (const [k, v] of ctx.q) if (k.startsWith('x-amz-meta-') && !h.has(k)) h.set(k, v);
  return h;
}

const XML_ALGO: Record<ChecksumAlgo, string> = { crc32: 'ChecksumCRC32', crc32c: 'ChecksumCRC32C', sha1: 'ChecksumSHA1', sha256: 'ChecksumSHA256' };
const partChecksumXml = (p: PartInfo) => (p.checksum ? el(XML_ALGO[p.checksum.algo], p.checksum.value) : '');

/**
 * A part of `size` bytes may be staged: with this upload's other parts it is
 * no bigger than the largest object the bucket takes, and with every part
 * staged under the volume's open uploads it fits the volume's size. Returns
 * the most bytes the part may then hold (putPart's cap).
 */
async function partFits(ctx: Ctx, vol: VolumeRecord, id: string, n: number, size: number): Promise<number> {
  const staged = await stagedBytes(vol.orgId, vol.id);
  await uploadAllowed(ctx, uploadStaged(staged, id, n) + size, undefined);
  const cap = volumeSizeCap(vol);
  if (!(cap > 0)) return Infinity;
  const room = cap - volumeStagedExcept(staged, id, n);
  if (size > room) {
    throw new S3Err(403, 'QuotaExceeded', `the volume's open multipart uploads would stage more than its size (${cap} bytes); complete or abort some`);
  }
  return room;
}

async function uploadPart(ctx: Ctx): Promise<Response> {
  const { vol, id, meta } = await liveUpload(ctx);
  const n = partNumber(ctx);
  if (ctx.req.headers.has('x-amz-copy-source')) {
    // UploadPartCopy: the part's bytes from a file (a range of one).
    const src = copySource(ctx);
    const from = await objectAt(ctx, src.key, src.bucket);
    if (from.folder) throw new S3Err(400, 'InvalidRequest', 'a copy source must be a file key');
    const range = partCopyRange(ctx.req.headers.get('x-amz-copy-source-range'), from.st.size);
    const room = await partFits(ctx, vol, id, n, range.end - range.start + 1);
    const release = takePartSlot(vol.orgId, 'copy');
    const work = putPart(vol.orgId, vol.id, id, n, sourceStream(ctx, src.bucket, from.path, from.st, range)(), Math.min(PART_COPY_MAX_BYTES, room), meta.checksumAlgo)
      .then((p) => `<CopyPartResult xmlns="${NS}">${el('LastModified', iso(p.at))}${el('ETag', quoted(p.etag))}${partChecksumXml(p)}</CopyPartResult>`)
      .finally(release);
    return slowXml(ctx, work);
  }
  const w = watchedBody(ctx);
  if (w.length === null) throw new S3Err(411, 'MissingContentLength', 'a part needs a Content-Length');
  const room = await partFits(ctx, vol, id, n, w.length);
  // The upload's algorithm, else the one this part declares: what a composite is made of.
  const algo = meta.checksumAlgo ?? w.algo;
  if (meta.checksumAlgo && w.algo && w.algo !== meta.checksumAlgo) {
    throw new S3Err(400, 'InvalidRequest', `the upload was created with checksum algorithm ${meta.checksumAlgo.toUpperCase()}; this part carries ${w.algo.toUpperCase()}`);
  }
  const release = takePartSlot(vol.orgId, 'upload');
  let p: PartInfo;
  try {
    // Counted here too: the ingress cap is the only other bound on a part's bytes.
    p = await putPart(vol.orgId, vol.id, id, n, w.body, Math.min(MAX_REQUEST_BODY_BYTES, room), algo);
  } catch (e) {
    throw bodyFailure(w.failure()) ?? e;
  } finally {
    release();
  }
  return new Response(null, { status: 200, headers: { etag: quoted(p.etag), ...(p.checksum ? { [`x-amz-checksum-${p.checksum.algo}`]: p.checksum.value } : {}) } });
}

async function completeMultipart(ctx: Ctx): Promise<Response> {
  const { vol, id, meta } = await liveUpload(ctx);
  const { path } = await storagePath(ctx, ctx.key);
  const xml = await smallBody(ctx);
  const asked: Array<{ n: number; etag: string; checksum?: string }> = [];
  for (const m of xml.matchAll(/<Part>([\s\S]*?)<\/Part>/g)) {
    const n = /<PartNumber>\s*(\d+)\s*<\/PartNumber>/.exec(m[1]!);
    const e = /<ETag>([\s\S]*?)<\/ETag>/.exec(m[1]!);
    if (!n || !e) throw new S3Err(400, 'MalformedXML', 'each <Part> needs a <PartNumber> and an <ETag>');
    const c = /<Checksum(?:CRC32C?|SHA1|SHA256)>([\s\S]*?)<\/Checksum(?:CRC32C?|SHA1|SHA256)>/.exec(m[1]!);
    asked.push({ n: Number(n[1]), etag: unquoted(unesc(e[1]!)), ...(c ? { checksum: unesc(c[1]!).trim() } : {}) });
  }
  if (!asked.length) throw new S3Err(400, 'MalformedXML', 'a CompleteMultipartUpload names at least one part');
  for (let i = 1; i < asked.length; i++) if (asked[i]!.n <= asked[i - 1]!.n) throw new S3Err(400, 'InvalidPartOrder', 'parts must be listed in ascending order');
  const have = new Map((await partInfos(vol.orgId, vol.id, id)).map((p) => [p.n, p]));
  const parts = asked.map((a) => {
    const p = have.get(a.n);
    if (!p || p.etag !== a.etag) throw new S3Err(400, 'InvalidPart', `part ${a.n} was not uploaded with that ETag`);
    if (a.checksum !== undefined && p.checksum?.value !== a.checksum) throw new S3Err(400, 'InvalidPart', `part ${a.n} was not uploaded with that checksum`);
    return p;
  });
  const size = parts.reduce((s, p) => s + p.size, 0);
  await uploadAllowed(ctx, size, undefined);
  // The composite checksum, when every part has one of one algorithm (S3's: the
  // algorithm over the parts' digests, then "-<parts>").
  const algo = parts[0]!.checksum?.algo;
  const checksum: S3Checksum | null = algo && parts.every((p) => p.checksum?.algo === algo)
    ? { algo, value: compositeChecksum(algo, parts.map((p) => p.checksum!.value)), type: 'COMPOSITE' }
    : null;
  if (meta.checksumAlgo && !checksum) throw new S3Err(400, 'InvalidRequest', `the upload was created with checksum algorithm ${meta.checksumAlgo.toUpperCase()}, and not every part carries one`);
  // The parts' own block hashes are the file's when every part but the last
  // is a whole number of blocks (every common client's part size is).
  const aligned = parts.every((p, i) => i === parts.length - 1 || p.size % BLOCK === 0);
  const blocks = aligned ? parts.flatMap((p) => p.blocks) : null;
  const work = (async () => {
    const version = await writeWhole(ctx, ctx.bucket, path, parts.map((p) => ({ open: () => partStream(vol.orgId, vol.id, id, p), size: p.size })), blocks);
    await remember(ctx, path, version, { contentType: meta.contentType ?? null, headers: meta.headers ?? {}, checksum });
    await dropUpload(vol.orgId, vol.id, id).catch((e) => console.warn(`[volume-s3] upload ${id} written, its parts not deleted: ${logSafe(e?.message ?? e)}`));
    const ck = checksum ? `${el(XML_ALGO[checksum.algo], checksum.value)}${el('ChecksumType', 'COMPOSITE')}` : '';
    return `<CompleteMultipartUploadResult xmlns="${NS}">${el('Location', `/${ctx.bucket}/${ctx.key}`)}${el('Bucket', ctx.bucket)}${el('Key', ctx.key)}${el('ETag', quoted(version))}${ck}</CompleteMultipartUploadResult>`;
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
  for (const p of page) out += `<Part>${el('PartNumber', p.n)}${el('LastModified', iso(p.at))}${el('ETag', quoted(p.etag))}${el('Size', p.size)}${partChecksumXml(p)}</Part>`;
  return xmlResponse(xmlDoc(`${out}</ListPartsResult>`));
}

async function listUploads(ctx: Ctx): Promise<Response> {
  const vol = await writableVolume(ctx);
  const prefix = ctx.q.get('prefix') ?? '';
  const ups = (await openUploads(vol.orgId, vol.id)).filter((u) => u.meta && u.meta.key.startsWith(prefix) && (!ctx.grant || grantReaches(ctx.grant, u.meta.key)));
  let out = `<ListMultipartUploadsResult xmlns="${NS}">${el('Bucket', ctx.bucket)}<KeyMarker></KeyMarker><UploadIdMarker></UploadIdMarker>${el('MaxUploads', 1000)}${el('IsTruncated', false)}`;
  for (const u of ups) out += `<Upload>${el('Key', u.meta!.key)}${el('UploadId', u.id)}${el('Initiated', iso(u.meta!.created))}<StorageClass>STANDARD</StorageClass></Upload>`;
  return xmlResponse(xmlDoc(`${out}</ListMultipartUploadsResult>`));
}

// ── lifecycle and the record GC ─────────────────────────────────────────────
//
// A volume's lifecycle rules (vol/s3Config.ts) applied by the region leader.
// Only S3 objects expire: a key S3 wrote (a volume_s3_objects row) whose file
// is still the version S3 wrote, aged by when S3 wrote it, as S3 ages an
// object by its creation. A file a mount or the files API wrote, or changed
// since S3 wrote it, never expires, whatever its mtime (tar, cp -p and rsync
// keep old ones; PATCH sets one). The deletion is the files API's own (as the
// volume's org: audited and versioned as any other), and the org pays for it
// as DeleteObjects does: every DELETE_KEYS_PER_TOKEN deletions draw one S3
// write, waited for, so a sweep never runs past the org's S3 write budget. A
// multipart upload older than AbortIncompleteMultipartUpload.Days is dropped
// (every upload is dropped at 24 h regardless, vol/s3Multipart.ts).
//
// Bounded a run: LIFECYCLE_DELETES_PER_RUN in all, LIFECYCLE_DELETES_PER_VOLUME
// a volume, LIFECYCLE_RUN_MAX_MS; volumes take turns, so one busy bucket never
// keeps the rest from theirs, and a volume with more to expire goes on next run.
//
// The same loop runs the record GC (gcS3Objects): the rows of deleted volumes,
// GC_FORGET_PER_RUN a run, and GC_VERIFY_PER_RUN rows of live volumes checked
// against their file (gone, or another version: the row goes), walking the
// table in key order a batch a run.

export const LIFECYCLE_EVERY_MS = 10 * 60_000;
export const LIFECYCLE_DELETES_PER_RUN = 5_000;
export const LIFECYCLE_DELETES_PER_VOLUME = 1_000;
/** A run stops starting new work after this; the next run goes on from there. */
export const LIFECYCLE_RUN_MAX_MS = 5 * 60_000;
let lifecycleRunMaxMs = LIFECYCLE_RUN_MAX_MS;
export function __setLifecycleRunMaxMsForTests(ms: number): void { lifecycleRunMaxMs = ms; }
export const GC_FORGET_PER_RUN = 20_000;
export const GC_VERIFY_PER_RUN = 1_000;
const LIFECYCLE_PAGE = 500;
const DAY_MS = 86_400_000;
/** The volume a run starts at: runs take turns. */
let lifecycleStart = 0;
/** Where the record GC's walk stopped: (volume, path), '' to start over. */
let gcCursor = { volumeId: '', path: '' };

export type LifecycleRun = { volumes: number; deleted: number; aborted: number; failed: number; kept: number; paced_ms: number };
export type GcRun = { forgotten_deleted_volumes: number; verified: number; forgotten_stale: number };

/** A system context for the volume `v` of its org, for the files API. */
function systemCtx(dispatch: Dispatch, v: { id: string; orgId: string }, vol?: VolumeRecord): Ctx {
  const auth = { orgId: v.orgId, apiKeyId: null, role: 'org' } as AuthCtx;
  const fwd = new Headers({ 'user-agent': 'platinum-s3-lifecycle' });
  // volumeRead: none, so the files API reads the volume itself (`v` may be only its id and org).
  return { dispatch, auth, bucket: v.id, fwd, grant: null, volume: () => Promise.resolve(vol ?? (v as unknown as VolumeRecord)), volumeRead: () => null } as unknown as Ctx;
}

/** The file's version now, or null when there is no file there. */
async function versionNow(ctx: Ctx, path: string): Promise<string | null> {
  try {
    const st = await statObject(ctx, path);
    return st.type === 'file' ? st.version : null;
  } catch (e) {
    if (e instanceof S3Err && (e.code === 'NoSuchKey' || e.code === 'NoSuchBucket')) return null;
    throw e;
  }
}

/** One pass over every volume in this region with lifecycle rules. `now` is the clock the ages are read against. */
export async function sweepS3Lifecycle(dispatch: Dispatch, now = Date.now()): Promise<LifecycleRun> {
  const out: LifecycleRun = { volumes: 0, deleted: 0, aborted: 0, failed: 0, kept: 0, paced_ms: 0 };
  const rows = await db.select({ id: volumes.id, orgId: volumes.orgId, name: volumes.name, s3Config: volumes.s3Config }).from(volumes)
    .where(and(isNull(volumes.deletedAt), eq(volumes.driver, 'vold'), sql`${volumes.s3Config} -> 'lifecycle' IS NOT NULL`));
  rows.sort((a, b) => (a.id < b.id ? -1 : 1));
  const first = rows.length ? lifecycleStart++ % rows.length : 0;
  const deadline = Date.now() + lifecycleRunMaxMs;
  for (const v of [...rows.slice(first), ...rows.slice(0, first)]) {
    if (out.deleted >= LIFECYCLE_DELETES_PER_RUN || Date.now() > deadline) break;
    const rules = (v.s3Config as S3Config | null)?.lifecycle?.filter((r) => r.enabled) ?? [];
    if (!rules.length) continue;
    out.volumes++;
    const ctx = systemCtx(dispatch, v);
    const budget = { left: Math.min(LIFECYCLE_DELETES_PER_VOLUME, LIFECYCLE_DELETES_PER_RUN - out.deleted), drawn: 0 };
    for (const [i, r] of rules.entries()) {
      try {
        if (r.expiration_days !== undefined) await expireRule(ctx, v.id, (v.s3Config as S3Config).mapped_keys ?? [], r.prefix, new Date(now - r.expiration_days * DAY_MS), out, budget, deadline);
        if (r.abort_incomplete_multipart_upload_days !== undefined) {
          const cutoff = now - r.abort_incomplete_multipart_upload_days * DAY_MS;
          for (const u of await openUploads(v.orgId, v.id).catch(() => [])) {
            if (u.meta && u.meta.key.startsWith(r.prefix) && u.meta.created < cutoff) {
              await dropUpload(v.orgId, v.id, u.id).then(() => out.aborted++, () => out.failed++);
            }
          }
        }
      } catch (e) {
        out.failed++;
        console.warn(`[volume-s3] lifecycle of volume ${v.id} rule ${i}: ${logSafe((e as any)?.message ?? e)}`);
      }
    }
  }
  return out;
}

/** The org write a block of DELETE_KEYS_PER_TOKEN sweep deletions costs, waited for; false once the run's deadline would pass. */
async function lifecycleWriteToken(ctx: Ctx, deadline: number, out: LifecycleRun): Promise<boolean> {
  const t0 = Date.now();
  try {
    await deleteWriteToken(ctx, deadline);
    return true;
  } catch {
    return false;
  } finally {
    out.paced_ms += Date.now() - t0;
  }
}

async function expireRule(ctx: Ctx, volumeId: string, mapped: string[], prefix: string, cutoff: Date, out: LifecycleRun, budget: { left: number; drawn: number }, deadline: number): Promise<void> {
  let after = '';
  for (;;) {
    const page = await objectsWrittenBefore(volumeId, `/${prefix}`, cutoff, after, LIFECYCLE_PAGE, mapped);
    for (const row of page) {
      if (budget.left <= 0 || Date.now() > deadline) return;
      after = row.path;
      // Still the file S3 wrote? Changed or gone outside S3: not an S3 object any more; the file stays.
      const now = await versionNow(ctx, row.path);
      if (now !== row.version) {
        out.kept++;
        await forgetIfVersion(volumeId, row.path, row.version).catch(() => {});
        continue;
      }
      // Paced as DeleteObjects is: one org write per DELETE_KEYS_PER_TOKEN deletions.
      if (budget.drawn % DELETE_KEYS_PER_TOKEN === 0 && !(await lifecycleWriteToken(ctx, deadline, out))) return;
      budget.drawn++;
      try {
        const res = await api(ctx, 'DELETE', '/files', { path: row.path }, { headers: { 'x-pt-if-version': row.version } });
        if (res.status === 412 || res.status === 409) { out.kept++; continue; }
        if (!res.ok) throw await fromApi(res);
        await forgetIfVersion(volumeId, row.path, row.version).catch(() => {});
        out.deleted++;
        budget.left--;
      } catch {
        out.failed++;
      }
    }
    if (page.length < LIFECYCLE_PAGE) return;
  }
}

/**
 * One bounded pass of the record GC: rows of deleted volumes (up to
 * GC_FORGET_PER_RUN), then GC_VERIFY_PER_RUN rows of live volumes checked
 * against their file, from where the last pass stopped.
 */
export async function gcS3Objects(dispatch: Dispatch): Promise<GcRun> {
  const out: GcRun = { forgotten_deleted_volumes: 0, verified: 0, forgotten_stale: 0 };
  out.forgotten_deleted_volumes = await forgetDeletedVolumesObjects(GC_FORGET_PER_RUN);
  const rows = await objectsAfter(gcCursor, GC_VERIFY_PER_RUN);
  gcCursor = rows.length < GC_VERIFY_PER_RUN ? { volumeId: '', path: '' } : { volumeId: rows[rows.length - 1]!.volumeId, path: rows[rows.length - 1]!.path };
  for (const r of rows) {
    out.verified++;
    try {
      const now = await versionNow(systemCtx(dispatch, { id: r.volumeId, orgId: r.orgId }), r.path);
      if (now !== r.version) { await forgetIfVersion(r.volumeId, r.path, r.version); out.forgotten_stale++; }
    } catch {
      // Unknown (the volume did not answer): kept; the next cycle asks again.
    }
  }
  return out;
}

/** Run sweepS3Lifecycle, then gcS3Objects, every LIFECYCLE_EVERY_MS while this process is the region leader. */
export function startVolumeS3LifecycleLoop(isLeader: () => boolean, dispatch: Dispatch, everyMs = LIFECYCLE_EVERY_MS): () => void {
  let running = false;
  const t = setInterval(() => {
    if (running || !isLeader()) return;
    running = true;
    (async () => {
      const r = await sweepS3Lifecycle(dispatch);
      if (r.deleted || r.aborted || r.failed) console.log(`[volume-s3] lifecycle: ${r.deleted} expired, ${r.kept} kept (changed outside S3), ${r.aborted} uploads aborted, ${r.failed} failed, over ${r.volumes} volumes, ${r.paced_ms} ms waiting on the write budget`);
      const g = await gcS3Objects(dispatch);
      if (g.forgotten_deleted_volumes || g.forgotten_stale) console.log(`[volume-s3] record GC: ${g.forgotten_deleted_volumes} rows of deleted volumes, ${g.forgotten_stale} of ${g.verified} checked stale`);
    })()
      .catch((e) => console.warn(`[volume-s3] lifecycle run failed: ${logSafe((e as any)?.message ?? e)}`))
      .finally(() => { running = false; });
  }, everyMs);
  t.unref?.();
  return () => clearInterval(t);
}
