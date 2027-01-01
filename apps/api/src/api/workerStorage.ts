// The /v1/worker-storage request path. The rules are in ../workerStorage.ts;
// this is the plumbing: authenticate, fence, admit, forward, translate back.
//
// Mounted BEFORE the /v1/* bearer middleware (server.ts), like the Stripe
// webhook: the caller is `celld`, which signs with SigV4 and has never heard of
// a bearer token. The signature IS the authentication.
import {
  WORKER_STORAGE_PATH, verifyWorkerStorageSignature, parseWorkerStorageTarget, operationAllowed, queryRefusal,
  echoesObjectMetadata, forwardRequestHeaders, forwardResponseHeaders, isProtocolXml, scopeWorkerKey, scopeWorkerPrefix,
  unscopeWorkerXml, scopeDeleteBody, workerRoot, awsEncode, apiKeyIsLive, DELETE_BODY_MAX, grantPredatesDeletion,
  type WorkerStorageGrant,
} from '../workerStorage';
import { createHash } from 'node:crypto';
import { s3Cfg, readFallbackResponse, type S3Cfg } from '../s3';
import { acquireBodyTransfer, acquireBodyBudget, BodyBudgetExhausted } from '../bodyBudget';
import { releaseOnSettle } from '../responseStream';
import { spoolFileUpload, splitBodyChunks, FileUploadSpoolExhausted, FILE_UPLOAD_SPOOL_BYTES, type FileUploadSpool } from '../fileUploadSpool';
import { auditRaw } from '../audit';
import { SERVER_IDLE_TIMEOUT_S } from '../limits';
import { forgetWorkerList } from './workers';
import { isOrgTombstoned } from '../orgTombstone';
import { getOrgSuspension } from '../orgSuspension';
import { isOverLimit } from '../spendLimits';
import { isUserOverLimit } from '../userSpendLimits';
import { billingSinks, cellRuntimeEnabled, configLoaded, K, workerDeletedAt } from '../config';
import { debitScope, meterPrice, recordCharge } from '../meterCharge';
import { shipKeys } from '../billingSettlementShip';
import { db } from '../db/client';
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';

/**
 * A request the bucket move's read fallback (../s3.ts) may repeat on the old
 * store: a plain GET/HEAD of one object. Not a listing, a multipart call, or a
 * versionId read (version ids are the store's own: the old one would 400 or
 * 404 on ours). Response-header overrides and partNumber are plain reads.
 */
export function readFallbackEligible(method: string, key: string | null | undefined, q: URLSearchParams): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (!key) return false;
  return [...q.keys()].every((k) => k === 'partNumber' || k === 'x-id' || k.startsWith('response-'));
}

const XML_RESPONSE_MAX = 8 << 20;
const SMALL_BODY_MAX = 1 << 20;
// Object bodies up to this size are sent whole, with their exact length.
// celld's S3 client (object_store) refuses a GET whose response carries no
// Content-Length, and Bun sends every streamed body chunked whatever header is
// set (responseStream.ts) — so a streamed GET failed every `celld deploy` that
// read back a manifest, i.e. every redeploy of a script. A ranged GET of a
// larger object is sized by its range and fits too.
export const OBJECT_BUFFER_MAX = 64 << 20;
// A larger object goes through the PUT /files spool (its disk floor, slots and
// orphan sweep) and out from the file: a file is the one large body Bun sends
// with its length, so `celld r2 get` of anything over OBJECT_BUFFER_MAX failed
// (dev, 2026-10-21: a 100 MB object). Bun opens the file as the response
// starts and an open file outlives its name, so the spool is disposed this
// long after. Only an object past the spool's capacity still streams.
let spoolHoldMs = 60_000;
export function _setSpoolHoldForTests(ms: number) { spoolHoldMs = ms; }
const UPSTREAM_TIMEOUT_MS = 5 * 60_000;
const KEY_PARAMS = ['prefix', 'start-after', 'marker', 'key-marker'];

function s3Error(status: number, code: string, message: string, extra: Record<string, string> = {}): Response {
  const body = `<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${code}</Code><Message>${message.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</Message></Error>`;
  return new Response(body, { status, headers: { 'content-type': 'application/xml', ...extra } });
}
const denied = () => s3Error(403, 'AccessDenied', 'access denied');

// A credential dies with the API key that minted it. Looked up per request but
// remembered briefly: a deploy is hundreds of requests, and revocation within
// half a minute is the same promise the bearer cache makes (authCache.ts).
const keyLive = new Map<string, { live: boolean; at: number }>();
let keyStatus: (id: string) => Promise<boolean> = apiKeyIsLive;
export function _setKeyStatusForTests(fn: (id: string) => Promise<boolean>) { keyStatus = fn; keyLive.clear(); }
const memberLive = new Map<string, { live: boolean; at: number }>();
let memberStatus: (orgId: string, userId: string) => Promise<boolean> = async (orgId, userId) => {
  const rows = await db.execute(sql`
    SELECT u.banned AS banned, u.ban_expires AS ban_expires
      FROM bauth_member m JOIN bauth_user u ON u.id = m.user_id
     WHERE m.organization_id = ${orgId} AND m.user_id = ${userId} LIMIT 1`) as any[];
  const r = rows[0];
  if (!r) return false;
  return !(r.banned && (!r.ban_expires || new Date(r.ban_expires).getTime() > Date.now()));
};
export function _setMemberStatusForTests(fn: (orgId: string, userId: string) => Promise<boolean>) { memberStatus = fn; memberLive.clear(); }
export function _clearMemberCacheForTests() { memberLive.clear(); }
async function memberIsLive(orgId: string, userId: string): Promise<boolean> {
  const k = `${orgId}:${userId}`;
  const hit = memberLive.get(k);
  if (hit && Date.now() - hit.at < 30_000) return hit.live;
  const live = await memberStatus(orgId, userId).catch(() => false);
  if (memberLive.size > 10_000) memberLive.clear();
  memberLive.set(k, { live, at: Date.now() });
  return live;
}
async function grantIsLive(g: WorkerStorageGrant): Promise<boolean> {
  // The Worker was deleted after this was minted. Stateless, it named the
  // Worker for up to 12 h past DELETE /v1/workers/:name, which then re-created
  // the folder the delete had just erased. In memory: every control plane
  // holds the map and reloads it within REFRESH_MS of the delete.
  if (grantPredatesDeletion(g, workerDeletedAt(g.orgId, g.worker))) return false;
  if (await isOrgTombstoned(g.orgId)) return false;
  if (await getOrgSuspension(g.orgId)) return false;
  // The org lost Workers: a credential minted before that stops here, not at its expiry.
  if (!cellRuntimeEnabled(g.orgId)) return false;
  // Minted from a session: alive while that user is still an unbanned member
  // of the org. It is stateless, so member removal and bans (which revoke
  // keys and sessions) never reached it, and a removed member kept deploying
  // into the org for up to the 12 h TTL (review 2026-11-16).
  if (!g.apiKeyId) return g.userId ? memberIsLive(g.orgId, g.userId) : true;
  const hit = keyLive.get(g.apiKeyId);
  if (hit && Date.now() - hit.at < 30_000) return hit.live;
  const live = await keyStatus(g.apiKeyId).catch(() => false);
  keyLive.set(g.apiKeyId, { live, at: Date.now() });
  return live;
}

async function readCapped(body: ReadableStream<Uint8Array> | null, max: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) { await reader.cancel().catch(() => {}); return null; }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.byteLength; }
  return out;
}

// Keys whose BODY the control plane wants to see on the way through: celld's
// manifest (for the version index the Workers page lists) and the pointers (an
// activation is the auditable event of a deploy). All small JSON.
const MANIFEST_KEY = /^deploy\/([a-z0-9][a-z0-9-]{0,62})\/([0-9a-f]{16})\/manifest\.json$/;
const POINTER_KEY = /^deploy\/(?:[a-z0-9][a-z0-9-]{0,62}\/)?current\.json$/;

// Every answer through Cloudflare is marked no-transform. An S3 client needs the bytes, and the
// length, exactly as they were stored, and both hops in front of this handler
// compress by default: Caddy's `encode zstd gzip` gzips a response whenever the
// request accepts it, and Cloudflare always asks the origin for gzip, then
// decodes on the fly for a client that did not — a decoded stream has no
// Content-Length, which celld refuses (dev, 2026-10-20: every redeploy, even
// with the origin sending the length). Both honour no-transform: Caddy's
// isEncodeAllowed, Cloudflare's compression. A Cache-Control the object was
// stored with is kept.
export async function handleWorkerStorage(req: Request): Promise<Response> {
  const res = await serveWorkerStorage(req);
  // Only Cloudflare's path re-encodes. Off it (PT_WORKER_STORAGE_URL, DNS-only)
  // the header is the object's R2 cacheControl and goes out as stored.
  if (!req.headers.has('cf-ray')) return res;
  const cc = res.headers.get('cache-control');
  if (!cc?.includes('no-transform')) res.headers.set('cache-control', cc ? `${cc}, no-transform` : 'no-transform');
  return res;
}

async function serveWorkerStorage(req: Request): Promise<Response> {
  const verified = verifyWorkerStorageSignature(req);
  if (!verified) return denied();
  const { grant } = verified;
  const url = new URL(req.url);
  const target = parseWorkerStorageTarget(url.pathname);
  // The bucket the caller names must be the worker the credential was minted
  // for. Anything else is a misconfiguration or a probe; both are denied alike.
  if (!target || target.worker !== grant.worker) return denied();
  if (!(await grantIsLive(grant))) return denied();
  // Over the hard spend limit → refuse WRITES. A minted credential lives up to
  // 12h and bypasses the /v1 spend gate (this endpoint is mounted before it in
  // server.ts), so without this a capped org keeps storing bytes through a
  // credential minted before it hit the limit. Mirrors that gate: reads, HEAD,
  // LIST and a DeleteObjects (?delete) — which only FREES storage — stay open;
  // a PUT or a non-delete POST (an upload) is refused. isOverLimit /
  // isUserOverLimit are the same in-process gates server.ts calls, fail-OPEN on
  // an unknown org. Tombstone + suspension are already re-checked in grantIsLive.
  if ((req.method === 'PUT' || (req.method === 'POST' && !url.searchParams.has('delete')))
      && (isOverLimit(grant.orgId) || (grant.userId != null && isUserOverLimit(grant.orgId, grant.userId)))) {
    return s3Error(403, 'AccessDenied', 'usage limit reached — raise it under Billing or wait for the period to reset');
  }
  const cfg = s3Cfg();
  if (!cfg) return s3Error(503, 'ServiceUnavailable', 'object storage is not configured');

  const q = url.searchParams;
  // Cloudflare gunzips an answer that says gzip for a client that did not ask
  // for gzip — celld never does — no-transform or not, and drops the length
  // celld requires (dev, 2026-10-20: `celld r2 get` wrote an empty file, head
  // failed). Through it, the CP decodes a stored Content-Encoding itself and
  // sends the exact length; a direct caller gets the bytes as stored.
  const viaCloudflare = req.headers.has('cf-ray');
  // A sub-resource (?acl, ?retention, ?policy …) is refused with the same answer
  // as any other denial, as the host gateway does; the operator gets the name.
  const badQuery = queryRefusal(q);
  if (badQuery) {
    console.warn(`[worker-storage] refused ${req.method} ${target.key} for ${grant.orgId}/${grant.worker}: query parameter ${JSON.stringify(badQuery.slice(0, 64))} is not forwarded`);
    return denied();
  }
  const why = operationAllowed(req.method, target.key, q);
  if (why) return s3Error(501, 'NotImplemented', why);
  const headers = forwardRequestHeaders(req.headers);
  if (typeof headers === 'string') return s3Error(501, 'NotImplemented', headers);

  const root = workerRoot(grant.orgId, grant.worker);
  let scopedKey = '';
  const outQ = new URLSearchParams();
  try {
    if (target.key) scopedKey = scopeWorkerKey(root, target.key);
    for (const [k, v] of q) outQ.append(k, KEY_PARAMS.includes(k) ? scopeWorkerPrefix(root, v) : v);
    // A LIST with no prefix must still be scoped, or it enumerates the bucket.
    if (req.method === 'GET' && !target.key && !q.has('prefix')) outQ.set('prefix', root);
  } catch (e: any) {
    console.warn(`[worker-storage] refused ${req.method} ${target.key} for ${grant.orgId}/${grant.worker}: ${e?.message}`);
    return denied();
  }

  let release: () => void;
  try { release = await acquireBodyTransfer(grant.orgId); }
  catch (e) {
    if (e instanceof BodyBudgetExhausted) return s3Error(503, 'SlowDown', 'the control plane is at capacity', { 'retry-after': '1' });
    throw e;
  }
  let handedOff = false;
  try {
    let body: ReadableStream<Uint8Array> | Uint8Array | null = null;
    let seen: Uint8Array | null = null;
    if (req.method === 'POST' && q.has('delete')) {
      const raw = await readCapped(req.body, DELETE_BODY_MAX);
      if (!raw) return s3Error(400, 'MaxMessageLengthExceeded', 'DeleteObjects body is too large');
      let scoped: string;
      try { scoped = scopeDeleteBody(new TextDecoder().decode(raw), root); }
      catch (e: any) {
        console.warn(`[worker-storage] refused DeleteObjects for ${grant.orgId}/${grant.worker}: ${e?.message}`);
        return denied();
      }
      body = new TextEncoder().encode(scoped);
      // The caller's digests describe the body it SENT; every key in it changed.
      for (const h of [...headers.keys()]) if (h === 'content-md5' || h.startsWith('x-amz-checksum-') || h === 'x-amz-sdk-checksum-algorithm') headers.delete(h);
      headers.set('content-md5', createHash('md5').update(body).digest('base64'));
    } else if (req.method === 'PUT' || req.method === 'POST') {
      if (req.method === 'PUT' && (MANIFEST_KEY.test(target.key) || POINTER_KEY.test(target.key))) {
        seen = await readCapped(req.body, SMALL_BODY_MAX);
        if (!seen) return s3Error(400, 'EntityTooLarge', 'deployment metadata is over 1 MiB');
        body = seen;
      } else {
        const len = req.headers.get('content-length');
        // S3 needs the length up front; a chunked upload would arrive at the
        // provider as one it refuses, after the CP had already held it open.
        if (req.method === 'PUT' && (len === null || !/^\d+$/.test(len))) return s3Error(411, 'MissingContentLength', 'PUT needs a Content-Length');
        body = req.body;
        if (len !== null) headers.set('content-length', len);
      }
    }
    if (body instanceof Uint8Array) headers.set('content-length', String(body.byteLength));
    headers.set('x-amz-content-sha256', 'UNSIGNED-PAYLOAD');

    const enc = (k: string) => k.split('/').map(awsEncode).join('/');
    const qs = [...outQ].map(([k, v]) => `${awsEncode(k)}=${awsEncode(v)}`).join('&');
    const { AwsClient } = await import('aws4fetch');
    const sign = async (store: S3Cfg) => {
      const upstreamUrl = `${store.endpoint.replace(/\/+$/, '')}/${encodeURIComponent(store.bucket)}${scopedKey ? '/' + enc(scopedKey) : ''}${qs ? '?' + qs : ''}`;
      const aws = new AwsClient({ accessKeyId: store.access, secretAccessKey: store.secret, region: store.region, service: 's3' });
      // Signed WITHOUT the body: the hash is UNSIGNED-PAYLOAD (as the host
      // gateway does), so aws4fetch has no reason to read a stream it would then
      // have to hold in memory.
      const signed = await aws.sign(upstreamUrl, { method: req.method, headers });
      const outHeaders = new Headers(signed.headers);
      if (headers.has('content-length')) outHeaders.set('content-length', headers.get('content-length')!);
      return { url: signed.url, headers: outHeaders };
    };
    // A plain object GET/HEAD (no multipart or listing parameter): the one
    // request a bucket move's read fallback may repeat on the old store (../s3.ts).
    const objectRead = readFallbackEligible(req.method, scopedKey, outQ);
    const signed = await sign(cfg);
    let upstream: Response;
    try {
      const send = (s: { url: string; headers: Headers }) => fetch(s.url, {
        method: req.method, headers: s.headers, body: body as any, redirect: 'manual',
        // The stored bytes, not Bun's gunzip of them: an object stored with a
        // Content-Encoding (R2 httpMetadata.contentEncoding) is answered as
        // stored — except through Cloudflare, which would decode it anyway.
        decompress: viaCloudflare,
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        // Bun 1.4.2 can reset pooled streamed uploads during competing S3 refusals.
        // A fresh upload connection avoids buffering or replaying a possibly committed write.
        ...(body instanceof ReadableStream ? { duplex: 'half', keepalive: false } : {}),
      } as RequestInit);
      upstream = await send(signed);
      if (objectRead) upstream = await readFallbackResponse(cfg, req.method, scopedKey, upstream, async (store) => send(await sign(store)));
    } catch (e: any) {
      console.warn(`[worker-storage] upstream ${req.method} ${scopedKey || '(bucket)'} failed: ${e?.message}`);
      return s3Error(502, 'InternalError', 'upstream unavailable');
    }

    let resHeaders: Headers;
    try {
      resHeaders = forwardResponseHeaders(upstream.headers, root, echoesObjectMetadata(req.method, target.key, q, upstream.status));
      if (viaCloudflare) resHeaders.delete('content-encoding');
    }
    catch (e: any) {
      console.warn(`[worker-storage] refusing a response for ${grant.orgId}/${grant.worker}: ${e?.message}`);
      await upstream.body?.cancel().catch(() => {});
      return s3Error(502, 'InternalError', 'unreadable upstream response');
    }

    if (upstream.ok && seen) await onDeployWrite(grant, target.key, seen);

    // Meter the bytes a PUT stored. Worker object storage was entirely unmetered
    // (0 worker% billing_events on dev, 2026-10-23): a credentialed org could
    // write unlimited bytes for free. Priced per GiB, free by default
    // (pricing.worker_storage_gib_micros = 0 → recorded, not charged), so stock
    // celld deploys are unaffected. content-length is the object size the gateway
    // forwarded (set above for every PUT). Reads are egress, a separate meter;
    // only a stored object is counted here. Fire-and-forget off the response
    // path, like the build meter — a metering slip must not fail a deploy.
    if (upstream.ok && req.method === 'PUT' && scopedKey) {
      const stored = Number(headers.get('content-length') ?? NaN);
      if (Number.isFinite(stored) && stored > 0) {
        void meterWorkerStoragePut(grant, stored).catch((e: any) =>
          console.warn(`[worker-storage] metering ${scopedKey} for ${grant.orgId}/${grant.worker} failed: ${e?.message ?? e}`));
      }
    }

    if (isProtocolXml(target.key, q, upstream.status, upstream.headers.get('content-type'))) {
      const lease = await acquireBodyBudget(XML_RESPONSE_MAX).catch(() => null);
      if (!lease) { await upstream.body?.cancel().catch(() => {}); return s3Error(503, 'SlowDown', 'the control plane is at capacity', { 'retry-after': '1' }); }
      try {
        // Objects retain their stored encoding, but protocol XML must be decoded
        // before namespace translation. S3 may gzip a listing independently of
        // object metadata; decoding it as UTF-8 corrupts the signed S3 response.
        let protocolBody = upstream.body;
        const encoding = upstream.headers.get('content-encoding')?.toLowerCase();
        if (encoding && encoding !== 'identity' && encoding !== 'gzip' && encoding !== 'deflate') {
          await protocolBody?.cancel();
          return s3Error(502, 'InternalError', 'unsupported upstream listing encoding');
        }
        if (!viaCloudflare && (encoding === 'gzip' || encoding === 'deflate')) {
          protocolBody = protocolBody?.pipeThrough(new DecompressionStream(encoding)) ?? null;
        }
        let raw: Uint8Array | null;
        try { raw = await readCapped(protocolBody, XML_RESPONSE_MAX); }
        catch { return s3Error(502, 'InternalError', 'unreadable upstream listing'); }
        if (!raw) return s3Error(502, 'InternalError', 'upstream listing is too large');
        let out: string;
        try { out = unscopeWorkerXml(new TextDecoder().decode(raw), root); }
        catch (e: any) {
          console.warn(`[worker-storage] refusing a listing for ${grant.orgId}/${grant.worker}: ${e?.message}`);
          return s3Error(502, 'InternalError', 'unreadable upstream listing');
        }
        resHeaders.delete('content-encoding');
        resHeaders.set('content-length', String(Buffer.byteLength(out)));
        return new Response(req.method === 'HEAD' ? null : out, { status: upstream.status, headers: resHeaders });
      } finally { lease(); }
    }
    if (!upstream.body || req.method === 'HEAD') {
      return new Response(null, { status: upstream.status, headers: resHeaders });
    }
    const declared = Number(upstream.headers.get('content-length') ?? NaN);
    const decoded = viaCloudflare && upstream.headers.has('content-encoding');
    if (Number.isSafeInteger(declared) && declared >= 0 && declared <= OBJECT_BUFFER_MAX) {
      // Reserve what this will HOLD. A decoded body is not its declared length:
      // Bun inflates it and readCapped takes up to OBJECT_BUFFER_MAX. Reserving
      // the compressed length let a 64 KB gzip of 64 MiB pass as 64 KB, so one
      // org's 64 concurrent GETs of such an object held ~4 GiB against a budget
      // that saw ~4 MB (2026-11-15 abuse audit). `decoded` is also reachable
      // off Cloudflare: it keys on a cf-ray header any client can send.
      const lease = await acquireBodyBudget(decoded ? OBJECT_BUFFER_MAX : Math.max(declared, 1)).catch(() => null);
      if (!lease) { await upstream.body.cancel().catch(() => {}); return s3Error(503, 'SlowDown', 'the control plane is at capacity', { 'retry-after': '1' }); }
      try {
        const bytes = await readCapped(upstream.body, decoded ? OBJECT_BUFFER_MAX : declared);
        if (!bytes) return s3Error(502, 'InternalError', 'upstream object is larger than it declared');
        if (!decoded && bytes.byteLength !== declared) {
          return s3Error(502, 'InternalError', 'upstream object truncated');
        }
        resHeaders.set('content-length', String(bytes.byteLength));
        return new Response(bytes, { status: upstream.status, headers: resHeaders });
      } finally { lease(); }
    }
    if (Number.isSafeInteger(declared) && declared <= FILE_UPLOAD_SPOOL_BYTES) {
      // The spool takes its own transfer slot.
      handedOff = true;
      release();
      let spool: FileUploadSpool;
      try {
        // The upstream's chunks are already in memory; the spool's per-chunk cap is
        // for client bodies, so re-cut them rather than fail on a large one.
        spool = await spoolFileUpload(splitBodyChunks(upstream.body), decoded ? null : declared, req.signal, { orgId: grant.orgId, maxBytes: FILE_UPLOAD_SPOOL_BYTES });
      } catch (e: any) {
        await upstream.body.cancel().catch(() => {});
        if (e instanceof FileUploadSpoolExhausted) return s3Error(503, 'SlowDown', 'the control plane is at capacity', { 'retry-after': '1' });
        console.warn(`[worker-storage] spooling ${scopedKey} for ${grant.orgId}/${grant.worker} failed: ${e?.message}`);
        return s3Error(502, 'InternalError', 'upstream object could not be read whole');
      }
      setTimeout(() => void spool.dispose(), spoolHoldMs).unref?.();
      resHeaders.set('content-length', String(spool.size));
      return new Response(Bun.file(spool.path), { status: upstream.status, headers: resHeaders });
    }
    handedOff = true;
    return new Response(releaseOnSettle(upstream.body, release), { status: upstream.status, headers: resHeaders });
  } finally {
    if (!handedOff) release();
  }
}

// The side effects of a deploy, recorded once the provider took the write.
async function onDeployWrite(grant: WorkerStorageGrant, key: string, body: Uint8Array): Promise<void> {
  try {
    const m = MANIFEST_KEY.exec(key);
    if (m) {
      // The Workers page lists versions from versions/<v>.json (api/workers.ts),
      // which only the CP writes; a version celld uploaded must show up there too.
      const manifest = JSON.parse(new TextDecoder().decode(body));
      const bytes = Array.isArray(manifest?.modules) ? manifest.modules.reduce((n: number, x: any) => n + (Number(x?.bytes) || 0), 0) : null;
      const { makeClient } = await import('../s3');
      const client = makeClient(s3Cfg()!);
      await client.write(workerRoot(grant.orgId, grant.worker) + `versions/${m[2]}.json`,
        JSON.stringify({ script_name: m[1], bytes, uploaded_at: new Date().toISOString(), via: 'celld deploy' }));
      forgetWorkerList(grant.orgId);
      return;
    }
    if (POINTER_KEY.test(key)) {
      const ptr = JSON.parse(new TextDecoder().decode(body));
      forgetWorkerList(grant.orgId);
      await auditRaw({
        orgId: grant.orgId, apiKeyId: grant.apiKeyId, actorUserId: grant.userId, action: 'worker.activate',
        resourceType: 'worker', resourceId: grant.worker,
        metadata: { version: ptr?.version ?? null, script_name: ptr?.script_name ?? null, pointer: key, via: 'worker-storage' },
      });
    }
  } catch (e: any) {
    // The deploy itself succeeded at the provider; a missing index row or audit
    // line must not turn that into a failure the caller would retry.
    console.warn(`[worker-storage] post-write bookkeeping for ${grant.orgId}/${grant.worker} ${key} failed: ${e?.message}`);
  }
}

// Record one worker-storage PUT's bytes through the shared meter pipeline
// (meterCharge.ts) — the same path egress / template-build / snapshot use, no
// new billing system. Priced per GiB via pricing.worker_storage_gib_micros
// (default 0: the billing_events usage row is still written, but recordCharge
// debits nothing at price 0, so default deploys see no charge). A unique ulid
// key per write, since each stored object is its own billable event (a
// re-upload of the same key is new bytes written). Best-effort: metering guards
// on configLoaded()/sinks.metering exactly like the other meters, and the caller
// runs this off the response path.
async function meterWorkerStoragePut(grant: WorkerStorageGrant, bytes: number): Promise<void> {
  if (!(bytes > 0)) return;
  if (!configLoaded()) return;
  const sinks = billingSinks();
  if (!sinks.metering) return;
  const charge = {
    key: `worker-storage:${grant.orgId}:${grant.worker}:${ulid()}`,
    meter: 'worker_storage' as const, kind: 'worker_storage' as const,
    orgId: grant.orgId, userId: grant.userId ?? null, sandboxId: null,
    eventType: 'worker.storage', sizeClass: 'worker_storage_bytes',
    quantity: bytes, unitPriceMicros: meterPrice(K.WORKER_STORAGE_PRICE), ts: new Date(),
    metadata: { worker: grant.worker },
  };
  const enforced = await debitScope([charge.orgId], 'worker-storage-billing');
  const keys = await db.transaction((tx) => recordCharge(tx, charge,
    { enforced: enforced(charge.orgId), accumulators: sinks.accumulators }));
  if (keys.length) await shipKeys(keys);
}

// `celld deploy` PUTs a container image as ONE object (the Sandbox SDK's is a
// 593 MB tar), and the API listener's transport cap, MAX_REQUEST_BODY_BYTES
// (128 MiB), answers 413 before any handler runs (dev, 2026-10-21, through the
// DNS-only endpoint). Bun.serve has one cap per listener, and that one guards
// every route that buffers a body; this handler never buffers one (a PUT
// streams to the provider), so it gets a listener of its own (server.ts,
// PT_WORKER_STORAGE_PORT) that takes S3's single-PUT limit and serves nothing
// else. It runs the app, so the request log and the drain gate still apply.
const WORKER_STORAGE_BODY_MAX = 5 * 1024 ** 3;
export function workerStorageServeOptions(app: { fetch(req: Request): Response | Promise<Response> }) {
  return {
    hostname: '127.0.0.1',
    reusePort: true,
    idleTimeout: SERVER_IDLE_TIMEOUT_S,
    maxRequestBodySize: WORKER_STORAGE_BODY_MAX,
    fetch: (req: Request) => new URL(req.url).pathname.startsWith(`${WORKER_STORAGE_PATH}/`)
      ? app.fetch(req)
      : new Response('not found', { status: 404 }),
  };
}

export { WORKER_STORAGE_PATH };
