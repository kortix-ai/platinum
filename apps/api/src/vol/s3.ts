// The control plane's view of the volume namespace in the bucket: key layout
// (contract section 3) and the handful of object operations the CP performs
// itself — commit.json and tags.json, the byte copies behind init/fork/restore
// commit dirs, and the GC's list/copy/stat/delete.
//
// Everything lives under <PT_S3_PREFIX>/vol/. The template CAS sweep lists only
// <prefix>/chunks/, so nothing here is structurally reachable by it.

import { s3Cfg, makeClient, isNotFound, type S3Cfg } from '../s3';
import { createHash } from 'node:crypto';

export type VolS3 = { cfg: S3Cfg; client: any };

/** Same storage identity as host-agent's volConfigFingerprint (no credentials). */
export function volStorageFingerprint(cfg: S3Cfg): string {
  const endpoint = cfg.endpoint.replace(/^https?:\/\//, '').replace(/\/$/, '').toLowerCase();
  const prefix = cfg.prefix.replace(/^\/+|\/+$/g, '');
  return createHash('sha256').update(`${endpoint}|${cfg.region}|${cfg.bucket}|${prefix ? prefix + '/' : ''}vol/`).digest('hex');
}

let cached: { key: string; s3: VolS3 } | null = null;

/** The configured bucket, or null when S3 is not configured on this CP. */
export function volS3(): VolS3 | null {
  const cfg = s3Cfg();
  if (!cfg) return null;
  const key = `${cfg.endpoint}\0${cfg.bucket}\0${cfg.prefix}\0${cfg.access}`;
  if (cached?.key !== key) cached = { key, s3: { cfg, client: makeClient(cfg) } };
  return cached.s3;
}

/** `<P>/vol/` — the root of every volume key. */
export function volRoot(cfg: S3Cfg): string {
  return cfg.prefix ? `${cfg.prefix}/vol/` : 'vol/';
}
/** `<P>/vol/<org>/` — what hosts receive as VolMount.s3Prefix. */
export const orgPrefix = (cfg: S3Cfg, org: string) => `${volRoot(cfg)}${org}/`;
export const commitDir = (cfg: S3Cfg, org: string, volumeId: string, commitId: string) =>
  `${orgPrefix(cfg, org)}${volumeId}/commits/${commitId}/`;
export const tagsKey = (cfg: S3Cfg, org: string, volumeId: string) => `${orgPrefix(cfg, org)}${volumeId}/tags.json`;
/** Where an unlanded commit's files wait (a day-stamped copy) before they are purged. Outside every org's prefix, so no sweep lists it. */
export const commitTrashRoot = (cfg: S3Cfg) => `${volRoot(cfg)}_trash/commits/`;
/**
 * One copy per pass (pass is unique per run): two passes over the same commit,
 * in this process or another, never delete or restore each other's copy.
 * Entries from before passes had an id have no pass segment.
 */
export const commitTrashKey = (cfg: S3Cfg, day: string, org: string, volumeId: string, commitId: string, pass: string, file: string) =>
  `${commitTrashRoot(cfg)}${day}/${org}/${volumeId}/${commitId}/${pass}/${file}`;
export const platformEmptyDir = (cfg: S3Cfg, sizeGiB: number) => `${volRoot(cfg)}_platform/empty/${sizeGiB}/`;
/**
 * Content-addressed namespaces: blocks, map segments and index pages, and
 * format 2's recipes (keyed by their block's sha) and packs.
 */
export type ObjKind = 'blocks' | 'maps' | 'idx' | 'recipes' | 'packs';
export const objKey = (cfg: S3Cfg, org: string, kind: ObjKind, sha: string) =>
  `${orgPrefix(cfg, org)}${kind}/${sha.slice(0, 2)}/${sha}`;
export const platformObjKey = (cfg: S3Cfg, kind: ObjKind, sha: string) =>
  `${volRoot(cfg)}_platform/${kind}/${sha.slice(0, 2)}/${sha}`;
/** The pseudo-org that holds the empty images and the root-volume seeds (host-agent volimg.PlatformOrg). */
export const PLATFORM_ORG = '_platform';
/** Where the _platform sweep quarantines one of its objects (host-agent volimg.TrashKey(PlatformOrg, ...)). */
export const platformTrashKey = (cfg: S3Cfg, kind: ObjKind, sha: string) =>
  `${volRoot(cfg)}_platform/trash/${kind}/${sha}`;
/** A root-volume seed's image.json and index.bin (host-agent volgw.RootfsDir). */
export const platformRootfsDir = (cfg: S3Cfg, key: string) => `${volRoot(cfg)}_platform/rootfs/${key}/`;
export const trashKey = (cfg: S3Cfg, org: string, kind: ObjKind, sha: string) =>
  `${orgPrefix(cfg, org)}trash/${kind}/${sha}`;

// ── object operations ─────────────────────────────────────────────────────

export async function putObject(s3: VolS3, key: string, body: string | Uint8Array | Blob, contentType = 'application/octet-stream'): Promise<void> {
  await s3.client.write(key, body, { type: contentType });
}

/** Whole object, or null when it does not exist. Any other failure throws. */
export async function getObject(s3: VolS3, key: string): Promise<Uint8Array | null> {
  const f = s3.client.file(key);
  try {
    // Retried like every other sweep call: a throttled GET during the walk
    // or a claim aborted the whole pass.
    return new Uint8Array(await withS3Retry(() => f.arrayBuffer()));
  } catch (e: any) {
    if (isNotFound(e)) return null;
    throw e;
  }
}

/**
 * Bytes [start, end) of an object: null when it does not exist, empty when
 * start is at or past its end. A server that ignores Range returns it whole.
 */
export async function getObjectRange(s3: VolS3, key: string, start: number, end: number): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await withS3Retry(() => s3.client.file(key).slice(start, end).arrayBuffer()));
  } catch (e: any) {
    if (isNotFound(e)) return null;
    if (start > 0 && /416|InvalidRange|not satisfiable/i.test(`${e?.code ?? ''} ${e?.message ?? ''}`)) return new Uint8Array(0);
    throw e;
  }
}

/**
 * True when `key` is listed with a size but its bytes do not come back: HEAD answers and a one-byte read
 * breaks off (Bun: S3Error ConnectionClosed) after withS3Retry's tries. Scaleway lost bytes this way twice
 * (2026-10-15 a CAS chunk, 2026-11-09 a Kortix index page). False when the object is absent, empty or reads.
 * Throws when the HEAD itself fails.
 */
export async function objectBytesLost(s3: VolS3, key: string): Promise<boolean> {
  const st = await statObject(s3, key);
  if (!st || st.size === 0) return false;
  try {
    await getObjectRange(s3, key, 0, 1);
    return false;
  } catch {
    return true;
  }
}

/** LastModified in epoch ms and size, or null when absent. Throws on anything but a clean absence. */
/** An S3 failure worth another try: throttling, a 5xx, or the network. */
export class S3Transient extends Error {}

/**
 * Runs one idempotent S3 call, retrying a transient failure a few times with
 * backoff. A sweep makes tens of thousands of these; one SlowDown or reset
 * connection used to abort the whole pass.
 */
/** Throttling: the provider asks for a back-off. */
function isS3Throttle(e: any): boolean {
  return !isNotFound(e) && /SlowDown|rate ?limit|too many requests|\b429\b/i.test(`${e?.code ?? ''} ${e?.message ?? ''}`);
}

/**
 * An S3 failure that says "not now" rather than "no": throttling, a 5xx, a
 * timeout (Scaleway's 408 RequestTimeout) or the network. withS3Retry retries
 * these; the sweep leaves a candidate whose copy still fails this way for its
 * next pass (sweep.ts SweepIO.transient).
 */
export function isTransientS3Error(e: any): boolean {
  if (isS3Throttle(e) || e instanceof S3Transient) return true;
  // Bun's client turns an error answer without an XML body (Scaleway's
  // 5xx: the bare phrase "an unexpected error has occurred", or nothing)
  // into code UnknownError with that phrase and no status. A refusal with
  // a body (AccessDenied, NoSuchKey) keeps its own code and is not retried.
  // Two writes of one key at once (a content-addressed segment that the
  // metadata flush and a fork both store) get a 409 OperationAborted: sent
  // again once the other write is done.
  return !isNotFound(e) && /ServiceUnavailable|InternalError|RequestTimeout|UnknownError|unexpected error|OperationAborted|conflicting conditional operation|ECONNRESET|ECONNREFUSED|socket|timed? ?out|fetch failed|\b50[0234]\b/i.test(`${e?.code ?? ''} ${e?.message ?? ''}`);
}

/** `attempts` in all; more, or `throttled`, when the provider asks for a back-off. */
export async function withS3Retry<T>(fn: () => Promise<T>, o: { attempts?: number; baseMs?: number; throttled?: number } = {}): Promise<T> {
  const attempts = o.attempts ?? 4;
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e: any) {
      // Throttling gets more patience than a blip: the provider asks for it
      // back off, and a sweep that gives up aborts the whole org's pass.
      const throttled = isS3Throttle(e);
      if (!isTransientS3Error(e) || i >= (throttled ? o.throttled ?? Math.max(attempts, 8) : attempts)) throw e;
      await Bun.sleep(Math.min((o.baseMs ?? 250) * 2 ** (i - 1), 8_000));
    }
  }
}

export async function statObject(s3: VolS3, key: string): Promise<{ mtimeMs: number; size: number } | null> {
  try {
    const st: any = await withS3Retry(() => s3.client.file(key).stat());
    const ms = new Date(st.lastModified).getTime();
    return { mtimeMs: Number.isFinite(ms) ? ms : NaN, size: Number(st.size ?? 0) };
  } catch (e: any) {
    if (isNotFound(e)) return null;
    throw e;
  }
}

export async function deleteObject(s3: VolS3, key: string): Promise<void> {
  await withS3Retry(() => s3.client.delete(key));
}

/** etag: as the store lists it, quotes removed; absent when it lists none. */
export type ListedObject = { key: string; size: number; mtimeMs: number; etag?: string };
/** Every object under `prefix`, page by page. A page error throws; callers fail closed. */
export async function* listObjects(s3: VolS3, prefix: string): AsyncGenerator<ListedObject> {
  let token: string | undefined;
  do {
    const page: any = await withS3Retry(() => s3.client.list({ prefix, maxKeys: 1000, continuationToken: token }));
    for (const obj of page?.contents ?? []) {
      const lm = obj.lastModified ? new Date(obj.lastModified).getTime() : NaN;
      const etag = typeof obj.eTag === 'string' && obj.eTag ? obj.eTag.replace(/^"|"$/g, '') : undefined;
      yield { key: String(obj.key), size: typeof obj.size === 'number' ? obj.size : 0, mtimeMs: lm, ...(etag ? { etag } : {}) };
    }
    // A truncated page with no token would end the listing early. Callers treat
    // a listing as complete (a sweep's live set, its candidates), so fail closed.
    if (page?.isTruncated && !page?.nextContinuationToken) {
      throw new Error(`s3 list under "${prefix}" is truncated but returned no continuation token; refusing a partial listing`);
    }
    token = page?.isTruncated ? page.nextContinuationToken : undefined;
  } while (token);
}

// One rule for "S3 said absent", shared with makeClient's read fallback (../s3.ts).
export { isNotFound };

// Server-side CopyObject: no bytes pass through the control plane. Bun's
// S3Client has no copy, so this signs one request with aws4fetch, the same
// dependency casGC.ts uses for the same reason. Loaded lazily.
let aws: { key: string; client: Promise<any> } | null = null;
function awsClient(cfg: S3Cfg): Promise<any> {
  const key = `${cfg.access}\0${cfg.region}`;
  if (aws?.key !== key) {
    aws = {
      key,
      client: import('aws4fetch').then(({ AwsClient }) => new AwsClient({
        accessKeyId: cfg.access, secretAccessKey: cfg.secret, region: cfg.region, service: 's3',
      })),
    };
  }
  return aws.client;
}

/** Test seam: replace server-side copy without reaching S3. */
type VolCopyFn = (srcKey: string, dstKey: string, opts?: { refresh?: boolean }) => Promise<void>;
let copyImpl: VolCopyFn | null = null;
export function __setVolCopyImpl(fn: VolCopyFn | null): void { copyImpl = fn; }

/**
 * Server-side copy. `refresh` rewrites the metadata (REPLACE), which is what
 * lets an object be copied onto itself: the claim-on-dedup that moves its
 * LastModified so an in-flight sweep sees it was claimed and backs off.
 */
export async function copyObject(s3: VolS3, srcKey: string, dstKey: string, opts: { refresh?: boolean } = {}): Promise<void> {
  if (copyImpl) return copyImpl(srcKey, dstKey, opts);
  const client = await awsClient(s3.cfg);
  const enc = (k: string) => k.split('/').map(encodeURIComponent).join('/');
  // A copy is idempotent (same source, same destination), so a throttled or
  // dropped one is simply sent again.
  await withS3Retry(async () => {
    const res = await client.fetch(`${s3.cfg.endpoint}/${s3.cfg.bucket}/${enc(dstKey)}`, {
      method: 'PUT',
      headers: {
        'x-amz-copy-source': `/${s3.cfg.bucket}/${enc(srcKey)}`,
        ...(opts.refresh ? { 'x-amz-metadata-directive': 'REPLACE' } : {}),
      },
    });
    const body = await res.text();
    if (!res.ok) {
      const msg = `CopyObject ${srcKey} -> ${dstKey}: HTTP ${res.status}: ${body.slice(0, 200)}`;
      throw res.status >= 500 || res.status === 429 || res.status === 408 ? new S3Transient(msg) : new Error(msg);
    }
    // A copy can fail after the status line was sent: an <Error> inside a 200.
    if (!body.includes('<CopyObjectResult')) throw new S3Transient(`CopyObject ${srcKey} -> ${dstKey}: 200 without CopyObjectResult: ${body.slice(0, 200)}`);
  });
}

// ── CAS wire envelope (internal/cas/codec.go) ─────────────────────────────
// v1 is the raw bytes; v2 is CA 5F 00 02 followed by a zstd frame.
const ZSTD_MAGIC = [0xca, 0x5f, 0x00, 0x02];
export function decodeEnvelope(blob: Uint8Array): Uint8Array {
  if (blob.length >= 4 && ZSTD_MAGIC.every((b, i) => blob[i] === b)) {
    return new Uint8Array((Bun as any).zstdDecompressSync(blob.subarray(4)));
  }
  return blob;
}
