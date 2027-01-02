// A static site's upload, and turning it into the files the site serves.
//
//   upload   POST /v1/apps/static/presign hands out a PUT URL for
//            static-bundles/<org>/<ulid>.tar.gz; the client puts the folder there.
//            Or a host does, with a site it built (apps/siteFolder.ts).
//   unpack   the deploy worker reads it once (unpackSite) into a new site
//            (apps/siteStore.ts): every regular file checked, hashed, stored.
//   expire   an upload is deleted a day after it was handed out, deployed or not
//            (sweepUploads); its site, not the upload, is what releases need. One
//            that cannot be served stays till then too, and why is kept beside
//            it, so that nobody reads it again to find out.
//
// A key is for one upload. What was read of it is what counts: the site made from
// it, or the reason it was refused. Something else put there later is not looked
// at, and a corrected folder gets a key of its own.
//
// The upload is untrusted input. It is read as a stream with hard bounds on what
// it can make us hold or write: MAX_STATIC_BUNDLE_BYTES compressed,
// MAX_STATIC_TOTAL_BYTES of files, MAX_STATIC_FILE_BYTES per file and
// MAX_STATIC_FILES files. Only regular files and directories are accepted: a
// link, a device or a FIFO refuses the whole bundle, as does a path that is
// absolute, climbs out with "..", or names an env file. It is read to its last
// byte: an archive with no end marker, with anything after it, or whose gzip
// checksum is wrong was damaged or cut short, and is refused.
//
// The PUT itself is bound to the size the client gave when it asked for the URL;
// the store refuses another. A client that cannot tell (it streams) gives none,
// and then the bound is only here, on the read.
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { sql } from 'drizzle-orm';
import { decodeTime, ulid } from 'ulid';
import { z } from 'zod';
import { db } from '../db/client';
import { ABANDONED_MS, removeSite, sitePrefix, siteStorage, unlessAborted } from './siteStore';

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
/** In bytes, as it is stored: an index entry has a limit of its own. */
const MAX_PATH_BYTES = 1024;

/** The upload cannot be served, now or later: the release fails with this message. */
export class SiteUploadError extends Error {}
/** The same, told by whoever read it first. */
class KnownRefusal extends SiteUploadError {}
/** There is no upload under this key (any more). */
export class SiteUploadMissing extends Error {
  constructor() { super('the uploaded bundle is not there any more; upload the folder again'); }
}
/** The release this was for is another worker's, or over. */
export class ReleaseLost extends Error {}
/** Unpacking took too long, whatever the reason. */
export class UnpackTooLong extends Error {
  constructor() { super(`unpacking the folder did not finish in ${Math.round(UNPACK.maxMs / 60_000)} minutes`); }
}
/** A name from an upload, as a message may hold it: the sender chose it, and its length. */
const quoted = (name: string): string => JSON.stringify(name.length > 80 ? `${name.slice(0, 80)}…` : name);

// ── uploads ───────────────────────────────────────────────────────────────

const UPLOADS = 'static-bundles/';
export const orgUploadsPrefix = (orgId: string): string => `${UPLOADS}${orgId}/`;
const UPLOAD_RE = /^static-bundles\/([A-Za-z0-9_-]{1,128})\/([0-9A-HJKMNP-TV-Z]{26})\.tar\.gz$/;
/** Where the reason stays when the upload was refused; and the upload such a key, or the upload's own, is of. */
const refusedKey = (key: string): string => key.replace(/\.tar\.gz$/, '.refused');
const uploadOf = (key: string): string => key.replace(/\.refused$/, '.tar.gz');

/** Where `orgId` uploads a site. The org is in the key, so a key names who may deploy it. */
export const uploadKey = (orgId: string, id: string = ulid()): string => `${orgUploadsPrefix(orgId)}${id}.tar.gz`;
/** Where the build of a release puts the site it made of a repository (apps/siteFolder.ts): its own key, whichever try it is. */
export const builtKey = (d: { orgId: string; id: string }): string => uploadKey(d.orgId, d.id.slice('dpl_'.length));
export const uploadKeyField = () =>
  z.string().min(1).max(256).regex(UPLOAD_RE, 'must be a key from POST /v1/apps/static/presign');

/** True when `key` is not one of the caller's own upload keys. Admins may name any. */
export function isForeignUpload(auth: { orgId?: string | null; role?: string | null }, key: string): boolean {
  if (auth.role === 'admin') return false;
  return UPLOAD_RE.exec(key)?.[1] !== String(auth.orgId ?? '');
}

/**
 * Whether an upload is too old to start a deploy from. An hour before it may be
 * deleted: a deploy accepted before that is in the queue, where sweepUploads
 * sees it, by the time the upload is old enough. The key says when it was made.
 */
export const uploadExpired = (key: string, now = Date.now()): boolean => bornBefore(key, now - ABANDONED_MS + 3600_000);
const bornBefore = (key: string, at: number): boolean => { const m = UPLOAD_RE.exec(uploadOf(key)); return !!m && decodeTime(m[2]!) < at; };

/**
 * Delete uploads handed out more than a day ago, each with why it was refused, but for those a queued or running deploy
 * has yet to read. One that cannot be deleted now is left to the next time, and keeps no other.
 */
export async function sweepUploads(now = Date.now()): Promise<number> {
  const st = siteStorage();
  let deleted = 0;
  for (let after: string | undefined; ;) {
    const page = await st.list(UPLOADS, { after });
    const old = page.keys.filter((k) => bornBefore(k, now - ABANDONED_MS));
    if (old.length) {
      const wanted = new Set((await db.execute(sql`SELECT id, org_id AS "orgId", source->>'bundle_s3_key' AS key FROM app_deployments
        WHERE status IN ('queued', 'building', 'booting', 'checking') AND (source->>'kind' = 'static' OR source ? 'static_dir')`) as any[]).map((r) => r.key ?? builtKey(r)));
      for (const k of old) {
        if (wanted.has(uploadOf(k))) continue;
        try {
          // A refusal goes last: while its upload is there, it is what keeps that from being deployed.
          if (k !== uploadOf(k)) await st.delete(uploadOf(k));
          await st.delete(k);
          deleted++;
        } catch (e: any) { console.warn(`[apps] upload ${k} is not deleted: ${e?.message ?? e}`); }
      }
    }
    if (!(after = page.next)) return deleted;
  }
}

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
  if (/[\x00-\x1f\x7f]/.test(raw)) throw new SiteUploadError(`${quoted(raw)}: control characters are not allowed in a file name`);
  if (raw.includes('\\')) throw new SiteUploadError(`${quoted(raw)}: backslashes are not allowed in a file name`);
  if (raw.startsWith('/')) throw new SiteUploadError(`${quoted(raw)}: absolute paths are not allowed`);
  const segs = raw.split('/').filter((s, i) => !(s === '.' || (s === '' && i === 0)));
  if (!segs.length) throw new SiteUploadError(`${quoted(raw)}: not a file name`);
  for (const s of segs) {
    if (s === '..') throw new SiteUploadError(`${quoted(raw)}: ".." is not allowed in a file name`);
    if (s === '') throw new SiteUploadError(`${quoted(raw)}: empty path segment`);
  }
  if (isEnvFile(segs.at(-1)!)) throw new SiteUploadError(`${quoted(segs.join('/'))}: env files are never served; leave it out of the folder`);
  const path = segs.join('/');
  if (Buffer.byteLength(path) > MAX_PATH_BYTES) throw new SiteUploadError(`${quoted(path)}: file names are limited to ${MAX_PATH_BYTES} bytes`);
  return path;
}

const MIME = new Map(Object.entries({
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', cjs: 'text/javascript; charset=utf-8',
  json: 'application/json', map: 'application/json', webmanifest: 'application/manifest+json',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', avif: 'image/avif',
  gif: 'image/gif', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  txt: 'text/plain; charset=utf-8', xml: 'application/xml', wasm: 'application/wasm', pdf: 'application/pdf',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg',
}));
export function contentTypeOf(path: string): string {
  const name = path.split('/').at(-1)!;
  const dot = name.lastIndexOf('.');
  return (dot > 0 && MIME.get(name.slice(dot + 1).toLowerCase())) || 'application/octet-stream';
}

// ── reading a bundle ──────────────────────────────────────────────────────

/** Reads over a byte stream, with a cap on the total. */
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
      throw new SiteUploadError('the bundle is truncated');
    }
    const all = this.bufs.length === 1 ? this.bufs[0]! : Buffer.concat(this.bufs, this.have);
    const out = all.subarray(0, n);
    const rest = all.subarray(n);
    this.bufs = rest.length ? [rest] : [];
    this.have = rest.length;
    return out;
  }
  /** `n` bytes copied into a buffer of their own and hashed as they come, so that neither ever holds the event loop for long. */
  async file(n: number): Promise<{ bytes: Buffer; sha256: string }> {
    const bytes = Buffer.allocUnsafeSlow(n), hash = createHash('sha256');
    for (let at = 0; at < n;) {
      const b = this.bufs.shift() ?? await this.pull();
      if (!b) throw new SiteUploadError('the bundle is truncated');
      const part = b.subarray(0, n - at);
      hash.update(part);
      at += part.copy(bytes, at);
      if (part.length < b.length) this.bufs.unshift(b.subarray(part.length));
    }
    this.have = this.bufs.reduce((t, b) => t + b.length, 0);
    return { bytes, sha256: hash.digest('hex') };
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
    if (this.total > this.cap) throw new SiteUploadError(`the bundle unpacks to more than ${mib(MAX_STATIC_TOTAL_BYTES)} MiB`);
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
  catch { throw new SiteUploadError('a file name in the bundle is not UTF-8'); }
}
function octal(b: Buffer, at: number, len: number, what: string): number {
  if (b[at]! & 0x80) throw new SiteUploadError(`a ${what} in the bundle is too large`);
  const s = cstr(b, at, len).toString('latin1').trim();
  if (!/^[0-7]*$/.test(s)) throw new SiteUploadError('the bundle is not a tar archive');
  return s ? parseInt(s, 8) : 0;
}
function checksumOk(h: Buffer): boolean {
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!;
  return sum === octal(h, 148, 8, 'checksum');
}
/** pax records: "<len> <key>=<value>\n", end to end, <len> counting the whole record. Anything else is refused. */
function paxRecords(body: Buffer): Map<string, Buffer> {
  const bad = () => new SiteUploadError('the bundle has a malformed pax header');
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
    if (key.startsWith('GNU.sparse.')) throw new SiteUploadError('sparse files are not allowed in a static site');
    out.set(key, rec.subarray(eq + 1));
    at = end;
  }
  return out;
}

/** `size` is known before a byte of the file is held: `read` holds them. */
export type SiteFile = { path: string; size: number; read: () => Promise<{ bytes: Buffer; sha256: string }> };

/**
 * Every regular file of a .tar.gz, in order, after the checks above. `onFile`
 * must read each, and is awaited before the next: a slow consumer slows the
 * read instead of piling files up in memory.
 */
export async function readSiteBundle(gz: ReadableStream<Uint8Array>, onFile: (f: SiteFile) => Promise<void>, signal?: AbortSignal): Promise<{ files: number; bytes: number }> {
  let compressed = 0;
  const src = Readable.fromWeb(gz as any);
  const gunzip = createGunzip();
  src.on('data', (b: Buffer) => {
    compressed += b.length;
    if (compressed > MAX_STATIC_BUNDLE_BYTES) src.destroy(new SiteUploadError(`the bundle is larger than ${mib(MAX_STATIC_BUNDLE_BYTES)} MiB`));
  });
  src.on('error', (e) => gunzip.destroy(e));
  const stop = () => src.destroy(signal!.reason);
  signal?.addEventListener('abort', stop, { once: true });
  src.pipe(gunzip);
  const r = new ByteReader(gunzip[Symbol.asyncIterator](), MAX_TAR_BYTES);
  const seen = new Set<string>();
  let files = 0, bytes = 0, dirs = 0;
  /** What a pax or long-name header said of the entry after it; null when none is waiting for one. */
  let next: { path?: string; size?: number } | null = null;
  try {
    for (;;) {
      const h = await r.read(512);
      if (!h) throw new SiteUploadError('the bundle is truncated: it has no end marker');
      if (allZero(h)) {
        const second = await r.read(512);
        if (!second || !allZero(second)) throw new SiteUploadError('the bundle is truncated: its end marker is incomplete');
        if (next) throw new SiteUploadError('the bundle ends in a header with no file after it');
        if (!await r.restIsZero()) throw new SiteUploadError('the bundle has data after its end');
        break;
      }
      if (!checksumOk(h)) throw new SiteUploadError('the bundle is not a tar archive (bad header checksum)');
      const type = String.fromCharCode(h[156]!);
      let size = octal(h, 124, 12, 'file');
      const body = async (max: number, what: string): Promise<Buffer> => {
        if (size > max) throw new SiteUploadError(what);
        const b = size ? await r.read(size) : Buffer.alloc(0);
        if (!b) throw new SiteUploadError('the bundle is truncated');
        const pad = (512 - (size % 512)) % 512;
        if (pad && !(await r.read(pad))) throw new SiteUploadError('the bundle is truncated');
        return b;
      };
      if (type === 'x') {
        const pax = paxRecords(await body(MAX_META_BYTES, 'the bundle has an oversized pax header'));
        next ??= {};
        // An empty value means "as the entry's own header says".
        const path = pax.get('path'), sizeText = pax.get('size')?.toString('latin1');
        if (path?.length) next.path = nameOf(path);
        if (sizeText) {
          if (!/^\d{1,12}$/.test(sizeText)) throw new SiteUploadError('the bundle has a malformed pax header');
          next.size = Number(sizeText);
        }
        continue;
      }
      if (type === 'g') {
        // For every entry after it. Archivers put a comment here; a path or a size for all of them names no real folder.
        const pax = paxRecords(await body(MAX_META_BYTES, 'the bundle has an oversized pax header'));
        if (pax.has('path') || pax.has('size')) throw new SiteUploadError('the bundle has a malformed pax header');
        continue;
      }
      if (type === 'L') {
        const name = cstr(await body(MAX_META_BYTES, 'the bundle has an oversized long name'), 0, MAX_META_BYTES);
        if (!name.length) throw new SiteUploadError('the bundle has a malformed long name');
        (next ??= {}).path = nameOf(name);
        continue;
      }
      const magic = h.subarray(257, 262).toString('ascii') === 'ustar';
      // GNU's own format ("ustar  ") keeps times where POSIX has the prefix.
      const prefix = magic && h[262] === 0 ? nameOf(cstr(h, 345, 155)) : '';
      const raw: string = next?.path ?? (prefix ? `${prefix}/${nameOf(cstr(h, 0, 100))}` : nameOf(cstr(h, 0, 100)));
      if (next?.size !== undefined) size = next.size;
      next = null;
      if (type === '1' || type === '2' || type === 'K') throw new SiteUploadError(`${quoted(raw)}: links are not allowed in a static site; copy the file in instead`);
      if (type === '3' || type === '4' || type === '6') throw new SiteUploadError(`${quoted(raw)}: only regular files and folders are allowed`);
      if (type === '5') {
        // A folder is implied by its files; its name is still checked.
        const name = raw.replace(/\/+$/, '');
        if (name && name !== '.') sanitizeSitePath(name);
        if (++dirs > MAX_STATIC_DIRS) throw new SiteUploadError(`the bundle has more than ${MAX_STATIC_DIRS} folders`);
        await body(0, 'the bundle has a folder with contents');
        continue;
      }
      if (type !== '0' && type !== '\0' && type !== '7') throw new SiteUploadError(`${quoted(raw)}: unsupported tar entry type ${quoted(type)}`);
      const path = sanitizeSitePath(raw);
      if (seen.has(path)) throw new SiteUploadError(`${quoted(path)} is in the bundle twice`);
      seen.add(path);
      if (++files > MAX_STATIC_FILES) throw new SiteUploadError(`the bundle has more than ${MAX_STATIC_FILES} files`);
      if (size > MAX_STATIC_FILE_BYTES) throw new SiteUploadError(`${quoted(path)} is larger than ${mib(MAX_STATIC_FILE_BYTES)} MiB`);
      bytes += size;
      if (bytes > MAX_STATIC_TOTAL_BYTES) throw new SiteUploadError(`the files add up to more than ${mib(MAX_STATIC_TOTAL_BYTES)} MiB`);
      await onFile({ path, size, read: () => r.file(size) });
      const pad = (512 - (size % 512)) % 512;
      if (pad && !(await r.read(pad))) throw new SiteUploadError('the bundle is truncated');
    }
  } catch (e: any) {
    if (e instanceof SiteUploadError) throw e;
    // zlib's own words for a stream that is not gzip, or ends early.
    if (e?.code?.startsWith?.('Z_') || /incorrect header check|unexpected end of file/i.test(String(e?.message))) throw new SiteUploadError('the bundle is not a .tar.gz, or was damaged or cut short');
    throw e;
  } finally {
    signal?.removeEventListener('abort', stop);
    src.destroy();
    gunzip.destroy();
  }
  if (!files) throw new SiteUploadError('the bundle has no files');
  return { files, bytes };
}

// ── unpacking ─────────────────────────────────────────────────────────────

/**
 * How much of uploaded files this process holds at once, over every deploy it is
 * unpacking: it also serves traffic. A file takes its size before it is read
 * and gives it back once it is stored; the next waits its turn. One file of the
 * largest size always fits.
 */
export const UNPACK_BUDGET_BYTES = 64 * 1024 * 1024;
let budget = UNPACK_BUDGET_BYTES;
type Waiting = { bytes: number; go: () => void };
let waiting: Waiting[] = [];
function giveBack(bytes: number): void {
  budget += bytes;
  while (waiting[0] && waiting[0].bytes <= budget) { const w = waiting.shift()!; budget -= w.bytes; w.go(); }
}
async function takeBudget(bytes: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (!waiting.length && bytes <= budget) { budget -= bytes; return; }
  await new Promise<void>((go, no) => {
    const quit = () => { waiting = waiting.filter((w) => w !== mine); giveBack(0); no(signal.reason); };
    const mine: Waiting = { bytes, go: () => { signal.removeEventListener('abort', quit); go(); } };
    signal.addEventListener('abort', quit, { once: true });
    waiting.push(mine);
  });
}
/** Test seam: what is free of the budget now. */
export const __freeUnpackBudget = (): number => budget;

/** Files one deploy stores at once. */
const UPLOADS_AT_ONCE = 8;
const ROWS_PER_INSERT = 1000;
export const UNPACK = {
  /** Then it is given up. Reading and storing the largest upload takes a minute or two. */
  maxMs: 15 * 60_000,
  /** And then this long to clear away what it stored. What is left after that is the sweep's. */
  cleanMs: 60_000,
  /** How often a deploy that is unpacking looks whether it still should. */
  lookMs: 1000,
};

type SiteFileRow = { path: string; sha256: string; size_bytes: number; content_type: string };

/**
 * Read an upload into a new site and return its id. `held` says whether the
 * caller still has the release; once it has not, as after any failure, what is being
 * read or stored is broken off and what was stored is removed. Whatever this
 * cannot remove (the process died, storage is away) the store's sweep does: the
 * site's row is written before its first object, and until a release names it,
 * nobody needs it.
 */
export async function unpackSite(o: { orgId: string; appId: string; key: string }, held: () => Promise<boolean>): Promise<string> {
  if (isForeignUpload({ orgId: o.orgId }, o.key)) throw new SiteUploadError('the bundle does not belong to this organization');
  const st = siteStorage();
  const id = `site_${ulid()}`, prefix = sitePrefix(o.orgId, id);
  const ctl = new AbortController(), { signal } = ctl;
  const late = setTimeout(() => ctl.abort(new UnpackTooLong()), UNPACK.maxMs);
  // Not told, it goes on: it is asked again, and once more before anything is made of the site.
  const look = setInterval(() => { held().then((yes) => { if (!yes) ctl.abort(new ReleaseLost()); }, () => {}); }, UNPACK.lookMs);
  const rows: SiteFileRow[] = [];
  const stored = new Set<string>();
  const storing = new Set<Promise<void>>();
  /** The site's row is there, and perhaps objects of it. */
  let begun = false;
  try {
    // Refused before, it is not read again, whatever is there now.
    const why = await st.read(refusedKey(o.key), { start: 0, end: 4096 }, signal);
    if (why) throw new KnownRefusal(new TextDecoder().decode(why));
    const gz = await st.get(o.key, signal);
    if (!gz) throw new SiteUploadMissing();
    begun = true;
    await unlessAborted(db.execute(sql`INSERT INTO app_sites (id, app_id, org_id) VALUES (${id}, ${o.appId}, ${o.orgId})`), signal)
      .catch((e) => { void gz.cancel().catch(() => {}); throw e; });
    await readSiteBundle(gz, async (f) => {
      while (storing.size >= UPLOADS_AT_ONCE) await Promise.race(storing);
      await takeBudget(f.size, signal);
      let mine = true; // this function gives the bytes back, until a store does
      try {
        const { bytes, sha256 } = await f.read();
        const contentType = contentTypeOf(f.path);
        rows.push({ path: f.path, sha256, size_bytes: f.size, content_type: contentType });
        if (stored.has(sha256)) return;
        signal.throwIfAborted();
        stored.add(sha256);
        mine = false;
        const p: Promise<void> = st.put(prefix + sha256, bytes, contentType, signal).catch((e) => ctl.abort(e))
          .finally(() => { giveBack(f.size); storing.delete(p); });
        storing.add(p);
      } finally { if (mine) giveBack(f.size); }
    }, signal);
    await Promise.all(storing);
    signal.throwIfAborted();
    if (!await unlessAborted(held(), signal)) throw new ReleaseLost();
    for (let i = 0; i < rows.length; i += ROWS_PER_INSERT) {
      signal.throwIfAborted();
      await unlessAborted(db.execute(sql`INSERT INTO app_site_files (site_id, path, sha256, size_bytes, content_type)
        SELECT ${id}, f.path, f.sha256, f.size_bytes, f.content_type
          FROM jsonb_to_recordset(${JSON.stringify(rows.slice(i, i + ROWS_PER_INSERT))}::jsonb) AS f(path text, sha256 text, size_bytes int, content_type text)`), signal);
    }
    signal.throwIfAborted();
    return id;
  } catch (e) {
    ctl.abort(e);
    // No store may still be running when its site is removed. None rejects.
    await Promise.all(storing);
    const inTime = AbortSignal.timeout(UNPACK.cleanMs);
    if (e instanceof SiteUploadError && !(e instanceof KnownRefusal)) {
      await st.put(refusedKey(o.key), new TextEncoder().encode(e.message), 'text/plain; charset=utf-8', inTime)
        .catch((x) => console.warn(`[apps] why upload ${o.key} was refused is not kept: ${x?.message ?? x}`));
    }
    if (begun) await removeSite({ id, orgId: o.orgId }, inTime).catch((x) => console.warn(`[apps] site ${id} of a deploy that failed is left to the sweep: ${x?.message ?? x}`));
    throw e;
  } finally {
    clearTimeout(late);
    clearInterval(look);
  }
}
