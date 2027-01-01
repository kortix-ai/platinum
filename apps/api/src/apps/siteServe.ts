// Answering a visitor of a static site, in the control plane: there is no VM and
// no host edge behind it (apps/siteStore.ts keeps the files).
//
// The file is the first of: the path itself; for a folder path ("" or ending in
// "/"), its index.html; with spa, the site's index.html for a path whose last
// segment has no dot; else 404, with the site's 404.html when it has one. A
// folder asked for without its slash is sent to the address with one, or its
// page's relative links would resolve one folder up.
//
// A file can go out as it is stored or gzipped. Those are two representations
// (RFC 9110 8.8.3): each has its own ETag, a client that refuses both gets 406,
// and a byte range is only ever of the stored one.
//
// This process serves every tenant. What a request may cost it is bounded: the
// database is asked for a file once, not per request (filesOf); a file is read
// whole only when it is small, once however many ask, and within one budget for
// the process (small); anything else is sent in pieces as fast as its client takes
// them, to a bounded number of clients at once (sendObject, Conn.admit).
import { promisify } from 'node:util';
import { gzip as gzipCb } from 'node:zlib';
import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { sitePrefix, siteStorage, type ByteRange } from './siteStore';

export type StaticSiteRoute = { siteId: string; orgId: string; spa: boolean };

// ── what the request asks for ─────────────────────────────────────────────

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

/** Kept, and asked for again each time it is used: a file that did not change costs a 304. */
const ASK_AGAIN = 'public, max-age=0, must-revalidate';
/**
 * Whether a file's name carries a hash of its content, as build tools write it:
 * a new build gets a new name, so the old one may be kept forever. Only of a
 * script or a style, and only when the last part before the extension is hex
 * (main.1a2b3c4d.js) or 8 characters of base64 (index-BcD3fGhJ.js).
 *
 * Read narrowly: a name wrongly taken for one is stale for a year, and that
 * cannot be taken back, while one missed costs a 304 a visit. So a hex part
 * needs a digit and a letter, the other kind a digit before a letter and a
 * capital, and eight characters with a word in them (iPhone5S, Retina2x,
 * facade12) are a name. People name images and documents: none of those counts.
 */
export function isFingerprinted(path: string): boolean {
  const hash = /[.-]([0-9A-Za-z]{8,64})(?:\.[a-z0-9]{1,8})?\.(?:m?js|css)$/.exec(path.split('/').at(-1)!)?.[1];
  if (!hash || (hash.length === 8 && /[A-Za-z][a-z]{3}/.test(hash))) return false;
  if (/^[0-9a-f]+$/.test(hash)) return /\d/.test(hash) && /[a-f]/.test(hash);
  return hash.length === 8 && /\d[A-Za-z]/.test(hash) && /[A-Z]/.test(hash);
}
/** Any other file is asked for again, like the page: a new page with the last release's style.css is broken. */
export const cacheControlOf = (path: string): string => (isFingerprinted(path) ? 'public, max-age=31536000, immutable' : ASK_AGAIN);

const COMPRESSIBLE = /^(text\/|application\/(json|javascript|xml|manifest\+json|wasm)|image\/svg\+xml)/;
/** Smaller gains nothing; larger is streamed, and compressing a stream would hide its length. What it makes always fits the cache. */
const GZIP_MIN = 1024;
const GZIP_MAX = 4 * 1024 * 1024;

type Representation = 'identity' | 'gzip';
/** The representations the client accepts and we can make, the one to send first (RFC 9110 12.5.3). None: 406. */
export function representations(accept: string | null, file: { type: string; size: number }): Representation[] {
  const q = new Map<string, number>();
  for (const part of (accept ?? '').split(',')) {
    const [name, ...params] = part.split(';').map((x) => x.trim().toLowerCase());
    if (!name) continue;
    const weight = params.find((x) => /^q\s*=/.test(x))?.replace(/^q\s*=\s*/, '');
    // A weight that is not one is not a yes.
    q.set(name === 'x-gzip' ? 'gzip' : name, weight === undefined ? 1 : /^(0(\.\d{0,3})?|1(\.0{0,3})?)$/.test(weight) ? Number(weight) : 0);
  }
  const gzip = file.size <= GZIP_MAX ? q.get('gzip') ?? q.get('*') ?? 0 : 0;
  // Not named, identity is acceptable unless "*" refuses it; it is only ranked when it is named.
  const plain = (q.get('identity') ?? (q.get('*') === 0 ? 0 : 1)) > 0;
  if (!plain) return gzip > 0 ? ['gzip'] : [];
  return gzip > 0 && gzip >= (q.get('identity') ?? 0) && COMPRESSIBLE.test(file.type) && file.size >= GZIP_MIN ? ['gzip', 'identity'] : ['identity'];
}

/**
 * The bytes a Range header asks for: null = send everything (none, not bytes,
 * several ranges, or malformed), 'none' = a range that starts past the end.
 */
export function byteRange(header: string | null, size: number): ByteRange | 'none' | null {
  const m = /^bytes\s*=\s*(\d{0,15})-(\d{0,15})$/i.exec(header?.trim() ?? '');
  if (!m || (!m[1] && !m[2])) return null;
  if (!m[1]) { // the last n bytes
    const n = Math.min(Number(m[2]), size);
    return n === 0 ? 'none' : { start: size - n, end: size };
  }
  const start = Number(m[1]), end = m[2] ? Math.min(Number(m[2]) + 1, size) : size;
  if (m[2] && Number(m[2]) < start) return null;
  return start >= size ? 'none' : { start, end };
}

function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  return header.split(',').some((t) => { const v = t.trim(); return v === '*' || v === etag || v === `W/${etag}`; });
}

// ── which file ────────────────────────────────────────────────────────────

type FileRow = { path: string; sha256: string; size_bytes: number; content_type: string };
/** At most `max` entries; the least recently asked for goes first. */
class Recent<V> {
  private m = new Map<string, V>();
  constructor(readonly max: number) {}
  get size() { return this.m.size; }
  get(k: string): V | undefined { const v = this.m.get(k); if (v !== undefined) { this.m.delete(k); this.m.set(k, v); } return v; }
  set(k: string, v: V): void { this.m.delete(k); this.m.set(k, v); if (this.m.size > this.max) this.m.delete(this.m.keys().next().value!); }
  clear(): void { this.m.clear(); }
}
/**
 * What a site has at a path. A site never changes, so an answer is never stale.
 * Paths it does not have are kept apart: a scan of made-up ones pushes out only
 * its own kind.
 */
const present = new Recent<FileRow>(10_000);
const absent = new Recent<true>(5_000);
const asking = new Map<string, Promise<FileRow | null>>();
/** Paths being looked up at once. Past it a request is told to come back, and not kept waiting behind them all. */
const ASKING_MAX = 1_000;
/** And of one organization's sites, so that no one else's wait for the visitors of those. */
const ASKING_MAX_ORG = 250;
const askingOf = new Map<string, number>();
/** No longer path is ever stored (apps/siteUpload.ts), nor kept here. */
const PATH_MAX_BYTES = 1024;

/** What it has at these paths; when it is known to have the first, that is all there is to know. */
async function filesOf({ siteId, orgId }: StaticSiteRoute, paths: string[]): Promise<Map<string, FileRow>> {
  const id = (p: string) => `${siteId}/${p}`;
  const first = present.get(id(paths[0]!));
  if (first) return new Map([[first.path, first]]);
  const ask = paths.filter((p) => Buffer.byteLength(p) <= PATH_MAX_BYTES && !present.get(id(p)) && !absent.get(id(p)) && !asking.has(id(p)));
  const theirs = askingOf.get(orgId) ?? 0;
  if (asking.size + ask.length > ASKING_MAX || theirs + ask.length > ASKING_MAX_ORG) throw new Error(`${theirs} static file lookups of ${orgId} are waiting for the database, ${asking.size} in all`);
  if (ask.length) {
    askingOf.set(orgId, theirs + ask.length);
    const rows = (db.execute(sql`SELECT path, sha256, size_bytes, content_type FROM app_site_files
      WHERE site_id = ${siteId} AND path IN (${sql.join(ask.map((p) => sql`${p}`), sql`, `)})`) as Promise<unknown>)
      .then((r) => new Map((r as FileRow[]).map((x) => [x.path, x])));
    for (const p of ask) {
      const one = rows.then((m) => {
        const f = m.get(p) ?? null;
        if (f) present.set(id(p), f); else absent.set(id(p), true);
        return f;
      }).finally(() => {
        asking.delete(id(p));
        const left = askingOf.get(orgId)! - 1;
        if (left) askingOf.set(orgId, left); else askingOf.delete(orgId);
      });
      one.catch(() => {}); // whoever waits for it hears of it
      asking.set(id(p), one);
    }
  }
  const got = await Promise.all(paths.map((p) => present.get(id(p)) ?? asking.get(id(p)) ?? null));
  return new Map(got.flatMap((f) => (f ? [[f.path, f] as const] : [])));
}

// ── small files, whole ────────────────────────────────────────────────────

const gzip = promisify(gzipCb) as (b: Buffer) => Promise<Buffer>;

/** Small files kept in this process, by content (so never stale): what most page loads ask for. */
const CACHE_MAX_BYTES = 64 * 1024 * 1024;
/** Tiny files would otherwise be bounded only by their bytes: a map of millions of empty ones. */
const CACHE_MAX_FILES = 4096;
/** Stored files up to this are read whole and kept; compressed ones are always kept (GZIP_MAX). */
const WHOLE_MAX_BYTES = 1024 * 1024;
const cache = new Map<string, Buffer>();
let cachedBytes = 0;
function cached(key: string): Buffer | undefined {
  const b = cache.get(key);
  if (b) { cache.delete(key); cache.set(key, b); } // the least recently asked for goes first
  return b;
}
function remember(key: string, b: Buffer): Buffer {
  if (cache.has(key)) return b;
  cache.set(key, b);
  cachedBytes += b.length;
  for (const [k, v] of cache) {
    if (cachedBytes <= CACHE_MAX_BYTES && cache.size <= CACHE_MAX_FILES) break;
    cache.delete(k);
    cachedBytes -= v.length;
  }
  return b;
}

/** What may be held at once, over every request, to read and compress files that are not cached yet. */
const LOAD_BUDGET_BYTES = 32 * 1024 * 1024;
let loading = 0;
/** Each file being read or compressed now, once however many ask for it. */
const making = new Map<string, Promise<Buffer | null>>();

const cacheKey = (sha256: string, as: Representation) => `${sha256}-${as}`;
/** A small file's bytes, in one of its representations; null when storage does not have it, 'busy' when the budget is spent. */
function small(key: string, f: { sha256: string; size: number }, as: Representation): Promise<Buffer | null> | 'busy' {
  const id = cacheKey(f.sha256, as), have = cached(id);
  if (have) return Promise.resolve(have);
  const running = making.get(id);
  if (running) return running;
  // Compressing holds the file and what comes of it.
  const cost = as === 'gzip' ? 2 * f.size : f.size;
  if (loading + cost > LOAD_BUDGET_BYTES) return 'busy';
  loading += cost;
  const made = (async () => {
    let bytes = cached(cacheKey(f.sha256, 'identity'));
    if (!bytes) {
      const all = f.size ? await siteStorage().read(key, { start: 0, end: f.size }) : new Uint8Array(0);
      if (!all) return null;
      if (all.length !== f.size) throw new Error(`${key} is ${all.length} bytes and should be ${f.size}`);
      bytes = Buffer.from(all.buffer, all.byteOffset, all.length);
    }
    return remember(id, as === 'gzip' ? await gzip(bytes) : bytes);
  })().finally(() => { loading -= cost; making.delete(id); });
  making.set(id, made);
  return made;
}
/** Test seam: the caches and the budget: their bounds, and what is held now. */
export const __siteCacheForTests = {
  maxFiles: CACHE_MAX_FILES, maxBytes: CACHE_MAX_BYTES, loadBudget: LOAD_BUDGET_BYTES, maxAsking: ASKING_MAX_ORG, remember,
  clear() { cache.clear(); cachedBytes = 0; present.clear(); absent.clear(); },
  held: () => ({ files: cache.size, bytes: cachedBytes, loading, present: present.size, absent: absent.size, asking: asking.size }),
};

// ── anything else, as it is read ──────────────────────────────────────────

/** A client that took nothing for this long is given up. Shorter than the server's own limit (responseStream.ts). */
export const STALL = { ms: 4 * 60_000 };
/**
 * What is read of a file at a time, and held of it for one client: a piece is
 * read whole, and the next when the client's connection has taken it. Larger
 * ones are faster.
 */
const PIECE_BYTES = 512 * 1024;

export type Conn = {
  /** Aborts when the client left. */
  signal?: AbortSignal;
  /** The server cuts an answer that wrote nothing for a minute: not this one, until the function it returns is called. */
  suspendIdle?: () => (failed: boolean) => void;
  /**
   * A place among the answers this process may stream at once, until the function it returns is called; throws when
   * there is none. Only a stream takes one: a site whose places are all held by slow downloads still shows its pages.
   */
  admit?: () => () => void;
};

/** The next piece of an object up to `end`, or what storage gave of it; null when there is no such object. */
async function nextPiece(key: string, at: number, end: number, signal?: AbortSignal): Promise<Uint8Array | null> {
  const n = Math.min(PIECE_BYTES, end - at);
  return (await siteStorage().read(key, { start: at, end: at + n }, signal))?.subarray(0, n) ?? null;
}

/**
 * An object's bytes to one client, no faster than it takes them: `first`, and
 * piece by piece the rest.
 *
 * It holds a place (`release`) and the server's patience, and lets go of both at
 * once, whatever ends it: the last byte, an error, a client that left, or one
 * that takes nothing and so will not ask again either.
 */
function sendObject(key: string, first: Uint8Array, { start, end }: ByteRange, conn: Conn, release: () => void): ReadableStream<Uint8Array> {
  const restoreIdle = conn.suspendIdle?.();
  let piece: Uint8Array | null = first, at = start, over = false;
  /** Breaks off what is being read when this is over. */
  const reading = new AbortController();
  let stalled: ReturnType<typeof setTimeout> | undefined;
  let out!: ReadableStreamDefaultController<Uint8Array>;
  /** The end; an error when `why` is given. */
  const finish = (why?: unknown) => {
    if (over) return;
    over = true;
    piece = null;
    reading.abort();
    clearTimeout(stalled);
    conn.signal?.removeEventListener('abort', gone);
    release();
    restoreIdle?.(why !== undefined);
    try { if (why === undefined) out.close(); else out.error(why); } catch { /* its client cancelled it */ }
  };
  const gone = () => finish(new Error('the client left'));
  /** From now the client is the one waited for. */
  const wait = () => {
    stalled = setTimeout(() => finish(new Error('the client stopped reading')), STALL.ms);
    stalled.unref?.();
  };
  return new ReadableStream<Uint8Array>({
    start(c) {
      out = c;
      if (conn.signal?.aborted) return gone();
      conn.signal?.addEventListener('abort', gone, { once: true });
      wait();
    },
    async pull(c) {
      clearTimeout(stalled);
      // Asked again after the last byte: only now has the client's connection taken it, and only now is this over.
      if (at >= end) return finish();
      try {
        piece ??= await nextPiece(key, at, end, reading.signal);
        if (over) return;
        if (!piece) throw new Error(`${key} is gone`);
        at += piece.length;
        c.enqueue(piece);
        piece = null;
        wait();
      } catch (e) { finish(e); }
    },
    cancel(why) { finish(why ?? new Error('the client left')); },
  }, { highWaterMark: 0 });
}

// ── the answer ────────────────────────────────────────────────────────────

const plain = (status: number, text: string, headers: Record<string, string> = {}) =>
  new Response(`${text}\n`, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', ...headers } });

/**
 * `isPublic`: anyone may open the app. Otherwise its gate (apps/access.ts) let this visitor in, and no cache between
 * us and them may keep the file for the next one. Throws when the database or storage did not answer, and what conn.admit throws.
 */
export async function serveStaticSite(req: Request, site: StaticSiteRoute, isPublic: boolean, conn: Conn = {}): Promise<Response> {
  const res = await answer(req, site, conn);
  const kept = res.headers.get('cache-control');
  if (!isPublic && kept) res.headers.set('cache-control', kept.replace(/^public\b/, 'private'));
  return res;
}

async function answer(req: Request, site: StaticSiteRoute, conn: Conn): Promise<Response> {
  const head = req.method === 'HEAD';
  if (!head && req.method !== 'GET') {
    void req.body?.cancel().catch(() => {});
    return plain(405, 'Method Not Allowed', { allow: 'GET, HEAD' });
  }
  const url = new URL(req.url);
  const path = requestSitePath(url.pathname);
  if (path === null) return plain(400, 'Bad Request');
  const folder = path === '' || path.endsWith('/');
  const index = folder ? `${path}index.html` : `${path}/index.html`;
  const spa = site.spa && !path.replace(/\/$/, '').split('/').at(-1)!.includes('.');
  const by = await filesOf(site, [...new Set([...(folder ? [] : [path]), index, ...(spa ? ['index.html'] : []), '404.html'])]);
  const hit = by.get(folder ? index : path);
  if (!hit && !folder && by.has(index)) {
    // requestSitePath refused an empty segment, so this starts with one slash and stays on this host.
    return new Response(null, { status: 308, headers: { location: `${url.pathname}/${url.search}`, 'cache-control': ASK_AGAIN } });
  }
  const fallback = !hit && spa ? by.get('index.html') : undefined;
  const file = hit ?? fallback ?? by.get('404.html');
  if (!file) return plain(404, 'Not Found');
  const found = !!(hit ?? fallback);

  const size = Number(file.size_bytes), key = sitePrefix(site.orgId, site.siteId) + file.sha256;
  const accepted = representations(req.headers.get('accept-encoding'), { type: file.content_type, size });
  if (!accepted.length) return plain(406, 'Not Acceptable', { vary: 'Accept-Encoding' });
  const gone = () => {
    console.warn(`[apps] static file ${key} is missing from storage`);
    return plain(502, 'Bad Gateway');
  };
  for (const as of accepted) {
    // Two sets of bytes, two tags: a cache must not answer for one with the other.
    const etag = as === 'gzip' ? `"${file.sha256}-gzip"` : `"${file.sha256}"`;
    const headers = new Headers({
      etag,
      // An app route answers whatever path it is asked: never let a fallback be kept as that path's file.
      'cache-control': hit ? cacheControlOf(file.path) : ASK_AGAIN,
      'x-content-type-options': 'nosniff',
      vary: 'Accept-Encoding',
    });
    if (found && etagMatches(req.headers.get('if-none-match'), etag)) return new Response(null, { status: 304, headers });
    headers.set('content-type', file.content_type);
    const send = (body: ReadableStream<Uint8Array> | Buffer | null, length: number | undefined, status = found ? 200 : 404) => {
      if (length !== undefined) headers.set('content-length', String(length));
      return new Response(body, { status, headers });
    };

    if (as === 'gzip') {
      headers.set('content-encoding', 'gzip');
      if (head) {
        // Its length is only known by compressing it. A HEAD does not: it says what the file is as it is, or, to a
        // client that takes only the compressed one, that the length is not known (without the header the server says 0).
        const known = cached(cacheKey(file.sha256, 'gzip'));
        if (known) return send(null, known.length);
        if (accepted.length > 1) continue;
        headers.set('transfer-encoding', 'chunked');
        return send(null, undefined);
      }
      const made = small(key, { sha256: file.sha256, size }, 'gzip');
      if (made === 'busy') continue; // the file as it is, streamed
      const bytes = await made;
      return bytes ? send(bytes, bytes.length) : gone();
    }

    if (found) headers.set('accept-ranges', 'bytes');
    if (head) return send(null, size);
    // A range is of the file as it was when the client got the rest of it: If-Range names that one, or everything is sent.
    const since = req.headers.get('if-range');
    const range = found && (since === null || since.trim() === etag) ? byteRange(req.headers.get('range'), size) : null;
    if (range === 'none') return plain(416, 'Range Not Satisfiable', { 'content-range': `bytes */${size}`, 'accept-ranges': 'bytes' });
    if (range) headers.set('content-range', `bytes ${range.start}-${range.end - 1}/${size}`);
    const want = range ?? { start: 0, end: size }, status = range ? 206 : undefined;
    const whole = size <= WHOLE_MAX_BYTES ? small(key, { sha256: file.sha256, size }, 'identity') : 'busy';
    if (whole !== 'busy') {
      const bytes = await whole;
      return bytes ? send(bytes.subarray(want.start, want.end), want.end - want.start, status) : gone();
    }
    const release = conn.admit?.() ?? (() => {});
    let first: Uint8Array | null = null;
    // Its client may leave while storage is asked for the first piece: then the place is free, and nobody asks again.
    try { first = await nextPiece(key, want.start, want.end, conn.signal); } finally { if (!first) release(); }
    return first ? send(sendObject(key, first, want, conn, release), want.end - want.start, status) : gone();
  }
  // Only compressed would do, and there is no room to compress now.
  return plain(503, 'Service Unavailable', { 'retry-after': '1' });
}
