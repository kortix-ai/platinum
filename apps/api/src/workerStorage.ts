// WORKER STORAGE: an S3 endpoint over ONE worker's folder, so stock celld
// tooling deploys to Platinum.
//
//   celld deploy . --bucket s3://<worker> --endpoint https://api.platinum.dev/v1/worker-storage
//
// `celld deploy` is 3,700 lines of upstream logic — bundling, assets, queue
// consumer attachments, Python, Wasm, container images, a compare-and-swap on
// the pointer — and every celld release moves it. The Workers API reproduced a
// sliver of it (one module, three binding types) and could not express KV, R2,
// queues, workflows, D1, assets or crons at all. Serving S3 instead lets the
// real deploy do the work, byte for byte what a self-hosted fleet gets; it also
// makes `celld r2 …`, `celld cell list` and `celld cell gc --dry-run` work.
//
// The bucket a caller names IS a worker, and the credential is minted for that
// one worker (POST /v1/workers/:name/storage-credentials): every key is fenced
// under orgs/<org>/workers/<worker>/ — the same folder the host roots the
// worker's cells at (hosts/host-agent/cmd/host-agent/cell_s3_forward.go). The
// fence is a port of that gateway's, rule for rule, because both write keys the
// other reads: if they normalised a key differently, a deploy would land where
// no node looks.
//
// A worker's folder is the tenant's own: what a credential can do here is what
// celld itself does there, and the worst it can reach is that worker's state.
import { createHmac, timingSafeEqual, createHash } from 'node:crypto';
import { isNull, and, eq } from 'drizzle-orm';

export const WORKER_STORAGE_PATH = '/v1/worker-storage';
export const WORKER_STORAGE_REGION = 'platinum';
const AKID_PREFIX = 'PTW1';
export const CREDENTIAL_TTL_DEFAULT_S = 3600;
export const CREDENTIAL_TTL_MAX_S = 12 * 3600;
const WORKER = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ORG = /^[A-Za-z0-9_-]{1,128}$/;

// ── credentials ─────────────────────────────────────────────────────────────
//
// Stateless: the access key id CARRIES its scope and expiry, and the secret is
// an HMAC of the id under a key derived from the CP's own secret. Nothing is
// stored, and nothing can be forged — changing one byte of the scope changes
// the secret a signature has to be made with. Revocation is the expiry, the
// minting API key (a credential minted by a key dies with that key), and the
// Worker itself: deleting it revokes every credential issued before the delete.

const DEV_ROOT = 'dev-worker-storage-root-change-in-production';
function rootSecret(): string {
  const s = process.env.PT_BAUTH_SECRET;
  if (s) return s;
  if (process.env.PT_PRODUCTION === '1') throw new Error('PT_BAUTH_SECRET is required to sign worker storage credentials');
  return DEV_ROOT;
}
function signingKey(): Buffer {
  return createHmac('sha256', rootSecret()).update('platinum/worker-storage/v1').digest();
}

const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function b32encode(bytes: Uint8Array): string {
  let out = '', bits = 0, acc = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(acc >> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(acc << (5 - bits)) & 31];
  return out;
}
function b32decode(s: string): Uint8Array | null {
  const out: number[] = [];
  let bits = 0, acc = 0;
  for (const ch of s) {
    const v = B32.indexOf(ch);
    if (v < 0) return null;
    acc = (acc << 5) | v; bits += 5;
    if (bits >= 8) { out.push((acc >> (bits - 8)) & 255); bits -= 8; }
  }
  return new Uint8Array(out);
}

export type WorkerStorageGrant = {
  orgId: string;
  worker: string;
  expiresAt: number;            // unix seconds
  apiKeyId: string | null;      // the key that minted it; revoking the key revokes this
  userId: string | null;
  // When it was minted, ms. Deleting the Worker revokes every credential issued
  // at or before the delete (config.ts workerDeletedAt). A key minted before
  // this field existed has none: it reads as issued at the earliest moment its
  // expiry allows (expiresAt - CREDENTIAL_TTL_MAX_S), so a delete never misses it.
  issuedAt?: number;
};

export function mintWorkerStorageCredential(g: WorkerStorageGrant) {
  if (!ORG.test(g.orgId) || !WORKER.test(g.worker)) throw new Error('unusable org or worker for a storage credential');
  const payload = JSON.stringify({ o: g.orgId, w: g.worker, x: g.expiresAt, k: g.apiKeyId, u: g.userId, i: g.issuedAt ?? Date.now() });
  const accessKeyId = AKID_PREFIX + b32encode(new TextEncoder().encode(payload));
  return { accessKeyId, secretAccessKey: secretFor(accessKeyId) };
}

function secretFor(accessKeyId: string): string {
  return createHmac('sha256', signingKey()).update(accessKeyId).digest('hex');
}

/** The grant an access key id names, or null. Does NOT check the expiry or the signature. */
export function parseWorkerStorageAccessKey(accessKeyId: string): WorkerStorageGrant | null {
  if (!accessKeyId.startsWith(AKID_PREFIX)) return null;
  const raw = b32decode(accessKeyId.slice(AKID_PREFIX.length));
  if (!raw) return null;
  try {
    const p = JSON.parse(new TextDecoder().decode(raw));
    if (typeof p?.o !== 'string' || !ORG.test(p.o) || typeof p?.w !== 'string' || !WORKER.test(p.w) || !Number.isSafeInteger(p?.x)) return null;
    const issuedAt = Number.isSafeInteger(p.i) && p.i > 0 ? p.i : (p.x - CREDENTIAL_TTL_MAX_S) * 1000;
    return { orgId: p.o, worker: p.w, expiresAt: p.x, apiKeyId: typeof p.k === 'string' ? p.k : null, userId: typeof p.u === 'string' ? p.u : null, issuedAt };
  } catch { return null; }
}

/** A credential issued at or before its Worker's last deletion names a Worker that no longer exists. */
export function grantPredatesDeletion(g: WorkerStorageGrant, deletedAt: number | null): boolean {
  if (deletedAt == null) return false;
  const issued = g.issuedAt ?? (g.expiresAt - CREDENTIAL_TTL_MAX_S) * 1000;
  return issued <= deletedAt;
}

// ── SigV4 verification ──────────────────────────────────────────────────────
//
// Header auth only (celld's client never presigns), the payload hash a hex
// digest or UNSIGNED-PAYLOAD (no aws-chunked: celld does not stream-sign), and
// every ambiguity refused rather than resolved — two spellings of one field are
// how a verifier and a forwarder come to read different requests. One answer
// for every failure, so a probe learns nothing about which half was wrong.

const hex = (b: Buffer) => b.toString('hex');
const sha256Hex = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const hmac = (key: Buffer | string, v: string) => createHmac('sha256', key).update(v).digest();

/** RFC 3986 encoding as SigV4 wants it: everything but unreserved, `~` included. */
export function awsEncode(v: string): string {
  return encodeURIComponent(v).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function canonicalQuery(search: URLSearchParams): string {
  const parts: string[] = [];
  for (const [k, v] of search) parts.push(`${awsEncode(k)}=${awsEncode(v)}`);
  return parts.sort().join('&');
}

type VerifiedRequest = { grant: WorkerStorageGrant };

export function verifyWorkerStorageSignature(req: Request, now = Date.now()): VerifiedRequest | null {
  const h = req.headers;
  const auth = h.get('authorization') ?? '';
  // A comma inside a header value is how the Headers API reports a repeat.
  if (!auth.startsWith('AWS4-HMAC-SHA256 ') || auth.indexOf('AWS4-HMAC-SHA256', 1) >= 0) return null;
  const fields = new Map<string, string>();
  for (const part of auth.slice('AWS4-HMAC-SHA256 '.length).split(',')) {
    const i = part.indexOf('=');
    if (i < 0) return null;
    const k = part.slice(0, i).trim();
    if (fields.has(k)) return null;
    fields.set(k, part.slice(i + 1).trim());
  }
  const cred = (fields.get('Credential') ?? '').split('/');
  const signedHeaders = fields.get('SignedHeaders') ?? '';
  const signature = fields.get('Signature') ?? '';
  if (cred.length !== 5 || cred[3] !== 's3' || cred[4] !== 'aws4_request' || !signedHeaders || !/^[0-9a-f]{64}$/.test(signature)) return null;
  const [accessKeyId, scopeDate, region] = cred;
  if (region !== WORKER_STORAGE_REGION) return null;
  const grant = parseWorkerStorageAccessKey(accessKeyId);
  if (!grant || grant.expiresAt * 1000 <= now) return null;

  const amzDate = h.get('x-amz-date') ?? '';
  if (!/^\d{8}T\d{6}Z$/.test(amzDate) || amzDate.slice(0, 8) !== scopeDate) return null;
  const t = Date.UTC(+amzDate.slice(0, 4), +amzDate.slice(4, 6) - 1, +amzDate.slice(6, 8), +amzDate.slice(9, 11), +amzDate.slice(11, 13), +amzDate.slice(13, 15));
  if (now - t > 15 * 60_000 || t - now > 5 * 60_000) return null;
  const payload = h.get('x-amz-content-sha256') ?? '';
  if (payload !== 'UNSIGNED-PAYLOAD' && !/^[0-9a-f]{64}$/.test(payload)) return null;

  const names = signedHeaders.split(';');
  let prev = '';
  let canonHeaders = '';
  for (const n of names) {
    if (!n || n !== n.toLowerCase() || n <= prev) return null;   // sorted, lower-case, no repeats
    prev = n;
    // Host is the request's own: a Fetch Request does not carry it as a header,
    // and Bun.serve's does. Either way it is what the client dialed and signed.
    const v = n === 'host' ? (h.get('host') ?? new URL(req.url).host) : h.get(n);
    if (v === null) return null;
    canonHeaders += `${n}:${v.trim().replace(/\s+/g, ' ')}\n`;
  }
  for (const must of ['host', 'x-amz-date', 'x-amz-content-sha256']) if (!names.includes(must)) return null;

  const url = new URL(req.url);
  const canonical = [req.method, url.pathname || '/', canonicalQuery(url.searchParams), canonHeaders, signedHeaders, payload].join('\n');
  const scope = `${scopeDate}/${region}/s3/aws4_request`;
  const sts = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256Hex(canonical)}`;
  let k = hmac('AWS4' + secretFor(accessKeyId), scopeDate);
  k = hmac(k, region); k = hmac(k, 's3'); k = hmac(k, 'aws4_request');
  const want = Buffer.from(hex(hmac(k, sts)));
  const got = Buffer.from(signature);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  return { grant };
}

// ── the fence ───────────────────────────────────────────────────────────────
//
// Ported from cellS3ScopeKey (cell_s3_gateway.go): `..` and NUL are REFUSED,
// empty and `.` segments are DROPPED. Refuse rather than resolve, because a
// resolver and a checker that disagree about one encoding is where traversal
// bugs live; drop the harmless ones, because `a//b` and `a/./b` name `a/b` at
// every S3 implementation and the host gateway reads them that way.

export const workerRoot = (orgId: string, worker: string) => `orgs/${orgId}/workers/${worker}/`;

export function scopeWorkerKey(root: string, raw: string): string {
  if (raw.includes('\0')) throw new Error('key contains NUL');
  const out: string[] = [];
  for (const s of raw.replace(/^\//, '').split('/')) {
    if (s === '' || s === '.') continue;
    if (s === '..') throw new Error('key escapes its prefix');
    out.push(s);
  }
  return root + out.join('/');
}

/** A LIST prefix: may name a partial segment, so the directory part is scoped and the tail re-attached. */
export function scopeWorkerPrefix(root: string, raw: string): string {
  if (raw === '') return root;
  const i = raw.lastIndexOf('/');
  const dir = i >= 0 ? raw.slice(0, i + 1) : '';
  const tail = i >= 0 ? raw.slice(i + 1) : raw;
  let scoped = scopeWorkerKey(root, dir);
  if (!scoped.endsWith('/')) scoped += '/';
  return scoped + tail;
}


/**
 * Refused outright: each reaches something the path fence cannot see (see cell_s3_forward.go).
 * The object-lock headers would put a retention or legal hold on an object in a
 * bucket every org shares, past the Worker's and the org's deletion.
 */
const FORBIDDEN_REQUEST_HEADERS = new Set([
  'x-amz-copy-source', 'x-amz-acl', 'x-amz-grant-read', 'x-amz-grant-write',
  'x-amz-grant-read-acp', 'x-amz-grant-write-acp', 'x-amz-grant-full-control',
  'x-amz-object-lock-mode', 'x-amz-object-lock-retain-until-date', 'x-amz-object-lock-legal-hold',
  'x-amz-bypass-governance-retention',
]);

/**
 * Every query parameter forwarded: the host gateway's list, rule for rule
 * (cell_s3_forward.go cellS3AllowedQuery). An object get/put/list/delete and a
 * multipart upload need nothing else. Every other name is an S3 sub-resource,
 * and several are dangerous on a shared bucket: `PUT k?acl` makes an object
 * public, `?retention` / `?legal-hold` lock it against deletion, `?tagging`
 * writes tags, and a GET of the bucket's `?policy` / `?acl` / `?lifecycle` /
 * `?cors` reads configuration that belongs to no tenant. 2026-11-18 review:
 * this gateway checked the method only, and forwarded all of them.
 */
const ALLOWED_QUERY = new Set([
  'list-type', 'prefix', 'delimiter', 'continuation-token', 'start-after', 'max-keys', 'encoding-type', 'fetch-owner',
  'marker', 'key-marker', 'upload-id-marker', 'max-uploads',
  'uploads', 'uploadId', 'partNumber', 'part-number-marker', 'max-parts',
  'versionId', 'delete', 'x-id',
  'response-content-type', 'response-content-disposition', 'response-content-encoding',
  'response-content-language', 'response-cache-control', 'response-expires',
]);

/** The first query parameter this gateway does not forward, or null. */
export function queryRefusal(q: URLSearchParams): string | null {
  for (const k of q.keys()) if (!ALLOWED_QUERY.has(k)) return k;
  return null;
}
/** Ours, not the provider's: the caller's signature, and hop-by-hop. */
const STRIPPED_REQUEST_HEADERS = new Set([
  'authorization', 'x-amz-date', 'x-amz-content-sha256', 'host', 'connection',
  'transfer-encoding', 'expect', 'content-length', 'x-forwarded-for', 'x-forwarded-proto',
  'x-forwarded-host', 'x-real-ip', 'cf-connecting-ip', 'cf-ray', 'cf-ipcountry', 'cf-visitor', 'cdn-loop',
]);
const STRIPPED_RESPONSE_HEADERS = new Set([
  'connection', 'transfer-encoding', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'upgrade', 'x-amz-request-id', 'x-amz-id-2',
]);

export function operationAllowed(method: string, key: string, q: URLSearchParams): string | null {
  switch (method) {
    case 'GET': case 'HEAD': return null;
    case 'PUT': return key ? null : 'bucket-level PUT is not forwarded';
    case 'DELETE': return key ? null : 'bucket-level DELETE is not forwarded';
    case 'POST':
      if (q.has('delete')) return key ? 'DeleteObjects is a bucket-level request' : null;
      if (q.has('uploads') || q.has('uploadId')) return key ? null : 'multipart is an object-level request';
      return 'unsupported POST';
    default: return 'unsupported method';
  }
}

// ── XML ─────────────────────────────────────────────────────────────────────

const unescapeXml = (s: string) => s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_, e: string) =>
  e === 'amp' ? '&' : e === 'lt' ? '<' : e === 'gt' ? '>' : e === 'quot' ? '"' : e === 'apos' ? "'"
    : String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)));
const escapeXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const KEY_ELEMENTS = ['Key', 'Prefix', 'KeyMarker', 'NextKeyMarker', 'StartAfter', 'Marker', 'NextMarker'];
/** Elements that END in a key: an error's /bucket/<key>, a multipart result's URL. */
const EMBEDDED_KEY_ELEMENTS = ['Resource', 'Location'];

/**
 * Is "orgs/" in provider text the caller would read? Asked of the text as a
 * parser joins it: entities decoded, and with CDATA, comment and processing-
 * instruction markup taken out, so `or<![CDATA[gs/…]]>` reads as one string.
 * Asked of the raw text too, so a comment's own content is not skipped.
 */
function namesPlatform(raw: string): boolean {
  const joined = raw.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/<!--[\s\S]*?-->|<\?[\s\S]*?\?>/g, '');
  return unescapeXml(raw).includes('orgs/') || unescapeXml(joined).includes('orgs/');
}

/**
 * Provider XML back into the caller's namespace. A key outside the worker's
 * root aborts the whole response — it can only mean the forward path failed to
 * scope something. The backstop checks untranslated XML, not validated keys:
 * a tenant can store a key containing "orgs/" inside its own worker
 * (`users/orgs/acme.json`). That holds for a key element, which must start with
 * the root, and for the key at the end of a Resource or Location: the text
 * before the root there is the provider's and is checked; only the first root
 * comes off, so a key that spells the root inside itself is kept as stored.
 * Before, Resource and Location lost every copy of the root and were then read
 * whole, so completing a multipart upload of such a key answered 502 after the
 * object was written, and so did a NoSuchKey for one.
 */
export function unscopeWorkerXml(xml: string, root: string): string {
  const untranslated = (raw: string) => {
    if (namesPlatform(raw)) throw new Error('an untranslated platform key survived the rewrite');
  };
  let checkedThrough = 0;
  const out = xml.replace(new RegExp(`<(${[...KEY_ELEMENTS, ...EMBEDDED_KEY_ELEMENTS].join('|')})>([^<]*)</\\1>`, 'g'), (whole, el: string, text: string, offset: number) => {
    untranslated(xml.slice(checkedThrough, offset));
    checkedThrough = offset + whole.length;
    const v = unescapeXml(text);
    if (EMBEDDED_KEY_ELEMENTS.includes(el)) {
      const at = v.indexOf(root);
      if (at < 0) { untranslated(text); return whole; }
      if (v.slice(0, at).includes('orgs/')) throw new Error('an untranslated platform key survived the rewrite');
      return `<${el}>${escapeXml(v.slice(0, at) + v.slice(at + root.length))}</${el}>`;
    }
    if (v.trim() === '') return whole;
    if (!v.startsWith(root)) throw new Error('upstream returned a key outside the worker root');
    return `<${el}>${escapeXml(v.slice(root.length))}</${el}>`;
  });
  untranslated(xml.slice(checkedThrough));
  return out;
}

/**
 * A DeleteObjects body with every <Delete><Object><Key> fenced. Strict: one
 * <Delete> root, only the DeleteObjects vocabulary, no DOCTYPE, no CDATA, no
 * attribute but the root's xmlns — anything else is a shape nobody scoped.
 */
const DELETE_ELEMENTS = new Set(['Delete', 'Quiet', 'Object', 'Key', 'VersionId', 'ETag', 'LastModifiedTime', 'Size']);
export const DELETE_BODY_MAX = 2 << 20;
export function scopeDeleteBody(xml: string, root: string): string {
  const tok = /<\?xml[^>]*\?>|<!--[\s\S]*?-->|<(\/?)([A-Za-z]+)((?:\s+xmlns="[^"]*")?)\s*(\/?)>|([^<]+)/gy;
  const stack: string[] = [];
  let out = '', roots = 0, keys = 0, keyText = false, m: RegExpExecArray | null, last = 0;
  while ((m = tok.exec(xml)) !== null) {
    last = tok.lastIndex;
    const [whole, close, name, attr, selfClose, text] = m;
    if (text !== undefined) {
      if (stack[stack.length - 1] === 'Key') {
        if (!/^[^&]*(?:&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);[^&]*)*$/.test(text)) throw new Error('unknown entity in a DeleteObjects key');
        if (keyText) throw new Error('a key split across tokens');
        const scoped = scopeWorkerKey(root, unescapeXml(text));
        out += escapeXml(scoped); keys++; keyText = true;
      } else {
        if (text.trim() !== '' && !['Quiet', 'VersionId', 'ETag', 'LastModifiedTime', 'Size'].includes(stack[stack.length - 1] ?? '')) {
          throw new Error('text outside a DeleteObjects value');
        }
        out += text;
      }
      continue;
    }
    if (name === undefined) { out += whole; continue; }            // declaration / comment
    if (!DELETE_ELEMENTS.has(name)) throw new Error(`DeleteObjects element <${name}> is not one this gateway scopes`);
    if (attr && !(name === 'Delete' && !close)) throw new Error('attribute on a DeleteObjects element');
    if (close) {
      if (stack.pop() !== name) throw new Error('unbalanced DeleteObjects body');
      if (name === 'Key' && !keyText) throw new Error('an empty key');
      out += whole;
      continue;
    }
    if (selfClose) throw new Error('empty DeleteObjects element');
    if (stack.length === 0) { roots++; if (name !== 'Delete' || roots > 1) throw new Error('DeleteObjects body must be one <Delete> document'); }
    if (name === 'Key') {
      if (!(stack.length === 2 && stack[1] === 'Object')) throw new Error('a <Key> outside <Delete><Object>');
      keyText = false;
    }
    stack.push(name);
    out += whole;
  }
  if (last !== xml.length || stack.length) throw new Error('unparseable DeleteObjects body');
  if (keys === 0) throw new Error('DeleteObjects names no key');
  return out;
}

// ── request plumbing ────────────────────────────────────────────────────────

type ParsedTarget = { worker: string; key: string };

/** `/v1/worker-storage/<bucket>/<key…>`, path-style only, decoded per segment. */
export function parseWorkerStorageTarget(pathname: string): ParsedTarget | null {
  if (!pathname.startsWith(WORKER_STORAGE_PATH + '/')) return null;
  const rest = pathname.slice(WORKER_STORAGE_PATH.length + 1);
  const i = rest.indexOf('/');
  const worker = i < 0 ? rest : rest.slice(0, i);
  let key: string;
  try { key = i < 0 ? '' : decodeURIComponent(rest.slice(i + 1)); } catch { return null; }
  return { worker, key };
}

export function forwardRequestHeaders(src: Headers): Headers | string {
  const out = new Headers();
  for (const [k, v] of src) {
    const l = k.toLowerCase();
    if (FORBIDDEN_REQUEST_HEADERS.has(l)) return `header ${l} is not forwarded`;
    if (STRIPPED_REQUEST_HEADERS.has(l)) continue;
    out.append(k, v);
  }
  return out;
}

/**
 * Where the provider echoes what the caller stored ON an object: the
 * representation headers it sent with the PUT (or asked for with a response-*
 * override), and every x-amz-meta-*. Their values are the caller's own text:
 * `x-amz-meta-path: users/orgs/a.json` or `content-disposition: attachment;
 * filename="orgs/q3.pdf"` is ordinary, and such an object answered 502 on every
 * GET and HEAD after it was stored. Same list as the host gateway's
 * cellS3OwnMetadataHeaders.
 */
const OWN_METADATA_HEADERS = new Set([
  'cache-control', 'content-disposition', 'content-encoding', 'content-language', 'content-type', 'expires',
]);
const ownMetadataHeader = (k: string) => {
  const l = k.toLowerCase();
  return l.startsWith('x-amz-meta-') || OWN_METADATA_HEADERS.has(l);
};

/**
 * Is this answer one object's own (a GET or HEAD of a key, answered with the
 * object or as unchanged, not multipart)? Its metadata headers hold what was
 * stored on that object, under this Worker's root, where nothing but this
 * Worker writes: the path is scoped and x-amz-copy-source, the one way to bring
 * another object's metadata in, is refused. Decided from the REQUEST and the
 * status, as cellS3EchoesObjectMetadata does on the host.
 */
export function echoesObjectMetadata(method: string, key: string, q: URLSearchParams, status: number): boolean {
  return (method === 'GET' || method === 'HEAD') && key !== '' && [200, 206, 304].includes(status)
    && !q.has('uploads') && !q.has('uploadId');
}

/**
 * The root comes off every value. What is left must not name the namespace,
 * except in an object's own metadata (see echoesObjectMetadata), which is the
 * caller's text.
 */
export function forwardResponseHeaders(src: Headers, root: string, ownObject = false): Headers {
  const out = new Headers();
  for (const [k, v] of src) {
    if (STRIPPED_RESPONSE_HEADERS.has(k.toLowerCase())) continue;
    const unscoped = v.split(root).join('');
    if (unscoped.includes('orgs/') && !(ownObject && ownMetadataHeader(k))) {
      throw new Error(`response header ${k} names a namespace outside the worker`);
    }
    out.append(k, unscoped);
  }
  return out;
}

/** Is this response S3 protocol XML the gateway may translate (not an object the tenant stored)? Decided from the REQUEST. */
export function isProtocolXml(key: string, q: URLSearchParams, status: number, contentType: string | null): boolean {
  if (!(contentType ?? '').includes('xml')) return false;
  if (status >= 400) return true;
  if (!key) return true;
  return ['uploads', 'uploadId', 'list-type', 'versions', 'acl', 'tagging', 'delete'].some((p) => q.has(p));
}

export async function apiKeyIsLive(apiKeyId: string): Promise<boolean> {
  const { db } = await import('./db/client');
  const { apiKeys } = await import('./db/schema');
  const [row] = await db.select({ id: apiKeys.id, expiresAt: apiKeys.expiresAt }).from(apiKeys)
    .where(and(eq(apiKeys.id, apiKeyId), isNull(apiKeys.revokedAt))).limit(1);
  return !!row && (!row.expiresAt || row.expiresAt.getTime() > Date.now());
}
