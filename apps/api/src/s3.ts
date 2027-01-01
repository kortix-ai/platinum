// The bucket's connection details, in one place.
//
// casGC.ts, reconciler.ts and api/sandboxes.ts each grew their own copy of this
// block, and they had already drifted: two normalise a scheme-less
// PT_S3_ENDPOINT (the prod value is bare, `s3.fr-par.scw.cloud`) and one does
// not. orphanBackups.ts would have been the fourth.
//
// Deliberately dependency-free: importing it must not drag in the DB or the
// leader lease, so a module that only needs an S3 client can be unit-tested
// without mocking either.
export type S3Cfg = { bucket: string; endpoint: string; access: string; secret: string; region: string; prefix: string };

const withScheme = (e: string) => (e.startsWith('http') ? e : `https://${e}`);

export function s3Cfg(): S3Cfg | null {
  const bucket = process.env.PT_S3_BUCKET;
  const endpoint = process.env.PT_S3_ENDPOINT;
  const access = process.env.PT_S3_ACCESS_KEY;
  const secret = process.env.PT_S3_SECRET_KEY;
  if (!bucket || !endpoint || !access || !secret) return null;
  return {
    bucket,
    endpoint: withScheme(endpoint),
    access,
    secret,
    region: process.env.PT_S3_REGION ?? 'us-east-1',
    prefix: (process.env.PT_S3_PREFIX ?? '').replace(/\/+$/, ''),
  };
}

/**
 * The bucket as API clients reach it, for presigned URLs the API hands out.
 * PT_S3_PUBLIC_ENDPOINT when set (host[:port] or http(s)://host[:port], like
 * PT_S3_ENDPOINT), else cfg unchanged. PT_S3_ENDPOINT is often a private address
 * only the control plane and hosts can reach. The URL is signed for this endpoint
 * directly: SigV4 signs the Host header, so a URL signed for the private host
 * cannot be rewritten afterwards.
 */
export function clientS3Cfg(cfg: S3Cfg): S3Cfg {
  const pub = process.env.PT_S3_PUBLIC_ENDPOINT?.trim().replace(/\/+$/, '');
  return pub ? { ...cfg, endpoint: withScheme(pub) } : cfg;
}

/**
 * A SECOND bucket this control plane may read from or write to — the other
 * region's, for template copies and for reaping objects whose rows name it.
 * PT_S3_PEER_{BUCKET,ENDPOINT,ACCESS_KEY,SECRET_KEY,REGION,PREFIX}. Null when
 * unset, which is every single-region deployment.
 */
export function peerS3Cfg(): S3Cfg | null {
  const bucket = process.env.PT_S3_PEER_BUCKET;
  const endpoint = process.env.PT_S3_PEER_ENDPOINT;
  const access = process.env.PT_S3_PEER_ACCESS_KEY;
  const secret = process.env.PT_S3_PEER_SECRET_KEY;
  if (!bucket || !endpoint || !access || !secret) return null;
  return {
    bucket,
    endpoint: endpoint.startsWith('http') ? endpoint : `https://${endpoint}`,
    access, secret,
    region: process.env.PT_S3_PEER_REGION ?? 'us-east-1',
    prefix: (process.env.PT_S3_PEER_PREFIX ?? '').replace(/\/+$/, ''),
  };
}

/**
 * A presigned URL for one object (SigV4 query signing, path-style, the payload
 * unsigned so the holder may PUT any body).
 *
 * NOT Bun's S3Client.presign(): it puts the access key into X-Amz-Credential
 * without percent-encoding it, and signs that raw form. S3 canonicalizes the
 * query with every reserved byte encoded, so any key holding one gets
 * 403 SignatureDoesNotMatch. Scaleway's documented `<access key>@<project id>`
 * form, which the bench lane runs because its key's preferred project is a
 * different one, holds an `@`: every presigned build-context upload there was
 * a 403 (giga template.deep.from_build_context / from_patch, 2026-10-17), while
 * header-signed calls with the same key worked. aws4fetch (already a
 * dependency, casGC.ts) encodes per RFC 3986. Imported lazily like there.
 */
export async function presignObjectUrl(cfg: S3Cfg, key: string, opts: { method: 'GET' | 'PUT'; expiresIn: number; contentLength?: number }): Promise<string> {
  const { AwsClient } = await import('aws4fetch');
  const aws = new AwsClient({ accessKeyId: cfg.access, secretAccessKey: cfg.secret, region: cfg.region, service: 's3' });
  const enc = (k: string) => k.split('/').map(encodeURIComponent).join('/');
  const url = new URL(`${cfg.endpoint.replace(/\/+$/, '')}/${encodeURIComponent(cfg.bucket)}/${enc(key)}`);
  url.searchParams.set('X-Amz-Expires', String(Math.max(1, Math.floor(opts.expiresIn))));
  // Signed, the length is part of the URL's promise: the store refuses a body of another size (403).
  const signed = await aws.sign(url.toString(), opts.contentLength === undefined ? { method: opts.method, aws: { signQuery: true } }
    : { method: opts.method, headers: { 'content-length': String(opts.contentLength) }, aws: { signQuery: true, allHeaders: true } });
  return signed.url.toString();
}

function bunClient(cfg: S3Cfg): any {
  return new (Bun as any).S3Client({
    bucket: cfg.bucket,
    endpoint: cfg.endpoint,
    region: cfg.region,
    accessKeyId: cfg.access,
    secretAccessKey: cfg.secret,
  });
}

/**
 * A Bun S3Client for `cfg`. On the configured store, with a read fallback
 * set (below), a read that answers "no such key" is asked again of the store
 * the bucket moved from; everything else is the plain client.
 */
export function makeClient(cfg: S3Cfg): any {
  const client = bunClient(cfg);
  const fb = readFallbackFor(cfg);
  return fb ? withReadFallback(client, fb) : client;
}

/** S3 said the object (or the bucket) is not there, as opposed to failing to answer. */
export function isNotFound(e: any): boolean {
  const code = String(e?.code ?? e?.name ?? '');
  const msg = String(e?.message ?? '');
  return code === 'NoSuchKey' || code === 'ENOENT' || code === 'NotFound' || /404|NoSuchKey|not found/i.test(msg);
}

// ── read fallback: a bucket moving between providers ─────────────────────
//
// What it is for: moving a bucket to another provider under the same name and
// key layout (US prod, 2026-12: copy everything, then point PT_S3_ENDPOINT at
// the new store). An object written to the old store in the minutes before the
// flip, or not copied yet, is not on the new one, and several readers here
// take a 404 as final: proveBackupObject's 'missing' tells a tenant the backup
// was purged. With PT_S3_FALLBACK_{ENDPOINT,ACCESS_KEY,SECRET_KEY} (and
// optionally _REGION) set, an object read on the configured store that answers
// "no such key" is asked again of the old store: same bucket name, same key.
// Only clients on the configured endpoint are wrapped; the peer region's
// (PT_S3_PEER_*) and any other store never are. A miss now costs a second
// round trip, to the old store.
//
// Reads only: get, range get, stat/HEAD, exists, size, stream. A write, delete,
// list, copy, multipart call or presigned URL goes to the configured store
// alone. From the flip on it is the one store of record: a write or delete that
// reached the old store would be lost, or resurrected by the final copy, and a
// merged listing would hand a sweep keys it cannot delete. Only a not-found
// answer falls back; a 503, 403 or timeout surfaces as it always did. When the
// old store says not found too, the caller gets the configured store's answer;
// when it fails any other way, that failure: absence is not proven.
//
// A "present" answer can now come from the old store. A reaper that deletes Y
// because X exists (a backup behind its archive) may act on an X that is only
// there, so the final copy pass must finish before the old store is retired.
//
// TEMPORARY. Remove this block, its use in makeClient and api/workerStorage.ts,
// and the four env vars once platinum_s3_fallback_hits_total has not moved for
// 72 h on every control plane that sets them. Unset the vars before the old
// store goes away: with it unreachable, every miss would fail instead.

const sameEndpoint = (a: string, b: string) =>
  withScheme(a.trim()).replace(/\/+$/, '').toLowerCase() === withScheme(b.trim()).replace(/\/+$/, '').toLowerCase();

/**
 * The store the configured bucket moved from, or null when no fallback is set.
 * Bucket and prefix are the configured store's: only the endpoint and the
 * credentials differ. A fallback naming the configured endpoint is no fallback.
 */
export function fallbackS3Cfg(): S3Cfg | null {
  const endpoint = process.env.PT_S3_FALLBACK_ENDPOINT?.trim();
  const access = process.env.PT_S3_FALLBACK_ACCESS_KEY;
  const secret = process.env.PT_S3_FALLBACK_SECRET_KEY;
  if (!endpoint || !access || !secret) return null;
  const primary = s3Cfg();
  if (!primary || sameEndpoint(endpoint, primary.endpoint)) return null;
  return {
    bucket: primary.bucket,
    endpoint: withScheme(endpoint).replace(/\/+$/, ''),
    access, secret,
    region: process.env.PT_S3_FALLBACK_REGION ?? 'us-east-1',
    prefix: primary.prefix,
  };
}

/**
 * Where a not-found read of `cfg`'s bucket is asked again: the fallback store,
 * same bucket name. Null unless a fallback is set, `cfg` is on the configured
 * endpoint, and its bucket is not the peer region's.
 */
export function readFallbackFor(cfg: S3Cfg): S3Cfg | null {
  const fb = fallbackS3Cfg();
  const primary = s3Cfg();
  if (!fb || !primary || !sameEndpoint(cfg.endpoint, primary.endpoint)) return null;
  const peer = peerS3Cfg();
  if (peer && peer.bucket === cfg.bucket && peer.bucket !== primary.bucket) return null;
  return { ...fb, bucket: cfg.bucket, prefix: cfg.prefix };
}

let fallbackHits = 0;
/** Reads the configured store did not have and the fallback did, since boot. */
export function s3FallbackHits(): number { return fallbackHits; }
/** Counts one; logs the first 50, then every 1000th, so a miss storm cannot flood the log. */
export function noteS3FallbackHit(op: string, bucket: string, key: string): void {
  fallbackHits++;
  if (fallbackHits <= 50 || fallbackHits % 1000 === 0) console.warn(`[s3] fallback hit ${op} ${bucket}/${key} (${fallbackHits} since boot)`);
}
/** For /metrics: nothing unless a fallback is configured. */
export function s3FallbackMetricsLines(): string[] {
  if (!fallbackS3Cfg()) return [];
  return [
    `# HELP platinum_s3_fallback_hits_total Object reads the configured store answered not-found and the fallback store (PT_S3_FALLBACK_*) served, since boot. Flat for 72 h means the fallback can go.`,
    `# TYPE platinum_s3_fallback_hits_total counter`,
    `platinum_s3_fallback_hits_total ${fallbackHits}`,
  ];
}

/**
 * For code that signs its own GET/HEAD of one object (api/workerStorage.ts):
 * `res` is the configured store's answer and `send(c)` repeats the request
 * against store `c`. A 404 is asked of the fallback, whose answer replaces it
 * unless that is a 404 too. A send that throws throws here, as the first would.
 */
export async function readFallbackResponse(cfg: S3Cfg, op: string, key: string, res: Response, send: (c: S3Cfg) => Promise<Response>): Promise<Response> {
  if (res.status !== 404) return res;
  const fb = readFallbackFor(cfg);
  if (!fb) return res;
  let alt: Response;
  try { alt = await send(fb); } catch (e) { await res.body?.cancel().catch(() => {}); throw e; }
  if (alt.status === 404) { await alt.body?.cancel().catch(() => {}); return res; }
  await res.body?.cancel().catch(() => {});
  if (fallbackFound(alt.status)) { noteS3FallbackHit(op, cfg.bucket, key); return alt; }
  // 403, 5xx, a redirect: absence is not proven, and the old store's own error
  // (its region, its wording) is not the caller's business. A plain 502.
  await alt.body?.cancel().catch(() => {});
  return new Response(
    '<?xml version="1.0" encoding="UTF-8"?><Error><Code>ReadFallbackFailed</Code><Message>The object is absent from the primary store and the read fallback store could not answer.</Message></Error>',
    { status: 502, headers: { 'content-type': 'application/xml' } },
  );
}

/**
 * What triggers a fallback read: the store's own "no such key" CODE. Not
 * isNotFound's message match: Bun puts a non-XML error body into the message,
 * so a 403 or 5xx page that mentions "404" or "not found" would be sent to the
 * old store as if the object were missing (Bun maps a bare 404, a HEAD's, to
 * NoSuchKey itself).
 */
const isNoSuchKey = (e: any) => ['NoSuchKey', 'NotFound', 'ENOENT'].includes(String(e?.code ?? ''));
/** The fallback store has nothing under that name either. NoSuchBucket: it never had this bucket. */
const fallbackAbsent = (e: any) => isNoSuchKey(e) || String(e?.code ?? '') === 'NoSuchBucket';
/**
 * What a caller gets when the fallback store fails (403, 5xx, a timeout): never
 * that store's own error, whose message callers would match (isNotFound reads
 * "404" or "not found" in a Bun message as absent). A plain, retryable failure.
 */
const fallbackFailure = (cause: any) => Object.assign(
  new Error('the object is absent from the configured store and the read fallback store could not answer'),
  { name: 'S3Error', code: 'ReadFallbackFailed', cause },
);
/** A fallback answer that settles the read: the object, a range of it, or a definite precondition answer about it. */
const fallbackFound = (status: number) => [200, 206, 304, 412, 416].includes(status);

async function readOr<T>(op: string, bucket: string, key: string, primary: () => Promise<T>, fallback: () => Promise<T>): Promise<T> {
  try {
    return await primary();
  } catch (e) {
    if (!isNoSuchKey(e)) throw e;
    let v: T;
    try { v = await fallback(); } catch (e2) { throw fallbackAbsent(e2) ? e : fallbackFailure(e2); }
    noteS3FallbackHit(op, bucket, key);
    return v;
  }
}

async function existsOr(bucket: string, key: string, primary: () => Promise<boolean>, fallback: () => Promise<boolean>): Promise<boolean> {
  if (await primary()) return true;
  let found: boolean;
  try { found = await fallback(); } catch (e2) { if (fallbackAbsent(e2)) return false; throw fallbackFailure(e2); }
  if (found) noteS3FallbackHit('exists', bucket, key);
  return found;
}

/**
 * The primary's stream, or, when its first read says not found, the
 * fallback's. A not-found comes before any byte, so nothing is sent twice.
 */
function streamOr(bucket: string, key: string, primary: any, fallback: () => any): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  return new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      let r: Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>;
      if (reader) {
        r = await reader.read();
      } else {
        reader = primary.stream().getReader();
        try {
          r = await reader!.read();
        } catch (e) {
          if (!isNoSuchKey(e)) throw e;
          reader = fallback().stream().getReader();
          try { r = await reader!.read(); } catch (e2) { throw fallbackAbsent(e2) ? e : fallbackFailure(e2); }
          noteS3FallbackHit('stream', bucket, key);
        }
      }
      if (r.done) ctrl.close(); else ctrl.enqueue(r.value);
    },
    cancel(reason) { return reader?.cancel(reason); },
  }, { highWaterMark: 0 });
}

const FILE_READS = new Set(['arrayBuffer', 'text', 'json', 'bytes', 'stat']);
const CLIENT_READS = new Set(['stat', 'size']);
/** Per-call options that name another store: such a call is not ours to redirect. */
const pinsStore = (o: any) => !!(o && (o.endpoint || o.accessKeyId || o.secretAccessKey || o.sessionToken));
const passThrough = (target: any, prop: string | symbol) => {
  const v = Reflect.get(target, prop, target);
  return typeof v === 'function' ? v.bind(target) : v;
};

/** An S3File (or a slice of one) whose reads fall back; every other member is the file's own. */
function fileWithFallback(file: any, fallback: () => any, bucket: string, key: string): any {
  return new Proxy(file, {
    get(target, prop) {
      if (prop === 'slice') return (...a: any[]) => fileWithFallback(target.slice(...a), () => fallback().slice(...a), bucket, key);
      if (prop === 'exists') return () => existsOr(bucket, key, () => target.exists(), () => fallback().exists());
      if (prop === 'stream') return () => streamOr(bucket, key, target, fallback);
      if (typeof prop === 'string' && FILE_READS.has(prop)) return () => readOr(prop, bucket, key, () => target[prop](), () => fallback()[prop]());
      return passThrough(target, prop);
    },
  });
}

/** `client` with its reads falling back to `fb` (see the block above). Writes, deletes, lists and presign are the client's own. */
function withReadFallback(client: any, fb: S3Cfg): any {
  let fbClient: any = null;
  const fallback = () => (fbClient ??= bunClient(fb));
  return new Proxy(client, {
    get(target, prop) {
      if (prop === 'file') {
        return (key: string, opts?: any) => pinsStore(opts)
          ? target.file(key, opts)
          : fileWithFallback(target.file(key, opts), () => fallback().file(key, opts), opts?.bucket ?? fb.bucket, key);
      }
      if (prop === 'exists') {
        return (key: string, opts?: any) => pinsStore(opts)
          ? target.exists(key, opts)
          : existsOr(opts?.bucket ?? fb.bucket, key, () => target.exists(key, opts), () => fallback().exists(key, opts));
      }
      if (typeof prop === 'string' && CLIENT_READS.has(prop)) {
        return (key: string, opts?: any) => pinsStore(opts)
          ? target[prop](key, opts)
          : readOr(prop, opts?.bucket ?? fb.bucket, key, () => target[prop](key, opts), () => fallback()[prop](key, opts));
      }
      return passThrough(target, prop);
    },
  });
}

/**
 * Does the backup object actually still exist? Three answers, not two.
 *
 *   'present'      — S3 says the object is there.
 *   'missing'      — S3 says it is not. Terminal: reapS3Keys deleted it and it
 *                    is not coming back.
 *   'unverifiable' — we could not ask (no credentials configured) or S3
 *                    answered something other than "absent". NOT the same as
 *                    'missing', and must not be collapsed into it: one means
 *                    the data is gone, the other means we do not know, and a
 *                    tenant told "your backup was purged" about a transient S3
 *                    error would stop trying to recover data that is still there.
 *
 * The key is used VERBATIM. backup_s3_key is written by the host-agent as
 * s3Client.Key("backups", <id>.tar.zst), which has ALREADY applied
 * PT_S3_PREFIX — prod rows read `prod/backups/<id>.tar.zst`. Re-applying the
 * prefix here would 404 every real backup and turn this guard into a blanket
 * refusal to recover anything.
 */
type BackupProof = 'present' | 'missing' | 'unverifiable';
export async function proveBackupObject(bucket: string | null, key: string): Promise<BackupProof> {
  const cfg = s3Cfg();
  if (!cfg) return 'unverifiable';
  // The row may name a bucket other than the configured default (regional CAS).
  const bkt = bucket || cfg.bucket;
  const s3 = makeClient({ ...cfg, bucket: bkt });
  try {
    return (await s3.exists(key)) ? 'present' : 'missing';
  } catch (e: any) {
    // A throw is NOT absence — Bun's exists() returns false for 404 and throws
    // for anything else (403, DNS, TLS, timeout). Loud in the log, and the
    // caller refuses rather than guessing.
    console.warn(`[s3] backup-object probe failed for ${bkt}/${key}: ${e?.message ?? e}`);
    return 'unverifiable';
  }
}
