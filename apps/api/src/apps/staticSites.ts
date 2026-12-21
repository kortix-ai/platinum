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
//   serve      serveStaticSite answers a visitor from those rows, streaming the
//              object from storage. A rollback copies an earlier release's rows
//              (no bytes move), so it is live as soon as its row is written.
//
// The bundle is untrusted input. It is read as a stream with hard bounds on
// what it can make us hold or write: MAX_STATIC_BUNDLE_BYTES compressed,
// MAX_STATIC_TOTAL_BYTES of files, MAX_STATIC_FILE_BYTES per file and
// MAX_STATIC_FILES files. Only regular files and directories are accepted: a
// link, a device or a FIFO refuses the whole bundle, as does a path that is
// absolute, climbs out with "..", or names an env file.
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { createGunzip, gzipSync } from 'node:zlib';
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
};

function s3Storage(): StaticStorage {
  const cfg = s3Cfg();
  if (!cfg) throw new StaticBundleError('static sites need object storage, and none is configured');
  const s3 = makeClient(cfg);
  return {
    async get(key) { return (await s3.exists(key)) ? s3.file(key).stream() : null; },
    has: (key) => s3.exists(key),
    async put(key, bytes, contentType) { await s3.write(key, bytes, { type: contentType }); },
  };
}

let testStorage: StaticStorage | null = null;
/** Test seam: stand in for object storage. */
export function __setStaticStorageForTests(s: StaticStorage | null): void { testStorage = s; blobCache.clear(); cachedBytes = 0; }
const storage = (): StaticStorage => testStorage ?? s3Storage();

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
      const r = await this.it.next();
      if (r.done) { this.ended = true; break; }
      const b = Buffer.from(r.value.buffer, r.value.byteOffset, r.value.byteLength);
      this.total += b.length;
      if (this.total > this.cap) throw new StaticBundleError(`the bundle unpacks to more than ${mib(MAX_STATIC_TOTAL_BYTES)} MiB`);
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
}

const mib = (n: number) => Math.round(n / (1024 * 1024));
const cstr = (b: Buffer, at: number, len: number) => { const s = b.subarray(at, at + len); const z = s.indexOf(0); return (z < 0 ? s : s.subarray(0, z)).toString('utf8'); };
function octal(b: Buffer, at: number, len: number, what: string): number {
  if (b[at]! & 0x80) throw new StaticBundleError(`a ${what} in the bundle is too large`);
  const s = cstr(b, at, len).trim();
  if (!/^[0-7]*$/.test(s)) throw new StaticBundleError('the bundle is not a tar archive');
  return s ? parseInt(s, 8) : 0;
}
function checksumOk(h: Buffer): boolean {
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!;
  return sum === octal(h, 148, 8, 'checksum');
}
/** pax records: "<len> <key>=<value>\n". */
function paxRecords(body: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let at = 0;
  while (at < body.length) {
    const sp = body.indexOf(0x20, at);
    if (sp < 0) break;
    const len = Number(body.subarray(at, sp).toString('ascii'));
    if (!Number.isInteger(len) || len <= sp - at || at + len > body.length) throw new StaticBundleError('the bundle has a malformed pax header');
    const rec = body.subarray(sp + 1, at + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    at += len;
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
  let next: { path?: string; size?: number } = {};
  try {
    for (;;) {
      const h = await r.read(512);
      if (!h || h.every((x) => x === 0)) break;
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
        if (pax.path !== undefined) next.path = pax.path;
        if (pax.size !== undefined) {
          if (!/^\d{1,12}$/.test(pax.size)) throw new StaticBundleError('the bundle has a malformed pax header');
          next.size = Number(pax.size);
        }
        continue;
      }
      if (type === 'g') { await body(MAX_META_BYTES, 'the bundle has an oversized pax header'); continue; }
      if (type === 'L') { next.path = cstr(await body(MAX_META_BYTES, 'the bundle has an oversized long name'), 0, MAX_META_BYTES); continue; }
      const magic = h.subarray(257, 262).toString('ascii') === 'ustar';
      const prefix = magic ? cstr(h, 345, 155) : '';
      const raw = next.path ?? (prefix ? `${prefix}/${cstr(h, 0, 100)}` : cstr(h, 0, 100));
      if (next.size !== undefined) size = next.size;
      next = {};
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
    if (e?.code?.startsWith?.('Z_') || /incorrect header check|unexpected end of file/i.test(String(e?.message))) throw new StaticBundleError('the bundle is not a .tar.gz');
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

/**
 * Read the release's bundle and store its files: each content once (a HEAD
 * first, so a file another release already stored is not sent again). Returns
 * the rows for app_site_files, and how many objects were written.
 */
export async function unpackSite(orgId: string, bundleKey: string): Promise<{ rows: SiteFileRow[]; uploaded: number }> {
  if (isForeignStaticBundleKey({ orgId }, bundleKey)) throw new StaticBundleError('the bundle does not belong to this organization');
  const st = storage();
  const gz = await st.get(bundleKey);
  if (!gz) throw new StaticBundleError('the uploaded bundle is not there; upload it again');
  const rows: SiteFileRow[] = [];
  const stored = new Map<string, Promise<boolean>>();
  const inFlight = new Set<Promise<unknown>>();
  let waitingBytes = 0, uploaded = 0;
  const store = async (sha: string, bytes: Buffer, type: string): Promise<boolean> => {
    const key = siteBlobKey(orgId, sha);
    if (await st.has(key)) return false;
    await st.put(key, bytes, type);
    return true;
  };
  await readSiteBundle(gz, async (f) => {
    const sha = createHash('sha256').update(f.bytes).digest('hex');
    const contentType = contentTypeOf(f.path);
    rows.push({ path: f.path, sha256: sha, sizeBytes: f.bytes.length, contentType });
    if (stored.has(sha)) return;
    while (inFlight.size >= UPLOAD_WIDTH || (inFlight.size && waitingBytes + f.bytes.length > UPLOAD_BYTES_IN_FLIGHT)) await Promise.race(inFlight);
    waitingBytes += f.bytes.length;
    const p = store(sha, f.bytes, contentType).then((wrote) => { if (wrote) uploaded++; return wrote; })
      .finally(() => { waitingBytes -= f.bytes.length; inFlight.delete(p); });
    stored.set(sha, p);
    inFlight.add(p);
    // A failed upload is reported by the await below; keep it from being an unhandled rejection meanwhile.
    p.catch(() => {});
  });
  await Promise.all(stored.values());
  return { rows, uploaded };
}

// ── a release's rows ──────────────────────────────────────────────────────

const ROWS_PER_INSERT = 500;

/** The release's files are `rows`, whatever an earlier try of it wrote. */
export async function writeSiteFiles(deploymentId: string, rows: SiteFileRow[]): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`DELETE FROM app_site_files WHERE deployment_id = ${deploymentId}`);
    for (let i = 0; i < rows.length; i += ROWS_PER_INSERT) {
      const part = rows.slice(i, i + ROWS_PER_INSERT);
      await tx.execute(sql`INSERT INTO app_site_files (deployment_id, path, sha256, size_bytes, content_type)
        SELECT ${deploymentId}, f.path, f.sha256, f.size_bytes, f.content_type
          FROM jsonb_to_recordset(${JSON.stringify(part.map((r) => ({ path: r.path, sha256: r.sha256, size_bytes: r.sizeBytes, content_type: r.contentType })))}::jsonb)
            AS f(path text, sha256 text, size_bytes int, content_type text)
        ON CONFLICT DO NOTHING`);
    }
  });
}

/** Give the release another's files, by row: no bytes move. Returns how many it got (0: the other has none left). */
export async function copySiteFiles(deploymentId: string, from: string): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`DELETE FROM app_site_files WHERE deployment_id = ${deploymentId}`);
    const rows = await tx.execute(sql`INSERT INTO app_site_files (deployment_id, path, sha256, size_bytes, content_type)
      SELECT ${deploymentId}, path, sha256, size_bytes, content_type FROM app_site_files WHERE deployment_id = ${from}
      RETURNING 1`) as any[];
    return rows.length;
  });
}

export async function dropSiteFiles(deploymentId: string): Promise<void> {
  await db.execute(sql`DELETE FROM app_site_files WHERE deployment_id = ${deploymentId}`);
}

// ── serving ───────────────────────────────────────────────────────────────

export type StaticSiteRoute = { deploymentId: string; orgId: string; spa: boolean };

/** Small files kept in this process, by content (so never stale): what most page loads ask for. */
const CACHE_MAX_BYTES = 64 * 1024 * 1024;
const CACHE_FILE_MAX_BYTES = 1024 * 1024;
const blobCache = new Map<string, Buffer>();
let cachedBytes = 0;
function remember(key: string, b: Buffer): void {
  if (b.length > CACHE_FILE_MAX_BYTES || blobCache.has(key)) return;
  blobCache.set(key, b);
  cachedBytes += b.length;
  for (const [k, v] of blobCache) {
    if (cachedBytes <= CACHE_MAX_BYTES) break;
    blobCache.delete(k);
    cachedBytes -= v.length;
  }
}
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
/** Fingerprinted build output: a new build gets a new name, so the old name may be kept forever. */
const HASHED = /(^|\/)assets\/|[.-][a-f0-9]{8,}\./;
export function cacheControlOf(path: string, contentType: string): string {
  if (contentType.startsWith('text/html')) return HTML_CACHE;
  return HASHED.test(path) ? 'public, max-age=31536000, immutable' : 'public, max-age=3600';
}
const COMPRESSIBLE = /^(text\/|application\/(json|javascript|xml|manifest\+json|wasm)|image\/svg\+xml)/;
const GZIP_MIN = 1024;
const GZIP_MAX = 4 * 1024 * 1024;

function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  return header.split(',').some((t) => { const v = t.trim(); return v === '*' || v === etag || v === `W/${etag}`; });
}

type FileRow = { path: string; sha256: string; size_bytes: number; content_type: string };

/**
 * Answer a visitor of a static release. The file is the first of: the path
 * itself; for a folder path, its index.html; the path's index.html; with spa,
 * the site's index.html for a path whose last segment has no dot; else 404
 * (with the site's 404.html when it has one).
 */
export async function serveStaticSite(req: Request, site: StaticSiteRoute): Promise<Response> {
  const method = req.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    void req.body?.cancel().catch(() => {});
    return new Response('Method Not Allowed\n', { status: 405, headers: { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' } });
  }
  const path = requestSitePath(new URL(req.url).pathname);
  if (path === null) return plain(400, 'Bad Request');
  const folder = path === '' || path.endsWith('/');
  const tries = folder ? [`${path}index.html`] : [path, `${path}/index.html`];
  const spa = site.spa && !folder && !path.split('/').at(-1)!.includes('.');
  const all = [...tries, ...(spa ? ['index.html'] : []), '404.html'];
  const rows = await db.execute(sql`SELECT path, sha256, size_bytes, content_type FROM app_site_files
    WHERE deployment_id = ${site.deploymentId} AND path IN (${sql.join(all.map((p) => sql`${p}`), sql`, `)})`) as unknown as FileRow[];
  const by = new Map(rows.map((r) => [r.path, r]));
  const hit = tries.map((p) => by.get(p)).find(Boolean);
  const fallback = !hit && spa ? by.get('index.html') : undefined;
  const missing = !hit && !fallback ? by.get('404.html') : undefined;
  const file = hit ?? fallback ?? missing;
  if (!file) return plain(404, 'Not Found');
  const status = missing ? 404 : 200;
  const etag = `"${file.sha256}"`;
  const headers = new Headers({
    'content-type': file.content_type,
    etag,
    // An app route answers whatever path it is asked: never let a fallback be kept as that path's file.
    'cache-control': hit ? cacheControlOf(file.path, file.content_type) : HTML_CACHE,
    'x-content-type-options': 'nosniff',
  });
  const size = Number(file.size_bytes);
  const gzippable = COMPRESSIBLE.test(file.content_type) && size >= GZIP_MIN && size <= GZIP_MAX;
  if (gzippable) headers.set('vary', 'Accept-Encoding');
  if (status === 200 && etagMatches(req.headers.get('if-none-match'), etag)) {
    headers.delete('content-type');
    return new Response(null, { status: 304, headers });
  }
  const key = siteBlobKey(site.orgId, file.sha256);
  const gzip = gzippable && /\bgzip\b/i.test(req.headers.get('accept-encoding') ?? '');
  if (method === 'HEAD') {
    // What a GET without compression would send.
    headers.set('content-length', String(size));
    return new Response(null, { status, headers });
  }
  let bytes = blobCache.get(key);
  if (!bytes) {
    const s = await storage().get(key);
    if (!s) {
      console.warn(`[apps] static file ${key} of ${site.deploymentId} is missing from storage`);
      return plain(502, 'Bad Gateway');
    }
    // A large file goes out as it arrives; only what may be compressed or cached is read whole.
    if (!gzip && size > CACHE_FILE_MAX_BYTES) {
      headers.set('content-length', String(size));
      return new Response(s, { status, headers });
    }
    bytes = await readAll(s);
    remember(key, bytes);
  }
  const body = gzip ? gzipSync(bytes) : bytes;
  if (gzip) headers.set('content-encoding', 'gzip');
  headers.set('content-length', String(body.length));
  return new Response(body, { status, headers });
}

const plain = (status: number, text: string) =>
  new Response(`${text}\n`, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' } });
