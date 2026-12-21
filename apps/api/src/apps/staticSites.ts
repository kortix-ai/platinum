// Static sites: an app whose release is a folder of files, served by the
// control plane's proxy with no VM at all.
//
//   upload     POST /v1/apps/static/presign hands out a PUT URL for
//              static-bundles/<org>/<ulid>.tar.gz; the client uploads the
//              folder there as a .tar.gz.
//   release    the deploy worker reads the bundle once (unpackSite): every
//              regular file is checked, hashed and stored at
//              apps/sites/<org>/<sha256>, once per content, and the release
//              gets one app_site_files row per file. Nothing is booted.
//   give back  a release nothing can roll back to drops its rows, the objects
//              no other row of the org names, and its bundle (dropSiteFiles,
//              dropSiteBundle). orgErasure.ts deletes both prefixes of an org.
//   serve      serveStaticSite answers a visitor from those rows, streaming the
//              object from storage. A rollback copies an earlier release's rows
//              (no bytes move), so it is live as soon as its row is written.
//
// The bundle is untrusted input. It is read as a stream with hard bounds on
// what it can make us hold or write: MAX_STATIC_BUNDLE_BYTES compressed,
// MAX_STATIC_TOTAL_BYTES of files, MAX_STATIC_FILE_BYTES per file and
// MAX_STATIC_FILES files. Only regular files and directories are accepted: a
// link, a device or a FIFO refuses the whole bundle, as does a path that is
// absolute, climbs out with "..", or names an env file. It is read to its last
// byte: an archive with no end marker, with anything after it, or whose gzip
// checksum is wrong was damaged or cut short, and is refused.
//
// The upload itself has no size bound: a presigned PUT signs no length, so the
// store takes what it is sent (up to its own limit for one PUT). The bound is
// here, on the read, and the bundle of a release that failed is deleted.
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { createGunzip, gzip as gzipCb } from 'node:zlib';
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { z } from 'zod';
import { db } from '../db/client';
import { makeClient, s3Cfg } from '../s3';

export const MAX_STATIC_FILES = 10_000;
export const MAX_STATIC_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_STATIC_TOTAL_BYTES = 250 * 1024 * 1024;
export const MAX_STATIC_BUNDLE_BYTES = 250 * 1024 * 1024;
/** Directory entries a bundle may hold besides its files. */
const MAX_STATIC_DIRS = 10_000;
/** Decompressed bytes read in all, headers and padding included: past it the bundle is a bomb. */
const MAX_TAR_BYTES = MAX_STATIC_TOTAL_BYTES + 64 * 1024 * 1024;
/** A pax or GNU long-name header's own body. */
const MAX_META_BYTES = 64 * 1024;
const MAX_PATH_CHARS = 1024;

/** The bundle cannot be served: the release fails with this message. */
export class StaticBundleError extends Error {}

// ── keys ──────────────────────────────────────────────────────────────────

const ULID = '[0-9A-HJKMNP-TV-Z]{26}';
export const STATIC_BUNDLE_RE = new RegExp(`^static-bundles/([A-Za-z0-9_-]{1,128})/(${ULID})\\.tar\\.gz$`);

/** Where `orgId` uploads a static bundle. The org is in the key, so a key names who may deploy it. */
export const staticBundleKey = (orgId: string, id: string = ulid()): string => `static-bundles/${orgId}/${id}.tar.gz`;

/**
 * True when `key` is not one of the caller's own bundle keys. Admins may name
 * any. Unlike a build-context key the org is in the clear: the key gives away
 * nothing an org id does not, and the check needs no secret.
 */
export function isForeignStaticBundleKey(auth: { orgId?: string | null; role?: string | null }, key: string): boolean {
  if (auth.role === 'admin') return false;
  const m = STATIC_BUNDLE_RE.exec(key);
  return !m || m[1] !== String(auth.orgId ?? '');
}

export const staticBundleKeyField = () =>
  z.string().min(1).max(256).regex(STATIC_BUNDLE_RE, 'must be a key from POST /v1/apps/static/presign');

/** A file's bytes, by content: a file the same in two releases (or two apps of the org) is stored once. */
export const siteBlobKey = (orgId: string, sha256: string): string => `apps/sites/${orgId}/${sha256}`;

// ── paths and types ───────────────────────────────────────────────────────

/** Files that hold credentials on a developer's machine. `.env.example` and its like are documentation. */
export const isEnvFile = (name: string): boolean => /^\.env(\..+)?$/.test(name) && !/\.(example|sample|template|dist)$/.test(name);

/**
 * A bundle entry's name as the path it is served at: no leading "./" or "/",
 * no "." segment. Throws for anything that could name a file outside the site
 * or is not a plain name: "..", a backslash, a NUL or other control character,
 * an empty segment, an env file.
 */
export function sanitizeSitePath(raw: string): string {
  if (/[\x00-\x1f\x7f]/.test(raw)) throw new StaticBundleError(`${JSON.stringify(raw)}: control characters are not allowed in a file name`);
  if (raw.includes('\\')) throw new StaticBundleError(`${JSON.stringify(raw)}: backslashes are not allowed in a file name`);
  if (raw.startsWith('/')) throw new StaticBundleError(`${JSON.stringify(raw)}: absolute paths are not allowed`);
  const segs = raw.split('/').filter((s, i) => !(s === '.' || (s === '' && i === 0)));
  if (!segs.length) throw new StaticBundleError(`${JSON.stringify(raw)}: not a file name`);
  for (const s of segs) {
    if (s === '..') throw new StaticBundleError(`${JSON.stringify(raw)}: ".." is not allowed in a file name`);
    if (s === '') throw new StaticBundleError(`${JSON.stringify(raw)}: empty path segment`);
  }
  if (isEnvFile(segs.at(-1)!)) throw new StaticBundleError(`${segs.join('/')}: env files are never served; leave it out of the folder`);
  const path = segs.join('/');
  if (path.length > MAX_PATH_CHARS) throw new StaticBundleError(`${path.slice(0, 80)}…: file names are limited to ${MAX_PATH_CHARS} characters`);
  return path;
}

const MIME: Record<string, string> = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', cjs: 'text/javascript; charset=utf-8',
  json: 'application/json', map: 'application/json', webmanifest: 'application/manifest+json',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', avif: 'image/avif',
  gif: 'image/gif', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  txt: 'text/plain; charset=utf-8', xml: 'application/xml', wasm: 'application/wasm', pdf: 'application/pdf',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg',
};
export function contentTypeOf(path: string): string {
  const name = path.split('/').at(-1)!;
  const dot = name.lastIndexOf('.');
  return (dot > 0 && MIME[name.slice(dot + 1).toLowerCase()]) || 'application/octet-stream';
}

// ── storage ───────────────────────────────────────────────────────────────

export type StaticStorage = {
  /** The object's bytes, or null when there is no such object. */
  get(key: string): Promise<ReadableStream<Uint8Array> | null>;
  has(key: string): Promise<boolean>;
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  /** Deleting a key that is not there is success. */
  delete(key: string): Promise<void>;
};

function s3Storage(): StaticStorage {
  const cfg = s3Cfg();
  if (!cfg) throw new StaticBundleError('static sites need object storage, and none is configured');
  const s3 = makeClient(cfg);
  return {
    async get(key) { return (await s3.exists(key)) ? s3.file(key).stream() : null; },
    has: (key) => s3.exists(key),
    async put(key, bytes, contentType) { await s3.write(key, bytes, { type: contentType }); },
    async delete(key) { await s3.delete(key); },
  };
}

let testStorage: StaticStorage | null = null;
/** Test seam: stand in for object storage. */
export function __setStaticStorageForTests(s: StaticStorage | null): void { testStorage = s; forgetCached(); }
const storage = (): StaticStorage => testStorage ?? s3Storage();
/** Whether there is a store at all: with none, nothing was stored and there is nothing to delete. */
const hasStorage = (): boolean => testStorage !== null || s3Cfg() !== null;

// ── reading a bundle ──────────────────────────────────────────────────────

/** Exact-length reads over a byte stream, with a cap on the total. */
class ByteReader {
  private bufs: Buffer[] = [];
  private have = 0;
  private ended = false;
  total = 0;
  constructor(private it: AsyncIterator<Uint8Array>, private cap: number) {}
  /** `n` bytes, or null at a clean end; throws on a truncated one. */
  async read(n: number): Promise<Buffer | null> {
    while (this.have < n && !this.ended) {
      const b = await this.pull();
      if (!b) break;
      this.bufs.push(b);
      this.have += b.length;
    }
    if (this.have < n) {
      if (this.have === 0) return null;
      throw new StaticBundleError('the bundle is truncated');
    }
    const all = this.bufs.length === 1 ? this.bufs[0]! : Buffer.concat(this.bufs, this.have);
    const out = all.subarray(0, n);
    const rest = all.subarray(n);
    this.bufs = rest.length ? [rest] : [];
    this.have = rest.length;
    return out;
  }
  /** Read to the end, which is what makes gunzip check its trailer. False when any byte left is not zero. */
  async restIsZero(): Promise<boolean> {
    let zero = this.bufs.every(allZero);
    this.bufs = []; this.have = 0;
    while (!this.ended && zero) {
      const b = await this.pull();
      if (b) zero = allZero(b);
    }
    return zero;
  }
  private async pull(): Promise<Buffer | null> {
    const r = await this.it.next();
    if (r.done) { this.ended = true; return null; }
    const b = Buffer.from(r.value.buffer, r.value.byteOffset, r.value.byteLength);
    this.total += b.length;
    if (this.total > this.cap) throw new StaticBundleError(`the bundle unpacks to more than ${mib(MAX_STATIC_TOTAL_BYTES)} MiB`);
    return b;
  }
}
const ZEROS = Buffer.alloc(64 * 1024);
function allZero(b: Buffer): boolean {
  for (let i = 0; i < b.length; i += ZEROS.length) {
    const part = b.subarray(i, i + ZEROS.length);
    if (!part.equals(ZEROS.subarray(0, part.length))) return false;
  }
  return true;
}

const mib = (n: number) => Math.round(n / (1024 * 1024));
const cstr = (b: Buffer, at: number, len: number): Buffer => { const s = b.subarray(at, at + len); const z = s.indexOf(0); return z < 0 ? s : s.subarray(0, z); };
/** A name's bytes as text. Bytes that are not UTF-8 would be served at a path nobody can ask for. */
function nameOf(b: Buffer): string {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b); }
  catch { throw new StaticBundleError('a file name in the bundle is not UTF-8'); }
}
function octal(b: Buffer, at: number, len: number, what: string): number {
  if (b[at]! & 0x80) throw new StaticBundleError(`a ${what} in the bundle is too large`);
  const s = cstr(b, at, len).toString('latin1').trim();
  if (!/^[0-7]*$/.test(s)) throw new StaticBundleError('the bundle is not a tar archive');
  return s ? parseInt(s, 8) : 0;
}
function checksumOk(h: Buffer): boolean {
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!;
  return sum === octal(h, 148, 8, 'checksum');
}
/** pax records: "<len> <key>=<value>\n", end to end, <len> counting the whole record. Anything else is refused. */
function paxRecords(body: Buffer): Map<string, Buffer> {
  const bad = () => new StaticBundleError('the bundle has a malformed pax header');
  const out = new Map<string, Buffer>();
  let at = 0;
  while (at < body.length) {
    const sp = body.indexOf(0x20, at);
    const digits = sp < 0 ? '' : body.subarray(at, sp).toString('latin1');
    if (!/^[1-9]\d{0,6}$/.test(digits)) throw bad();
    const end = at + Number(digits);
    if (end > body.length || end <= sp + 1 || body[end - 1] !== 0x0a) throw bad();
    const rec = body.subarray(sp + 1, end - 1);
    const eq = rec.indexOf(0x3d);
    if (eq < 1) throw bad();
    const key = rec.subarray(0, eq).toString('utf8');
    // The file's bytes would be a map of holes, not the file.
    if (key.startsWith('GNU.sparse.')) throw new StaticBundleError('sparse files are not allowed in a static site');
    out.set(key, rec.subarray(eq + 1));
    at = end;
  }
  return out;
}

export type SiteFile = { path: string; bytes: Buffer };

/**
 * Every regular file of a .tar.gz, in order, after the checks in the header.
 * `onFile` is awaited before the next is read, so a slow consumer slows the
 * read instead of piling files up in memory.
 */
export async function readSiteBundle(gz: ReadableStream<Uint8Array>, onFile: (f: SiteFile) => Promise<void>): Promise<{ files: number; bytes: number }> {
  let compressed = 0;
  const src = Readable.fromWeb(gz as any);
  const gunzip = createGunzip();
  src.on('data', (b: Buffer) => {
    compressed += b.length;
    if (compressed > MAX_STATIC_BUNDLE_BYTES) src.destroy(new StaticBundleError(`the bundle is larger than ${mib(MAX_STATIC_BUNDLE_BYTES)} MiB`));
  });
  src.on('error', (e) => gunzip.destroy(e));
  src.pipe(gunzip);
  const r = new ByteReader(gunzip[Symbol.asyncIterator](), MAX_TAR_BYTES);
  const seen = new Set<string>();
  let files = 0, bytes = 0, dirs = 0;
  /** What a pax or long-name header said of the entry after it; null when none is waiting for one. */
  let next: { path?: string; size?: number } | null = null;
  try {
    for (;;) {
      const h = await r.read(512);
      if (!h) throw new StaticBundleError('the bundle is truncated: it has no end marker');
      if (allZero(h)) {
        const second = await r.read(512);
        if (!second || !allZero(second)) throw new StaticBundleError('the bundle is truncated: its end marker is incomplete');
        if (next) throw new StaticBundleError('the bundle ends in a header with no file after it');
        if (!await r.restIsZero()) throw new StaticBundleError('the bundle has data after its end');
        break;
      }
      if (!checksumOk(h)) throw new StaticBundleError('the bundle is not a tar archive (bad header checksum)');
      const type = String.fromCharCode(h[156]!);
      let size = octal(h, 124, 12, 'file');
      const body = async (max: number, what: string): Promise<Buffer> => {
        if (size > max) throw new StaticBundleError(what);
        const b = size ? await r.read(size) : Buffer.alloc(0);
        if (!b) throw new StaticBundleError('the bundle is truncated');
        const pad = (512 - (size % 512)) % 512;
        if (pad && !(await r.read(pad))) throw new StaticBundleError('the bundle is truncated');
        return b;
      };
      if (type === 'x') {
        const pax = paxRecords(await body(MAX_META_BYTES, 'the bundle has an oversized pax header'));
        next ??= {};
        // An empty value means "as the entry's own header says".
        const path = pax.get('path'), sizeText = pax.get('size')?.toString('latin1');
        if (path?.length) next.path = nameOf(path);
        if (sizeText) {
          if (!/^\d{1,12}$/.test(sizeText)) throw new StaticBundleError('the bundle has a malformed pax header');
          next.size = Number(sizeText);
        }
        continue;
      }
      if (type === 'g') {
        // For every entry after it. Archivers put a comment here; a path or a size for all of them names no real folder.
        const pax = paxRecords(await body(MAX_META_BYTES, 'the bundle has an oversized pax header'));
        if (pax.has('path') || pax.has('size')) throw new StaticBundleError('the bundle has a malformed pax header');
        continue;
      }
      if (type === 'L') {
        const name = cstr(await body(MAX_META_BYTES, 'the bundle has an oversized long name'), 0, MAX_META_BYTES);
        if (!name.length) throw new StaticBundleError('the bundle has a malformed long name');
        next = { ...next, path: nameOf(name) };
        continue;
      }
      const magic = h.subarray(257, 262).toString('ascii') === 'ustar';
      // GNU's own format ("ustar  ") keeps times where POSIX has the prefix.
      const prefix = magic && h[262] === 0 ? nameOf(cstr(h, 345, 155)) : '';
      const raw: string = next?.path ?? (prefix ? `${prefix}/${nameOf(cstr(h, 0, 100))}` : nameOf(cstr(h, 0, 100)));
      if (next?.size !== undefined) size = next.size;
      next = null;
      if (type === '1' || type === '2' || type === 'K') throw new StaticBundleError(`${JSON.stringify(raw)}: links are not allowed in a static site; copy the file in instead`);
      if (type === '3' || type === '4' || type === '6') throw new StaticBundleError(`${JSON.stringify(raw)}: only regular files and folders are allowed`);
      if (type === '5') {
        // A folder is implied by its files; its name is still checked.
        const name = raw.replace(/\/+$/, '');
        if (name && name !== '.') sanitizeSitePath(name);
        if (++dirs > MAX_STATIC_DIRS) throw new StaticBundleError(`the bundle has more than ${MAX_STATIC_DIRS} folders`);
        await body(0, 'the bundle has a folder with contents');
        continue;
      }
      if (type !== '0' && type !== '\0' && type !== '7') throw new StaticBundleError(`${JSON.stringify(raw)}: unsupported tar entry type ${JSON.stringify(type)}`);
      const path = sanitizeSitePath(raw);
      if (seen.has(path)) throw new StaticBundleError(`${path} is in the bundle twice`);
      seen.add(path);
      if (++files > MAX_STATIC_FILES) throw new StaticBundleError(`the bundle has more than ${MAX_STATIC_FILES} files`);
      if (size > MAX_STATIC_FILE_BYTES) throw new StaticBundleError(`${path} is larger than ${mib(MAX_STATIC_FILE_BYTES)} MiB`);
      bytes += size;
      if (bytes > MAX_STATIC_TOTAL_BYTES) throw new StaticBundleError(`the files add up to more than ${mib(MAX_STATIC_TOTAL_BYTES)} MiB`);
      await onFile({ path, bytes: await body(MAX_STATIC_FILE_BYTES, `${path} is larger than ${mib(MAX_STATIC_FILE_BYTES)} MiB`) });
    }
  } catch (e: any) {
    if (e instanceof StaticBundleError) throw e;
    // zlib's own words for a stream that is not gzip, or ends early.
    if (e?.code?.startsWith?.('Z_') || /incorrect header check|unexpected end of file/i.test(String(e?.message))) throw new StaticBundleError('the bundle is not a .tar.gz, or was damaged or cut short');
    throw e;
  } finally {
    src.destroy();
    gunzip.destroy();
  }
  if (!files) throw new StaticBundleError('the bundle has no files');
  return { files, bytes };
}

export type SiteFileRow = { path: string; sha256: string; sizeBytes: number; contentType: string };

/** Files stored at once while the bundle is read, and how many of their bytes may wait. */
const UPLOAD_WIDTH = 8;
const UPLOAD_BYTES_IN_FLIGHT = 64 * 1024 * 1024;
/** Files claimed in one statement before they are stored, and the bytes that end a batch early. */
const CLAIM_FILES = 200;
const CLAIM_BYTES = 16 * 1024 * 1024;

/**
 * Read the release's bundle and store its files: each content once (a HEAD
 * first, so a file another release already stored is not sent again).
 *
 * `claim` writes a batch's rows, and is awaited before any of its files is
 * looked for or stored. From then on dropSiteFiles sees them named and leaves
 * the objects alone; and whatever a release that dies half way stored has a row
 * to find it by.
 *
 * However this ends, nothing it started is still running when it does.
 */
export async function unpackSite(orgId: string, bundleKey: string, claim: (rows: SiteFileRow[]) => Promise<void>): Promise<{ files: number; uploaded: number }> {
  if (isForeignStaticBundleKey({ orgId }, bundleKey)) throw new StaticBundleError('the bundle does not belong to this organization');
  const st = storage();
  const gz = await st.get(bundleKey);
  if (!gz) throw new StaticBundleError('the uploaded bundle is not there; upload it again');
  const started = new Set<string>();
  const inFlight = new Set<Promise<void>>();
  let waitingBytes = 0, uploaded = 0, batchBytes = 0;
  let failed: { error: unknown } | null = null;
  let batch: { row: SiteFileRow; bytes: Buffer }[] = [];

  const store = async ({ row, bytes }: { row: SiteFileRow; bytes: Buffer }): Promise<void> => {
    try {
      const key = siteBlobKey(orgId, row.sha256);
      if (!await st.has(key)) { await st.put(key, bytes, row.contentType); uploaded++; }
    } catch (error) { failed ??= { error }; }
  };
  const flush = async (): Promise<void> => {
    const files = batch;
    batch = []; batchBytes = 0;
    if (!files.length) return;
    await claim(files.map((f) => f.row));
    for (const f of files) {
      if (started.has(f.row.sha256)) continue;
      while (inFlight.size >= UPLOAD_WIDTH || (inFlight.size && waitingBytes + f.bytes.length > UPLOAD_BYTES_IN_FLIGHT)) await Promise.race(inFlight);
      if (failed) throw failed.error;
      started.add(f.row.sha256);
      waitingBytes += f.bytes.length;
      const p: Promise<void> = store(f).then(() => { waitingBytes -= f.bytes.length; inFlight.delete(p); });
      inFlight.add(p);
    }
  };
  let files: number;
  try {
    ({ files } = await readSiteBundle(gz, async (f) => {
      const sha256 = createHash('sha256').update(f.bytes).digest('hex');
      batch.push({ row: { path: f.path, sha256, sizeBytes: f.bytes.length, contentType: contentTypeOf(f.path) }, bytes: f.bytes });
      batchBytes += f.bytes.length;
      if (batch.length >= CLAIM_FILES || batchBytes >= CLAIM_BYTES) await flush();
    }));
    await flush();
  } finally {
    // `store` never rejects, so this waits for every write that was started.
    await Promise.all(inFlight);
  }
  // Set by store(), which the compiler does not follow.
  const f = failed as { error: unknown } | null;
  if (f) throw f.error;
  return { files, uploaded };
}

// ── a release's rows, and the objects they name ───────────────────────────
//
// An object lives as long as some app_site_files row of its org names it.
// Naming one and deleting one that is not named exclude each other per org:
// a claim takes the org's lock shared, a drop takes it alone and holds it
// until its objects are gone. So a file a deploy finds already stored was
// claimed first, and cannot be deleted under it.

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
/** Throws unless the caller still holds the release, and keeps it held until the transaction ends (apps/worker.ts). */
export type Held = (tx: Tx) => Promise<void>;

const lockName = (orgId: string) => sql`hashtext(${`static-site-objects:${orgId}`})`;
const ROWS_PER_DROP = 256;
const DELETE_WIDTH = 16;

/** Name files as the release's. */
export async function claimSiteFiles(orgId: string, deploymentId: string, rows: SiteFileRow[], held: Held): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(${lockName(orgId)})`);
    await held(tx);
    await tx.execute(sql`INSERT INTO app_site_files (deployment_id, path, sha256, size_bytes, content_type)
      SELECT ${deploymentId}, f.path, f.sha256, f.size_bytes, f.content_type
        FROM jsonb_to_recordset(${JSON.stringify(rows.map((r) => ({ path: r.path, sha256: r.sha256, size_bytes: r.sizeBytes, content_type: r.contentType })))}::jsonb)
          AS f(path text, sha256 text, size_bytes int, content_type text)`);
  });
}

/** Give the release another's files, by row: no bytes move. Returns how many it got (0: the other gave its own back). */
export async function copySiteFiles(orgId: string, deploymentId: string, from: string, held: Held): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(${lockName(orgId)})`);
    await held(tx);
    const [r] = await tx.execute(sql`WITH got AS (
      INSERT INTO app_site_files (deployment_id, path, sha256, size_bytes, content_type)
      SELECT ${deploymentId}, f.path, f.sha256, f.size_bytes, f.content_type
        FROM app_site_files f JOIN app_deployments d ON d.id = f.deployment_id
       WHERE f.deployment_id = ${from} AND d.org_id = ${orgId} AND d.template_deleted_at IS NULL
      RETURNING 1) SELECT count(*)::int AS n FROM got`) as any[];
    return Number(r?.n ?? 0);
  });
}

/**
 * Take the release's rows away, and with them the objects nothing else names. A
 * batch at a time, each in one transaction with its deletes: one that fails
 * leaves its rows, so running this again finishes it.
 */
export async function dropSiteFiles(orgId: string, deploymentId: string, held: Held): Promise<void> {
  for (;;) {
    const [any] = await db.execute(sql`SELECT 1 FROM app_site_files WHERE deployment_id = ${deploymentId} LIMIT 1`) as any[];
    if (!any) return;
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${lockName(orgId)})`);
      await held(tx);
      const gone = await tx.execute(sql`DELETE FROM app_site_files WHERE deployment_id = ${deploymentId} AND path IN (
        SELECT path FROM app_site_files WHERE deployment_id = ${deploymentId} LIMIT ${ROWS_PER_DROP}) RETURNING sha256`) as any[];
      const shas = [...new Set(gone.map((r) => String(r.sha256)))];
      if (!shas.length || !hasStorage()) return;
      const named = new Set((await tx.execute(sql`SELECT DISTINCT f.sha256 FROM app_site_files f JOIN app_deployments d ON d.id = f.deployment_id
        WHERE d.org_id = ${orgId} AND f.sha256 IN (${sql.join(shas.map((x) => sql`${x}`), sql`, `)})`) as any[]).map((r) => String(r.sha256)));
      const st = storage();
      const free = shas.filter((x) => !named.has(x));
      for (let i = 0; i < free.length; i += DELETE_WIDTH) {
        // Settled, not raced: no delete may still be on its way once the lock is released.
        const done = await Promise.allSettled(free.slice(i, i + DELETE_WIDTH).map((x) => st.delete(siteBlobKey(orgId, x))));
        const bad = done.find((x) => x.status === 'rejected');
        if (bad) throw (bad as PromiseRejectedResult).reason;
      }
    });
  }
}

/**
 * Delete the bundle a given-back release was made from, unless another release
 * that has not been given back names it too: the last one out deletes it.
 */
export async function dropSiteBundle(orgId: string, deploymentId: string, bundleKey: string, held: Held): Promise<void> {
  // An admin may name any org's key; a release that did is not its owner.
  if (!hasStorage() || isForeignStaticBundleKey({ orgId }, bundleKey)) return;
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${lockName(orgId)})`);
    await held(tx);
    const [other] = await tx.execute(sql`SELECT 1 FROM app_deployments
      WHERE org_id = ${orgId} AND id <> ${deploymentId} AND template_deleted_at IS NULL
        AND source->>'kind' = 'static' AND source->>'bundle_s3_key' = ${bundleKey} LIMIT 1`) as any[];
    if (!other) await storage().delete(bundleKey);
  });
}

// ── serving ───────────────────────────────────────────────────────────────

export type StaticSiteRoute = { deploymentId: string; orgId: string; spa: boolean };

/** Small files kept in this process, by content (so never stale): what most page loads ask for. */
const CACHE_MAX_BYTES = 64 * 1024 * 1024;
/** Tiny files would otherwise be bounded only by their bytes: a map of millions of empty ones. */
const CACHE_MAX_FILES = 4096;
const CACHE_FILE_MAX_BYTES = 1024 * 1024;
const blobCache = new Map<string, Buffer>();
let cachedBytes = 0;
function forgetCached(): void { blobCache.clear(); cachedBytes = 0; }
function cached(key: string): Buffer | undefined {
  const b = blobCache.get(key);
  if (b) { blobCache.delete(key); blobCache.set(key, b); } // the least recently asked for goes first
  return b;
}
function remember(key: string, b: Buffer): void {
  if (b.length > CACHE_FILE_MAX_BYTES || blobCache.has(key)) return;
  blobCache.set(key, b);
  cachedBytes += b.length;
  for (const [k, v] of blobCache) {
    if (cachedBytes <= CACHE_MAX_BYTES && blobCache.size <= CACHE_MAX_FILES) break;
    blobCache.delete(k);
    cachedBytes -= v.length;
  }
}
/** Test seam: the cache's bounds, what it holds, and its one way in. */
export const __blobCacheForTests = { maxFiles: CACHE_MAX_FILES, maxBytes: CACHE_MAX_BYTES, remember, clear: forgetCached, held: () => ({ files: blobCache.size, bytes: cachedBytes }) };
async function readAll(s: ReadableStream<Uint8Array>): Promise<Buffer> {
  return Buffer.from(await new Response(s).arrayBuffer());
}

/** The request's path as a site path ('' = the root, trailing '/' kept); null when it cannot name a file. */
export function requestSitePath(pathname: string): string | null {
  let p: string;
  try { p = decodeURIComponent(pathname); } catch { return null; }
  if (/[\x00-\x1f\x7f\\]/.test(p) || !p.startsWith('/')) return null;
  const segs = p.slice(1).split('/');
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!;
    if (s === '.' || s === '..') return null;
    if (s === '' && i < segs.length - 1) return null;
  }
  return segs.join('/');
}

const HTML_CACHE = 'public, max-age=0, must-revalidate';
/**
 * Whether a file's name carries a hash of its content, as bundlers write it: a
 * new build gets a new name, so the old one may be kept forever. The last part
 * before the extension is 8 or more hex digits (app.1a2b3c4d.js), or 8
 * characters of base64 (index-BcD3fGhJ.js).
 *
 * Read narrowly, because a name wrongly taken for one is stale for a year,
 * while one missed only costs a 304 an hour. So a hex part needs a digit and a
 * letter (report-20261221.pdf is a date), and the other kind a digit before a
 * letter and a capital: my-overview.js, theme-DarkMode.css, logo-v2-final.png
 * and photo-IMG_1234.jpg are names, not hashes.
 */
export function isFingerprinted(path: string): boolean {
  const name = path.split('/').at(-1)!;
  const hex = /[.-]([0-9a-f]{8,64})(?:\.[a-z0-9]{1,8}){1,2}$/.exec(name)?.[1];
  if (hex && /\d/.test(hex) && /[a-f]/.test(hex)) return true;
  const b64 = /[.-]([0-9A-Za-z]{8})(?:\.[a-z0-9]{1,8}){1,2}$/.exec(name)?.[1];
  return !!b64 && /\d[A-Za-z]/.test(b64) && /[A-Z]/.test(b64);
}
export function cacheControlOf(path: string, contentType: string): string {
  if (contentType.startsWith('text/html')) return HTML_CACHE;
  return isFingerprinted(path) ? 'public, max-age=31536000, immutable' : 'public, max-age=3600';
}
const COMPRESSIBLE = /^(text\/|application\/(json|javascript|xml|manifest\+json|wasm)|image\/svg\+xml)/;
const GZIP_MIN = 1024;
const GZIP_MAX = 4 * 1024 * 1024;
const gzip = promisify(gzipCb) as (b: Buffer) => Promise<Buffer>;

/** Whether the client takes gzip, and does not rank the plain file above it (RFC 9110 12.5.3). */
export function acceptsGzip(header: string | null): boolean {
  const q = new Map<string, number>();
  for (const part of (header ?? '').split(',')) {
    const [name, ...params] = part.split(';').map((x) => x.trim().toLowerCase());
    if (!name) continue;
    const weight = params.find((x) => /^q\s*=/.test(x))?.replace(/^q\s*=\s*/, '');
    // A weight that is not one is not a yes.
    q.set(name === 'x-gzip' ? 'gzip' : name, weight === undefined ? 1 : /^(0(\.\d{0,3})?|1(\.0{0,3})?)$/.test(weight) ? Number(weight) : 0);
  }
  const want = q.get('gzip') ?? q.get('*') ?? 0;
  return want > 0 && want >= (q.get('identity') ?? 0);
}

function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  return header.split(',').some((t) => { const v = t.trim(); return v === '*' || v === etag || v === `W/${etag}`; });
}

type FileRow = { path: string; sha256: string; size_bytes: number; content_type: string };

/**
 * Answer a visitor of a static release. The file is the first of: the path
 * itself; for a folder path ("" or ending in "/"), its index.html; with spa,
 * the site's index.html for a path whose last segment has no dot; else 404
 * (with the site's 404.html when it has one). A folder asked for without its
 * slash is sent to the address with one, or its page's relative links would
 * resolve one folder up.
 */
export async function serveStaticSite(req: Request, site: StaticSiteRoute): Promise<Response> {
  const method = req.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    void req.body?.cancel().catch(() => {});
    return new Response('Method Not Allowed\n', { status: 405, headers: { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' } });
  }
  const url = new URL(req.url);
  const path = requestSitePath(url.pathname);
  if (path === null) return plain(400, 'Bad Request');
  const folder = path === '' || path.endsWith('/');
  const index = folder ? `${path}index.html` : `${path}/index.html`;
  const last = path.replace(/\/$/, '').split('/').at(-1)!;
  const spa = site.spa && !last.includes('.');
  const all = [...new Set([...(folder ? [] : [path]), index, ...(spa ? ['index.html'] : []), '404.html'])];
  const rows = await db.execute(sql`SELECT path, sha256, size_bytes, content_type FROM app_site_files
    WHERE deployment_id = ${site.deploymentId} AND path IN (${sql.join(all.map((p) => sql`${p}`), sql`, `)})`) as unknown as FileRow[];
  const by = new Map(rows.map((r) => [r.path, r]));
  const hit = by.get(folder ? index : path);
  if (!hit && !folder && by.has(index)) {
    // requestSitePath refused an empty segment, so this starts with one slash and stays on this host.
    return new Response(null, { status: 308, headers: { location: `${url.pathname}/${url.search}`, 'cache-control': HTML_CACHE } });
  }
  const fallback = !hit && spa ? by.get('index.html') : undefined;
  const missing = !hit && !fallback ? by.get('404.html') : undefined;
  const file = hit ?? fallback ?? missing;
  if (!file) return plain(404, 'Not Found');
  const status = missing ? 404 : 200;
  const size = Number(file.size_bytes);
  const gzippable = COMPRESSIBLE.test(file.content_type) && size >= GZIP_MIN && size <= GZIP_MAX;
  const zipped = gzippable && acceptsGzip(req.headers.get('accept-encoding'));
  // Two sets of bytes, two tags: a cache must not answer for one with the other.
  const etag = zipped ? `"${file.sha256}-gzip"` : `"${file.sha256}"`;
  const headers = new Headers({
    etag,
    // An app route answers whatever path it is asked: never let a fallback be kept as that path's file.
    'cache-control': hit ? cacheControlOf(file.path, file.content_type) : HTML_CACHE,
    'x-content-type-options': 'nosniff',
  });
  if (gzippable) headers.set('vary', 'Accept-Encoding');
  if (status === 200 && etagMatches(req.headers.get('if-none-match'), etag)) return new Response(null, { status: 304, headers });
  headers.set('content-type', file.content_type);
  if (zipped) headers.set('content-encoding', 'gzip');

  const head = method === 'HEAD';
  const key = siteBlobKey(site.orgId, file.sha256);
  const missingObject = () => {
    console.warn(`[apps] static file ${key} of ${site.deploymentId} is missing from storage`);
    return plain(502, 'Bad Gateway');
  };
  if (!zipped && (head || size > CACHE_FILE_MAX_BYTES)) {
    headers.set('content-length', String(size));
    if (head) return new Response(null, { status, headers });
    // A large file goes out as it arrives; only what may be compressed or cached is read whole.
    const s = await storage().get(key);
    return s ? new Response(s, { status, headers }) : missingObject();
  }
  const read = async (): Promise<Buffer | null> => {
    const have = cached(key);
    if (have) return have;
    const s = await storage().get(key);
    if (!s) return null;
    const b = await readAll(s);
    remember(key, b);
    return b;
  };
  let body = zipped ? cached(`${key}-gzip`) : undefined;
  if (!body) {
    const bytes = await read();
    if (!bytes) return missingObject();
    body = zipped ? await gzip(bytes) : bytes;
    if (zipped) remember(`${key}-gzip`, body);
  }
  // HEAD says what GET would: the compressed length is only known by compressing.
  headers.set('content-length', String(body.length));
  return new Response(head ? null : body, { status, headers });
}

const plain = (status: number, text: string) =>
  new Response(`${text}\n`, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' } });
