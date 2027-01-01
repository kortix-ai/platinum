// Where the volume S3 API keeps a multipart upload's parts until it completes.
//
// A volume takes a file whole: a block volume as one write (or an upload plan
// that names every 1 MiB block up front), a shared volume as one stream. S3
// sends a big file as parts, in any order, over hours, to any control plane
// behind the balancer. So the parts wait in the control plane's own object
// storage, under s3-multipart/<org>/<volume>/<upload id>/, and completing the
// upload writes the file once from them. Nothing about an upload is in the
// database: its id carries its creation time, meta.json its key, and each part
// a sidecar with its size, MD5 (its ETag) and the SHA-256 of each 1 MiB block
// (what a block volume's upload plan names, so completing needs no second read
// to hash).
//
// Bounded four ways: MAX_UPLOADS_PER_VOLUME open at once, MAX_PARTS parts
// each no bigger than a request body, UPLOAD_TTL_MS, after which the sweep
// (vol/gc.ts startVolumeLoops) deletes an upload nobody completed or aborted,
// and the volume's size: the bytes staged under all its open uploads together
// (stagedBytes) never pass what the volume could hold.
import { createHash, randomBytes } from 'node:crypto';
import { makeClient, s3Cfg } from '../s3';
import { checksummer, type ChecksumAlgo } from '../s3Checksum';

export const UPLOAD_TTL_MS = 24 * 3600_000;
export const MAX_UPLOADS_PER_VOLUME = 100;
export const MAX_PARTS = 10_000;
export const BLOCK = 1024 * 1024;

const UPLOAD_ID_RE = /^[0-9a-z]{9}[0-9a-f]{32}$/;
export const validUploadId = (id: string) => UPLOAD_ID_RE.test(id);
const createdAt = (id: string) => parseInt(id.slice(0, 9), 36);

export class StagingUnavailable extends Error {}
/** A part's bytes ran past the most a part may hold. */
export class PartTooLarge extends Error {
  constructor(max: number) { super(`a part is at most ${max} bytes`); this.name = 'PartTooLarge'; }
}

function store() {
  const cfg = s3Cfg();
  if (!cfg) throw new StagingUnavailable('object storage is not configured');
  return { s3: makeClient(cfg), root: `${cfg.prefix ? `${cfg.prefix}/` : ''}s3-multipart/` };
}

const volumeDir = (root: string, org: string, vol: string) => `${root}${org}/${vol}/`;
const uploadDir = (root: string, org: string, vol: string, id: string) => `${volumeDir(root, org, vol)}${id}/`;
const partName = (n: number) => `parts/${String(n).padStart(5, '0')}`;
/**
 * A part's bytes: each upload of a part is its own object (`rev`), never
 * overwritten, and the sidecar names the one its ETag and size describe. A
 * sidecar without `rev` (staged before revisions) names `parts/NNNNN.bin`.
 */
const partBin = (n: number, rev?: string) => `${partName(n)}${rev ? `.${rev}` : ''}.bin`;

/**
 * An upload's key, and what the object it completes is written as: its
 * Content-Type, headers and user metadata (vol/s3Objects.ts), and the flexible
 * checksum algorithm its parts carry (x-amz-checksum-algorithm on create).
 */
export type UploadMeta = { key: string; created: number; contentType?: string | null; headers?: Record<string, string>; checksumAlgo?: ChecksumAlgo };
/** A part's checksum (base64, the algorithm's digest) when the upload or the part named an algorithm. */
export type PartInfo = { n: number; size: number; etag: string; blocks: string[]; at: number; rev?: string; checksum?: { algo: ChecksumAlgo; value: string } };

async function listAll(s3: any, prefix: string, delimiter?: string): Promise<{ keys: string[]; prefixes: string[] }> {
  const keys: string[] = [], prefixes: string[] = [];
  let token: string | undefined;
  for (let i = 0; i < 1000; i++) {
    const r = await s3.list({ prefix, ...(delimiter ? { delimiter } : {}), ...(token ? { continuationToken: token } : {}), maxKeys: 1000 });
    for (const c of r.contents ?? []) keys.push(c.key);
    for (const p of r.commonPrefixes ?? []) prefixes.push(p.prefix);
    if (!r.isTruncated || !r.nextContinuationToken) break;
    token = r.nextContinuationToken;
  }
  return { keys, prefixes };
}

async function deleteAll(s3: any, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 16) {
    await Promise.all(keys.slice(i, i + 16).map(async (key) => {
      try {
        await s3.delete(key);
      } catch (e: any) {
        // The store may have applied DELETE before the response was lost.
        // Keep the upload discoverable unless absence is confirmed.
        if (e?.code !== 'ConnectionClosed' || await s3.file(key).exists()) throw e;
      }
    }));
  }
}

/** The ids of the volume's open uploads, oldest first, from one folder listing; an expired one found here is deleted. */
async function openUploadIds(org: string, vol: string): Promise<string[]> {
  const { s3, root } = store();
  const { prefixes } = await listAll(s3, volumeDir(root, org, vol), '/');
  const out: string[] = [];
  for (const p of prefixes) {
    const id = p.slice(0, -1).split('/').pop()!;
    if (!validUploadId(id)) continue;
    if (Date.now() - createdAt(id) > UPLOAD_TTL_MS) { await dropUpload(org, vol, id); continue; }
    out.push(id);
  }
  return out.sort();
}

/** The volume's open uploads, oldest first, each with its meta (one object-store read an upload). */
export async function openUploads(org: string, vol: string): Promise<Array<{ id: string; meta: UploadMeta | null }>> {
  const ids = await openUploadIds(org, vol);
  const out: Array<{ id: string; meta: UploadMeta | null }> = [];
  for (let i = 0; i < ids.length; i += 16) {
    out.push(...await Promise.all(ids.slice(i, i + 16).map(async (id) => ({ id, meta: await uploadMeta(org, vol, id) }))));
  }
  return out;
}

/**
 * A new upload of `key`, or null when the volume already has
 * MAX_UPLOADS_PER_VOLUME open. The open ones are counted by their folders: an
 * upload's id carries its age, so none of their metas is read.
 */
export async function createUpload(org: string, vol: string, key: string, object: Omit<UploadMeta, 'key' | 'created'> = {}): Promise<string | null> {
  if ((await openUploadIds(org, vol)).length >= MAX_UPLOADS_PER_VOLUME) return null;
  const { s3, root } = store();
  const id = Date.now().toString(36).padStart(9, '0') + randomBytes(16).toString('hex');
  const meta: UploadMeta = { key, created: createdAt(id), ...object };
  await s3.write(`${uploadDir(root, org, vol, id)}meta.json`, JSON.stringify(meta));
  return id;
}

/** The upload's meta, or null when there is no such upload (never made, completed, aborted or expired). */
export async function uploadMeta(org: string, vol: string, id: string): Promise<UploadMeta | null> {
  if (!validUploadId(id) || Date.now() - createdAt(id) > UPLOAD_TTL_MS) return null;
  const { s3, root } = store();
  const f = s3.file(`${uploadDir(root, org, vol, id)}meta.json`);
  try {
    return await f.json() as UploadMeta;
  } catch (e: any) {
    if (e?.code === 'NoSuchKey' || /NoSuchKey|not found|404/i.test(String(e?.message ?? e))) return null;
    throw e;
  }
}

/**
 * Store part `n` from `body`, hashing as it passes: the part's MD5 (its ETag)
 * and each 1 MiB block's SHA-256. The body must end where its signature says
 * (verifiedBody errors it otherwise), and at most `maxBytes` (PartTooLarge
 * past it); a part that fails is not recorded. With `algo`, the part's
 * flexible checksum is computed too (a declared one is verifiedBody's to
 * check; this is the value the composite is made of).
 */
export async function putPart(org: string, vol: string, id: string, n: number, body: ReadableStream<Uint8Array>, maxBytes: number, algo?: ChecksumAlgo | null): Promise<PartInfo> {
  const { s3, root } = store();
  const md5 = createHash('md5');
  const ck = algo ? checksummer(algo) : null;
  const blocks: string[] = [];
  let block = createHash('sha256'), inBlock = 0, size = 0, over = false;
  const hashed = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctl) {
      size += chunk.byteLength;
      if (size > maxBytes) { over = true; throw new PartTooLarge(maxBytes); }
      md5.update(chunk);
      ck?.update(chunk);
      for (let o = 0; o < chunk.byteLength;) {
        const take = Math.min(BLOCK - inBlock, chunk.byteLength - o);
        block.update(chunk.subarray(o, o + take));
        inBlock += take; o += take;
        if (inBlock === BLOCK) { blocks.push(block.digest('hex')); block = createHash('sha256'); inBlock = 0; }
      }
      ctl.enqueue(chunk);
    },
    flush() { if (inBlock > 0) blocks.push(block.digest('hex')); },
  }));
  const dir = uploadDir(root, org, vol, id);
  // Bun's S3 writer reads the stream itself; a stream error rejects the write.
  // A store that fails the write (a 5xx, a dropped connection) is the client's
  // to retry: the part is not recorded, and S3 clients resend a part on a 503.
  const failed = (e: any) => new StagingUnavailable(`the part could not be staged (${String(e?.code ?? e?.message ?? e).slice(0, 120)}); retry it`);
  // The bytes go to a new object, so a replacement that fails (or races a
  // completion) never changes the bytes an earlier sidecar names; the
  // sidecar, written last, switches the part to them in one write.
  const rev = randomBytes(8).toString('hex');
  await s3.write(`${dir}${partBin(n, rev)}`, new Response(hashed)).catch((e: unknown) => { throw over ? new PartTooLarge(maxBytes) : failed(e); });
  const info: PartInfo = { n, size, etag: md5.digest('hex'), blocks, at: Date.now(), rev, ...(algo && ck ? { checksum: { algo, value: ck.digest() } } : {}) };
  const prev = await (s3.file(`${dir}${partName(n)}.json`).json() as Promise<PartInfo>).catch(() => null);
  await s3.write(`${dir}${partName(n)}.json`, JSON.stringify(info)).catch((e: unknown) => {
    void s3.delete(`${dir}${partBin(n, rev)}`).catch(() => {});
    throw failed(e);
  });
  // The replaced bytes: a completion still reading them fails (S3's
  // InvalidPart for a replaced part) rather than publish other bytes. One
  // that is not deleted here goes with the upload (dropUpload lists them all).
  if (prev && prev.rev !== rev) await s3.delete(`${dir}${partBin(n, prev.rev)}`).catch(() => {});
  noteStaged(org, vol, id, n, size);
  return info;
}

/** Every part's sidecar, by part number. */
export async function partInfos(org: string, vol: string, id: string): Promise<PartInfo[]> {
  const { s3, root } = store();
  const dir = uploadDir(root, org, vol, id);
  const { keys } = await listAll(s3, `${dir}parts/`);
  const json = keys.filter((k) => k.endsWith('.json'));
  const out: PartInfo[] = [];
  for (let i = 0; i < json.length; i += 16) {
    out.push(...await Promise.all(json.slice(i, i + 16).map((k) => s3.file(k).json() as Promise<PartInfo>)));
  }
  return out.sort((a, b) => a.n - b.n);
}

/** The bytes of the part revision `p` (a sidecar from partInfos) describes. */
export function partStream(org: string, vol: string, id: string, p: PartInfo): ReadableStream<Uint8Array> {
  const { s3, root } = store();
  return s3.file(`${uploadDir(root, org, vol, id)}${partBin(p.n, p.rev)}`).stream();
}

/**
 * The part bytes staged under a volume's open uploads, by upload and part
 * number (every revision still held counts: it is stored until deleted).
 */
export type Staged = { total: number; parts: Map<string, Map<number, number>> };
/** This upload's staged bytes, but for part `except` (the one being replaced). */
export const uploadStaged = (s: Staged, id: string, except?: number) => {
  let n = 0;
  for (const [k, b] of s.parts.get(id) ?? []) if (k !== except) n += b;
  return n;
};
/** The volume's staged bytes, but for part `except` of upload `id`. */
export const volumeStagedExcept = (s: Staged, id: string, except: number) => s.total - (s.parts.get(id)?.get(except) ?? 0);

// WHY: a part's check lists the volume's staging folder; a run of parts lists
// it once per STAGED_TTL_MS on this server (parts that arrive together share
// one listing), and this server's own parts are added as they land. Other
// servers' parts in that window are the slack: at most their in-flight parts
// (takePartSlot) each.
const STAGED_TTL_MS = 5_000;
const STAGED_CACHE_MAX = 10_000;
const stagedCache = new Map<string, { at: number; s: Staged }>();
const stagedListing = new Map<string, Promise<Staged>>();
const PART_KEY_RE = /^([0-9a-z]{9}[0-9a-f]{32})\/parts\/(\d{5})(?:\.[0-9a-f]+)?\.bin$/;
let stagedListings = 0;
/** Staging-folder listings stagedBytes has made in this process. */
export const __stagedListingsForTests = () => stagedListings;

/** The volume's staged bytes (one listing of its staging folder, cached briefly). */
export async function stagedBytes(org: string, vol: string): Promise<Staged> {
  const ck = `${org}/${vol}`;
  const hit = stagedCache.get(ck);
  if (hit && Date.now() - hit.at < STAGED_TTL_MS) return hit.s;
  const pending = stagedListing.get(ck);
  if (pending) return pending;
  const p = listStaged(org, vol).then((s) => {
    // A drop while this listed may have been counted: cache only an unspoiled answer.
    if (stagedListing.get(ck) === p) {
      if (stagedCache.size >= STAGED_CACHE_MAX) stagedCache.delete(stagedCache.keys().next().value!);
      stagedCache.set(ck, { at: Date.now(), s });
    }
    return s;
  }).finally(() => { if (stagedListing.get(ck) === p) stagedListing.delete(ck); });
  stagedListing.set(ck, p);
  return p;
}

async function listStaged(org: string, vol: string): Promise<Staged> {
  stagedListings++;
  const { s3, root } = store();
  const dir = volumeDir(root, org, vol);
  const s: Staged = { total: 0, parts: new Map() };
  let token: string | undefined;
  for (let i = 0; i < 1000; i++) {
    const r = await s3.list({ prefix: dir, ...(token ? { continuationToken: token } : {}), maxKeys: 1000 });
    for (const c of r.contents ?? []) {
      const m = PART_KEY_RE.exec(String(c.key).slice(dir.length));
      if (!m || Date.now() - createdAt(m[1]!) > UPLOAD_TTL_MS) continue;
      const size = Number(c.size ?? 0);
      let up = s.parts.get(m[1]!);
      if (!up) s.parts.set(m[1]!, (up = new Map()));
      up.set(Number(m[2]), (up.get(Number(m[2])) ?? 0) + size);
      s.total += size;
    }
    if (!r.isTruncated || !r.nextContinuationToken) break;
    token = r.nextContinuationToken;
  }
  return s;
}

/** Forget the volume's staged figure (an upload's parts went), and any listing still running. */
function forgetStaged(org: string, vol: string): void {
  stagedCache.delete(`${org}/${vol}`);
  stagedListing.delete(`${org}/${vol}`);
}

/** A part this server staged: counted in the cached figure until the next listing. */
function noteStaged(org: string, vol: string, id: string, n: number, size: number): void {
  const hit = stagedCache.get(`${org}/${vol}`);
  if (!hit) return;
  let up = hit.s.parts.get(id);
  if (!up) hit.s.parts.set(id, (up = new Map()));
  hit.s.total += size - (up.get(n) ?? 0);
  up.set(n, size);
}

/** Delete an upload and every part it holds. */
export async function dropUpload(org: string, vol: string, id: string): Promise<void> {
  forgetStaged(org, vol);
  const { s3, root } = store();
  const dir = uploadDir(root, org, vol, id);
  const { keys } = await listAll(s3, dir);
  // meta.json last: while it is there the upload can still be found and aborted.
  await deleteAll(s3, keys.filter((k) => !k.endsWith('/meta.json')));
  // Again once the parts are gone: a part's check between the two listed them.
  forgetStaged(org, vol);
  await deleteAll(s3, keys.filter((k) => k.endsWith('/meta.json')));
}

/**
 * Delete every upload older than UPLOAD_TTL_MS, in every org. Returns how
 * many. Walked org, volume, upload (folder listings): only an expired
 * upload's own keys are listed, so no number of parts staged anywhere keeps
 * the sweep from reaching one (a listing of every key stopped at its
 * 1000-page bound, a million keys in).
 */
export async function sweepExpiredUploads(now = Date.now()): Promise<number> {
  if (!s3Cfg()) return 0;
  const { s3, root } = store();
  const name = (prefix: string) => prefix.slice(0, -1).split('/').pop()!;
  let n = 0;
  for (const org of (await listAll(s3, root, '/')).prefixes) {
    for (const vol of (await listAll(s3, org, '/')).prefixes) {
      for (const up of (await listAll(s3, vol, '/')).prefixes) {
        const id = name(up);
        if (!validUploadId(id) || now - createdAt(id) <= UPLOAD_TTL_MS) continue;
        await dropUpload(name(org), name(vol), id);
        n++;
      }
    }
  }
  return n;
}
