// Full browser profiles, the pure half: what a profile archive is, how it is checked on every way
// in, and how it is sealed at rest. No database, no network, no guest (profiles.ts drives those).
//
// An archive is a tar of a Chromium user-data-dir (the parent of Default/), compressed with zstd:
// what `tar -C <user-data-dir> -cf - . | zstd` writes. Three rules hold for every archive stored,
// whether a browser wrote it (capture) or a caller did (upload):
//
//   - it is checked whole before it is kept (ArchiveInspector): regular files and directories
//     only, every path relative and inside the archive, no setuid bits, at most the configured
//     compressed and uncompressed sizes and entry count, and a `Last Version` file naming the
//     Chromium that wrote it;
//   - it never loads into an older Chromium (refuseDowngrade): Chromium forbids breaking storage
//     changes only within a release branch, so a profile a newer build wrote may not open;
//   - it is sealed before it leaves the control plane (encryptStream): AES-256-GCM in 1 MiB
//     segments under a random key per version, that key sealed with the secrets keyring
//     (secrets.ts) under an AAD naming the org, the profile and the version. Deleting the sealed
//     key is a cryptographic erase of the object, wherever a copy of it survives.
//
// What is never kept (PRUNED): caches Chromium rebuilds, crash reports and metrics, components it
// downloads again, and lock files. A capture leaves them out of the archive; a load leaves them out
// of the profile directory, so an uploaded archive that carries them still loads clean.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { constants as zlibConstants, createZstdDecompress } from 'node:zlib';
import { decryptWithAad, encryptWithAad, secretsKeyId, type EncryptedSecretV2 } from '../secrets';

/** A refusal of an archive: the status and code the API answers with. */
export class ArchiveError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

// ── limits ──────────────────────────────────────────────────────────────────

export type ArchiveLimits = {
  /** The tar.zst as stored. */
  maxArchiveBytes: number;
  /** The tar stream it decompresses to: every file and header in the profile directory. */
  maxUnpackedBytes: number;
  /** Files and directories in one archive. */
  maxEntries: number;
  /** Versions a profile keeps for rollback, the current one among them. */
  versionsKept: number;
};

const MIB = 1024 * 1024;
export const ARCHIVE_LIMIT_DEFAULTS: ArchiveLimits = {
  maxArchiveBytes: 256 * MIB, maxUnpackedBytes: 1024 * MIB, maxEntries: 200_000, versionsKept: 3,
};

const posInt = (raw: string | undefined, dflt: number, max = Number.MAX_SAFE_INTEGER) => {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, max) : dflt;
};

/** The limits in force: PT_BROWSER_PROFILE_ARCHIVE_MAX_BYTES, PT_BROWSER_PROFILE_UNPACKED_MAX_BYTES,
 *  PT_BROWSER_PROFILE_MAX_ENTRIES and PT_BROWSER_PROFILE_VERSIONS, each a positive integer, else the default. */
export function archiveLimits(env: Record<string, string | undefined> = process.env): ArchiveLimits {
  const d = ARCHIVE_LIMIT_DEFAULTS;
  return {
    maxArchiveBytes: posInt(env.PT_BROWSER_PROFILE_ARCHIVE_MAX_BYTES, d.maxArchiveBytes),
    maxUnpackedBytes: posInt(env.PT_BROWSER_PROFILE_UNPACKED_MAX_BYTES, d.maxUnpackedBytes),
    maxEntries: posInt(env.PT_BROWSER_PROFILE_MAX_ENTRIES, d.maxEntries),
    versionsKept: posInt(env.PT_BROWSER_PROFILE_VERSIONS, d.versionsKept, 20),
  };
}

// ── what is never kept ──────────────────────────────────────────────────────

/**
 * Names never kept in a profile archive, matched as GNU tar matches `--exclude` patterns: a
 * pattern matches a path when it matches any run of whole path components (so `Cache` drops
 * `Default/Cache` and all under it, and `Service Worker/CacheStorage` that directory only).
 * `*` and `?` are the only wildcards.
 */
export const PRUNED: readonly string[] = [
  // Caches Chromium rebuilds on its own.
  'Cache', 'Code Cache', 'GPUCache', 'GPUPersistentCache', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GraphiteDawnCache',
  'GrShaderCache', 'ShaderCache', 'Media Cache', 'blob_storage',
  // Crash reports and metrics.
  'Crashpad', 'Crash Reports', 'BrowserMetrics', 'BrowserMetrics-spare.pma', 'chrome_debug.log',
  // Components Chromium downloads again.
  'component_crx_cache', 'extensions_crx_cache', 'optimization_guide_model_store', 'Safe Browsing', 'screen_ai', 'WidevineCdm',
  // The running instance's lock files and temporaries: a copy carrying them can be refused as in use.
  'Singleton*', 'LOCK', 'lockfile', 'DevToolsActivePort', '.org.chromium.Chromium.*',
];
/** The Cache API storage of service workers and storage buckets: dropped unless a save keeps it. */
export const SERVICE_WORKER_CACHE: readonly string[] = ['CacheStorage'];

/** The patterns a capture leaves out: PRUNED, plus the Cache API storage unless it is kept. */
export const prunePatterns = (keepServiceWorkerCache = false): string[] =>
  keepServiceWorkerCache ? [...PRUNED] : [...PRUNED, ...SERVICE_WORKER_CACHE];

const globRe = (p: string) => new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
type Matcher = { pattern: string; parts: RegExp[] };
const compile = (patterns: readonly string[]): Matcher[] => patterns.map((p) => ({ pattern: p, parts: p.split('/').map(globRe) }));
const DEFAULT_MATCHERS = compile(PRUNED);

/** The pattern that drops this archive path, or null when it is kept. */
export function prunedBy(path: string, patterns: readonly string[] = PRUNED): string | null {
  const parts = path.split('/').filter(Boolean);
  for (const m of patterns === PRUNED ? DEFAULT_MATCHERS : compile(patterns)) {
    for (let i = 0; i + m.parts.length <= parts.length; i++) {
      if (m.parts.every((re, j) => re.test(parts[i + j]))) return m.pattern;
    }
  }
  return null;
}

// ── Chromium versions ───────────────────────────────────────────────────────

const VERSION_RE = /^(\d{1,5})\.(\d{1,5})\.(\d{1,6})\.(\d{1,6})$/;

/** `155.0.8059.84` as numbers, or null for anything else. */
export function parseChromiumVersion(v: string | null | undefined): number[] | null {
  const m = VERSION_RE.exec((v ?? '').trim());
  return m ? m.slice(1).map(Number) : null;
}

/** Negative when a is older than b, 0 when equal, positive when newer. Both must parse. */
export function compareChromiumVersions(a: string, b: string): number {
  const x = parseChromiumVersion(a), y = parseChromiumVersion(b);
  if (!x || !y) throw new Error(`not a Chromium version: ${!x ? a : b}`);
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

export const PROFILE_CHROMIUM_NEWER = 'profile_chromium_newer';

/** Refuses a profile written by a newer Chromium than the one it would load into. */
export function refuseDowngrade(archiveVersion: string, browserVersion: string): void {
  if (compareChromiumVersions(archiveVersion, browserVersion) > 0) {
    throw new ArchiveError(409, PROFILE_CHROMIUM_NEWER,
      `this profile was written by Chromium ${archiveVersion}, newer than this browser's Chromium ${browserVersion}; `
      + 'a profile never loads into an older Chromium, whose storage formats may not read it');
  }
}

// ── checking an archive ─────────────────────────────────────────────────────

/** What a checked archive holds, as a version records it. */
export type ArchiveFacts = {
  /** The tar.zst. */
  archiveBytes: number;
  /** The tar stream. */
  unpackedBytes: number;
  files: number;
  dirs: number;
  /** Entries a load leaves out (PRUNED). A capture holds none. */
  pruned: number;
  /** From the archive's `Last Version` file. */
  chromiumVersion: string;
  /** Of the tar.zst. */
  sha256: string;
};

const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd];
const GZIP_MAGIC = [0x1f, 0x8b];
const BLOCK = 512;
/** A pax or GNU long-name record is metadata, not content: kept small. */
const MAX_META_BYTES = 1024 * 1024;
const MAX_PATH_BYTES = 4096;
const MAX_NAME_BYTES = 255;

const invalid = (why: string) => new ArchiveError(400, 'archive_invalid', `not a usable profile archive: ${why}`);

/** The largest zstd window the checker decodes: 8 MiB (log 23), what `zstd -19` uses at most. A
 *  frame asking for more (`zstd --long`, `--ultra`) would make every open upload hold that much. */
export const ZSTD_WINDOW_LOG_MAX = 23;
/** What may follow the end-of-archive blocks: zero padding up to one tar record (20 blocks). */
export const TRAILING_PADDING_MAX = 10240;
/** Past the first RATIO_FREE_BYTES unpacked, an archive may unpack to at most MAX_RATIO times the
 *  compressed bytes read: a Chromium profile compresses about 5 to 1, a file of zeros thousands to 1. */
export const MAX_RATIO = 200;
const RATIO_FREE_BYTES = 64 * 1024 * 1024;
/** pax keys GNU tar reads that change what it unpacks (sparse maps and renames, dump dirs, volumes). */
const PAX_GNU_KEY = /^GNU\./;

const cstr = (b: Buffer, off: number, len: number) => {
  const s = b.subarray(off, off + len);
  const z = s.indexOf(0);
  return (z < 0 ? s : s.subarray(0, z)).toString('utf8');
};
function octal(b: Buffer, off: number, len: number, what: string): number {
  // GNU base-256 (high bit set) only ever encodes values far past any limit here.
  if (b[off] & 0x80) throw invalid(`${what} is too large`);
  const s = cstr(b, off, len).trim();
  if (s === '') return 0;
  if (!/^[0-7]+$/.test(s)) throw invalid(`a header's ${what} is not octal`);
  return parseInt(s, 8);
}

/** pax records: "<len> <key>=<value>\n", repeated to the end of the body, read as strictly as
 *  GNU tar reads them (it refuses the archive otherwise): a decimal length that covers the record
 *  exactly and ends at its newline, a key and an "=", no key twice. */
function paxRecords(body: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < body.length) {
    const sp = body.indexOf(0x20, i);
    const lenText = sp < 0 ? '' : body.subarray(i, sp).toString('latin1');
    const len = /^[1-9][0-9]{0,8}$/.test(lenText) ? Number(lenText) : NaN;
    if (!(len > sp - i + 1) || i + len > body.length || body[i + len - 1] !== 0x0a) throw invalid('a pax record is malformed');
    const rec = body.subarray(sp + 1, i + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq <= 0) throw invalid('a pax record has no key=value');
    const key = rec.slice(0, eq);
    if (Object.prototype.hasOwnProperty.call(out, key)) throw invalid(`a pax header gives the pax key ${key.slice(0, 40)} twice`);
    out[key] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

/** The path as it will land under the profile directory. Relative; a leading "./" (what
 *  `tar -C dir -cf - .` writes) and a directory's trailing "/" are taken off, and then no part may
 *  be empty, "." or "..": GNU tar and this checker must read every name the same way. */
export function checkedPath(raw: string): string {
  if (raw.includes('\0')) throw invalid('a path holds a NUL byte');
  if (raw.startsWith('/')) throw invalid(`absolute path ${JSON.stringify(raw.slice(0, 120))}`);
  let rest = raw === '.' || raw === './' ? '' : raw.startsWith('./') ? raw.slice(2) : raw;
  if (rest.endsWith('/')) rest = rest.slice(0, -1);
  const parts: string[] = [];
  for (const p of rest === '' ? [] : rest.split('/')) {
    if (p === '..') throw invalid(`path ${JSON.stringify(raw.slice(0, 120))} leaves the profile directory`);
    if (p === '' || p === '.') throw invalid(`path ${JSON.stringify(raw.slice(0, 120))} has an empty or "." component`);
    if (Buffer.byteLength(p) > MAX_NAME_BYTES) throw invalid('a file name is longer than 255 bytes');
    parts.push(p);
  }
  const path = parts.join('/');
  if (Buffer.byteLength(path) > MAX_PATH_BYTES) throw invalid('a path is longer than 4096 bytes');
  return path;
}

type Pending = { path?: string; size?: number; linkpath?: string; paxPath?: boolean; longName?: boolean; pax?: boolean };

/**
 * Checks a profile archive as it streams past, chunk by chunk, holding at most one tar header
 * and the `Last Version` file in memory. `write` each chunk of the tar.zst in order, then `end`.
 * Any refusal is an ArchiveError (413 payload_too_large past a size limit, else 400
 * archive_invalid), thrown by the `write` or `end` that found it.
 */
export class ArchiveInspector {
  private compressed = 0;
  private unpacked = 0;
  private entries = 0;
  private files = 0;
  private dirs = 0;
  private pruned = 0;
  private hash = createHash('sha256');
  private head: number[] = [];
  private z = createZstdDecompress({ params: { [zlibConstants.ZSTD_d_windowLogMax]: ZSTD_WINDOW_LOG_MAX } });
  private trailing = 0;
  private failure: Error | null = null;
  private ended: Promise<void>;
  // tar state
  private mode: 'header' | 'body' | 'pad' | 'end' = 'header';
  private header = Buffer.alloc(BLOCK);
  private headerFill = 0;
  private zeroBlocks = 0;
  private remaining = 0;
  private padRemaining = 0;
  private collect: Buffer[] | null = null;
  private collectFor: 'pax' | 'gnu-name' | 'gnu-link' | 'last-version' | null = null;
  private pending: Pending = {};
  private sawDefault = false;
  private topDirs = new Set<string>();
  private lastVersion: string | null = null;

  constructor(private limits: ArchiveLimits) {
    this.z.on('data', (d: Buffer) => {
      if (this.failure) return;
      try { this.parse(d); } catch (e) { this.fail(e as Error); }
    });
    this.ended = new Promise((resolve) => {
      this.z.on('end', () => resolve());
      this.z.on('error', (e: Error) => {
        this.fail(this.failure ?? (/too much memory|window/i.test(e.message)
          ? invalid('it was compressed with a window over 8 MiB (zstd --long or --ultra); compress with zstd -19 or lower')
          : invalid(`the zstd stream is corrupt (${e.message})`)));
        resolve();
      });
      this.z.on('close', () => resolve());
    });
  }

  private fail(e: Error) {
    if (!this.failure) this.failure = e;
    this.z.destroy();
  }

  /** Feeds the next chunk of the tar.zst. */
  async write(chunk: Uint8Array): Promise<void> {
    if (this.failure) throw this.failure;
    if (!chunk.byteLength) return;
    this.compressed += chunk.byteLength;
    if (this.compressed > this.limits.maxArchiveBytes) {
      this.fail(new ArchiveError(413, 'payload_too_large', `the archive is over the ${this.limits.maxArchiveBytes} bytes a full profile holds`));
      throw this.failure!;
    }
    if (this.head.length < 4) {
      for (const b of chunk.subarray(0, 4 - this.head.length)) this.head.push(b);
      if (this.head.length >= 2 && GZIP_MAGIC.every((m, i) => this.head[i] === m)) {
        this.fail(invalid('it is gzip; compress the tar with zstd (tar.zst)'));
        throw this.failure!;
      }
      if (this.head.length === 4 && !ZSTD_MAGIC.every((m, i) => this.head[i] === m)) {
        this.fail(invalid('it is not zstd-compressed (a tar.zst is expected)'));
        throw this.failure!;
      }
    }
    this.hash.update(chunk);
    await new Promise<void>((resolve) => {
      if (!this.z.write(chunk)) this.z.once('drain', () => resolve());
      else resolve();
    });
    // Let the decompressor's output reach parse() before the next chunk comes.
    await new Promise<void>((r) => setImmediate(r));
    if (this.failure) throw this.failure;
  }

  /** Ends the stream: the facts of a usable archive, or the refusal. */
  async end(): Promise<ArchiveFacts> {
    if (!this.failure) {
      if (this.compressed === 0) this.fail(invalid('it is empty'));
      else { this.z.end(); await this.ended; }
    }
    if (this.failure) throw this.failure;
    if (this.mode === 'body' || this.mode === 'pad' || this.headerFill) throw invalid('it ends in the middle of a file');
    if (!this.entries) throw invalid('it holds no files');
    if (!this.sawDefault) {
      const top = [...this.topDirs];
      throw invalid(top.length === 1
        ? `it holds one top-level directory (${JSON.stringify(top[0].slice(0, 80))}): archive the user-data-dir's contents, e.g. tar -C <dir> -cf - .`
        : 'it has no Default/ directory: archive a Chromium user-data-dir (the parent of Default/)');
    }
    if (!this.lastVersion) {
      throw invalid("it has no valid 'Last Version' file: start Chromium on the profile once so it records its version, then archive it");
    }
    return {
      archiveBytes: this.compressed, unpackedBytes: this.unpacked, files: this.files, dirs: this.dirs,
      pruned: this.pruned, chromiumVersion: this.lastVersion, sha256: this.hash.digest('hex'),
    };
  }

  /** Stops early (a caller's own error): nothing more is read. */
  abort(): void { this.fail(this.failure ?? new Error('aborted')); }

  private parse(d: Buffer) {
    this.unpacked += d.length;
    if (this.unpacked > this.limits.maxUnpackedBytes) {
      throw new ArchiveError(413, 'payload_too_large', `the archive unpacks to more than the ${this.limits.maxUnpackedBytes} bytes a full profile holds`);
    }
    if (this.unpacked > RATIO_FREE_BYTES && this.unpacked > MAX_RATIO * this.compressed) {
      throw invalid(`it unpacks to more than ${MAX_RATIO} times its size; a Chromium profile does not compress that far`);
    }
    let off = 0;
    while (off < d.length) {
      if (this.mode === 'header') {
        const n = Math.min(BLOCK - this.headerFill, d.length - off);
        d.copy(this.header, this.headerFill, off, off + n);
        this.headerFill += n; off += n;
        if (this.headerFill === BLOCK) { this.headerFill = 0; this.onHeader(); }
      } else if (this.mode === 'body') {
        const n = Math.min(this.remaining, d.length - off);
        if (this.collect) this.collect.push(Buffer.from(d.subarray(off, off + n)));
        this.remaining -= n; off += n;
        if (this.remaining === 0) this.onBodyDone();
      } else if (this.mode === 'pad') {
        const n = Math.min(this.padRemaining, d.length - off);
        this.padRemaining -= n; off += n;
        if (this.padRemaining === 0) this.mode = 'header';
      } else {
        // After the end marker only zero padding may follow, up to tar's record size: anything more
        // is a stream of zeros decompressed for nothing.
        this.trailing += d.length - off;
        if (this.trailing > TRAILING_PADDING_MAX) throw invalid(`more than ${TRAILING_PADDING_MAX} bytes follow the end of the archive`);
        for (let i = off; i < d.length; i++) if (d[i] !== 0) throw invalid('data follows the end of the archive');
        off = d.length;
      }
    }
  }

  private startBody(size: number, collect: ArchiveInspector['collectFor']) {
    this.remaining = size;
    this.padRemaining = (BLOCK - (size % BLOCK)) % BLOCK;
    this.collectFor = collect;
    this.collect = collect ? [] : null;
    if (size === 0) this.onBodyDone();
    else this.mode = 'body';
  }

  private onBodyDone() {
    const body = this.collect ? Buffer.concat(this.collect) : null;
    const kind = this.collectFor;
    this.collect = null; this.collectFor = null;
    this.mode = this.padRemaining ? 'pad' : 'header';
    if (!body || !kind) return;
    if (kind === 'pax') {
      const r = paxRecords(body);
      const gnu = Object.keys(r).find((k) => PAX_GNU_KEY.test(k));
      if (gnu) throw invalid(`pax key ${gnu.slice(0, 40)} is not accepted (GNU sparse, dump and volume records)`);
      if (r.path !== undefined) { this.pending.path = r.path; this.pending.paxPath = true; }
      if (r.linkpath !== undefined) this.pending.linkpath = r.linkpath;
      if (r.size !== undefined) {
        const n = /^[0-9]{1,15}$/.test(r.size) ? Number(r.size) : NaN;
        if (!Number.isSafeInteger(n)) throw invalid(`pax size ${JSON.stringify(r.size.slice(0, 20))} is not a decimal number`);
        this.pending.size = n;
      }
    } else if (kind === 'gnu-name') {
      this.pending.path = cstr(body, 0, body.length);
      this.pending.longName = true;
    } else if (kind === 'gnu-link') {
      this.pending.linkpath = cstr(body, 0, body.length);
    } else if (kind === 'last-version') {
      const v = body.toString('utf8').trim();
      this.lastVersion = parseChromiumVersion(v) ? v : null;
    }
  }

  private onHeader() {
    const h = this.header;
    if (h.every((b) => b === 0)) {
      if (++this.zeroBlocks >= 2) this.mode = 'end';
      return;
    }
    if (this.zeroBlocks) throw invalid('a header follows an end-of-archive block');
    // The checksum: every byte summed with the checksum field read as spaces.
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i];
    if (octal(h, 148, 8, 'checksum') !== sum) throw invalid('a header checksum does not match: not a tar stream, or a corrupt one');
    const type = String.fromCharCode(h[156] || 0x30);
    let size = octal(h, 124, 12, 'size');
    const magic = h.subarray(257, 263).toString('latin1');

    // Metadata entries describe the next header. Only one of each, and never both names: GNU tar
    // and this checker would then disagree on which one the entry has. A global pax header would
    // apply to every later entry, so none is taken.
    if (type === 'g') throw invalid('a global pax header is not accepted');
    if (type === 'x' || type === 'L' || type === 'K') {
      if (size > MAX_META_BYTES) throw invalid('a pax or long-name header is too large');
      if (type === 'x' && this.pending.pax) throw invalid('an entry has two pax headers');
      if (type === 'L' && this.pending.longName) throw invalid('an entry has two GNU long names');
      if (type === 'x') this.pending.pax = true;
      this.startBody(size, type === 'x' ? 'pax' : type === 'L' ? 'gnu-name' : 'gnu-link');
      return;
    }

    const pending = this.pending;
    this.pending = {};
    if (pending.paxPath && pending.longName) throw invalid('an entry has both a pax path and a GNU long name');
    let raw = pending.path;
    if (raw === undefined) {
      raw = cstr(h, 0, 100);
      // POSIX ustar splits a long path into a prefix; GNU's "ustar  " uses that field otherwise.
      const prefix = magic === 'ustar\0' ? cstr(h, 345, 155) : '';
      if (prefix) raw = `${prefix}/${raw}`;
    }
    if (pending.size !== undefined) size = pending.size;
    const path = checkedPath(raw);
    if (++this.entries > this.limits.maxEntries) throw invalid(`it holds more than ${this.limits.maxEntries} entries`);
    const mode = octal(h, 100, 8, 'mode');
    if (mode & 0o6000) throw invalid(`${JSON.stringify(path.slice(0, 120))} is setuid or setgid`);
    if (path) this.topDirs.add(path.split('/')[0]);
    if (path.startsWith('Default/') || path === 'Default') this.sawDefault = true;
    const isPruned = path !== '' && prunedBy(path) !== null;

    switch (type) {
      case '0': case '7': {
        if (path === '') throw invalid('a file entry has no name');
        // Older tars read a regular-file entry named with a trailing slash as a directory.
        if (raw.endsWith('/')) throw invalid(`the file entry ${JSON.stringify(path.slice(0, 120))} ends in a slash`);
        this.files++;
        if (isPruned) this.pruned++;
        this.startBody(size, path === 'Last Version' && size <= 64 ? 'last-version' : null);
        return;
      }
      case '5': {
        // GNU tar reads no body for a directory: what this size would skip, it unpacks as entries.
        if (size !== 0) throw invalid(`${JSON.stringify(path.slice(0, 120))} is a directory with a size`);
        this.dirs++;
        if (isPruned) this.pruned++;
        this.startBody(0, null);
        return;
      }
      case '2':
        throw invalid(`${JSON.stringify(path.slice(0, 120))} is a symbolic link; a profile archive holds files and directories only`
          + (path.split('/').pop()!.startsWith('Singleton') ? ' (close Chromium before archiving: a running one leaves Singleton* links)' : ''));
      case '1':
        throw invalid(`${JSON.stringify(path.slice(0, 120))} is a hard link; a profile archive holds files and directories only`);
      case '3': case '4':
        throw invalid(`${JSON.stringify(path.slice(0, 120))} is a device file`);
      case '6':
        throw invalid(`${JSON.stringify(path.slice(0, 120))} is a FIFO`);
      case 'S':
        throw invalid(`${JSON.stringify(path.slice(0, 120))} is a sparse file; archive without --sparse`);
      default:
        throw invalid(`${JSON.stringify(path.slice(0, 120))} has tar entry type ${JSON.stringify(type)}, which a profile archive cannot hold`);
    }
  }
}

/** Checks a whole archive in one call: the facts, or the ArchiveError. */
export async function inspectArchive(chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, limits: ArchiveLimits = archiveLimits()): Promise<ArchiveFacts> {
  const i = new ArchiveInspector(limits);
  for await (const c of chunks) await i.write(c);
  return i.end();
}

// ── the seal ────────────────────────────────────────────────────────────────

export const ARCHIVE_AAD_DOMAIN = 'pt.browser_profile_archive.v1';

/** `uint32be(len) || utf8(field)` per field: the org, the profile and the version an archive's key belongs to. */
export function archiveAad(orgId: string, profileId: string, version: number): Buffer {
  return Buffer.concat([ARCHIVE_AAD_DOMAIN, 'AES-256-GCM', orgId, profileId, String(version)].map((s) => {
    const body = Buffer.from(s, 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length, 0);
    return Buffer.concat([len, body]);
  }));
}

/** One kept version of a full profile, as browser_profiles.archives holds it. `dek` and `kid` never
 *  leave the control plane; the rest is what a versions read shows. */
export type ArchiveVersion = {
  version: number;
  bucket: string;
  key: string;
  dek: EncryptedSecretV2;
  kid: string;
  /** The tar.zst, before sealing. */
  bytes: number;
  unpacked_bytes: number;
  files: number;
  chromium_version: string;
  sha256: string;
  source: 'capture' | 'upload';
  browser_id: string | null;
  saved_at: string;
  saved_by: string | null;
};

/** The data key of one version, sealed with the secrets keyring; `kid` names the keyring key. */
export type SealedDataKey = { dek: EncryptedSecretV2; kid: string };

export function newDataKey(): Buffer { return randomBytes(32); }

export function sealDataKey(key: Buffer, aad: Buffer): SealedDataKey {
  return { dek: encryptWithAad(key.toString('base64'), aad), kid: secretsKeyId() };
}

export function openDataKey(sealed: { n: string; c: string }, aad: Buffer): Buffer {
  const key = Buffer.from(decryptWithAad(sealed, aad), 'base64');
  if (key.length !== 32) throw new ArchiveError(500, 'profile_archive_corrupt', 'a profile archive key has the wrong length');
  return key;
}

// The object: a header, then AES-256-GCM segments of SEGMENT bytes of plaintext each (the last
// one shorter, possibly empty), each with its 16-byte tag. Segment i's nonce is the header's
// 7-byte prefix, i as uint32be, then 1 for the last segment and 0 otherwise (the STREAM
// construction): a segment cannot be moved, dropped or replayed, and a cut-off object fails.
// Every segment's AAD is the header plus the version's AAD.
const MAGIC = Buffer.from('PTPA', 'latin1');
const FORMAT = 1;
export const SEGMENT_BYTES = 1024 * 1024;
const HEADER_BYTES = 4 + 1 + 3 + 4 + 7;
const TAG = 16;

/** The stored size of a plaintext of `n` bytes. */
export const sealedSize = (n: number, segment = SEGMENT_BYTES) => HEADER_BYTES + n + Math.max(1, Math.ceil(n / segment)) * TAG;

const corrupt = (why: string) => new ArchiveError(500, 'profile_archive_corrupt', `the stored profile archive does not open: ${why}`);

function nonce(prefix: Buffer, i: number, last: boolean): Buffer {
  const n = Buffer.alloc(12);
  prefix.copy(n, 0);
  n.writeUInt32BE(i, 7);
  n[11] = last ? 1 : 0;
  return n;
}

/** A queue of byte chunks read off the front in exact sizes, without concatenating all of it. */
class Bytes {
  private chunks: Buffer[] = [];
  length = 0;
  push(b: Uint8Array) { if (b.byteLength) { this.chunks.push(Buffer.from(b.buffer, b.byteOffset, b.byteLength)); this.length += b.byteLength; } }
  take(n: number): Buffer {
    const out = Buffer.allocUnsafe(n);
    let at = 0;
    while (at < n) {
      const c = this.chunks[0];
      const k = Math.min(c.length, n - at);
      c.copy(out, at, 0, k);
      at += k;
      if (k === c.length) this.chunks.shift(); else this.chunks[0] = c.subarray(k);
    }
    this.length -= n;
    return out;
  }
}

/** Seals a plaintext stream under `key`, bound to `aad` (archiveAad). */
export function encryptStream(key: Buffer, aad: Buffer, segment = SEGMENT_BYTES): TransformStream<Uint8Array, Uint8Array> {
  const header = Buffer.alloc(HEADER_BYTES);
  MAGIC.copy(header, 0);
  header[4] = FORMAT;
  header.writeUInt32BE(segment, 8);
  const prefix = randomBytes(7);
  prefix.copy(header, 12);
  const segAad = Buffer.concat([header, aad]);
  const pending = new Bytes();
  let i = 0;
  const seal = (pt: Buffer, last: boolean) => {
    const c = createCipheriv('aes-256-gcm', key, nonce(prefix, i++, last));
    c.setAAD(segAad);
    return Buffer.concat([c.update(pt), c.final(), c.getAuthTag()]);
  };
  return new TransformStream({
    start(ctl) { ctl.enqueue(header); },
    transform(chunk, ctl) {
      pending.push(chunk);
      // A full segment is sealed only once more follows, so the last one is always known.
      while (pending.length > segment) ctl.enqueue(seal(pending.take(segment), false));
    },
    flush(ctl) { ctl.enqueue(seal(pending.take(pending.length), true)); },
  });
}

/** Opens what encryptStream wrote, under the same key and AAD. Fails on any change, cut or reorder. */
export function decryptStream(key: Buffer, aad: Buffer): TransformStream<Uint8Array, Uint8Array> {
  const pending = new Bytes();
  let prefix: Buffer | null = null;
  let segAad: Buffer | null = null;
  let segment = 0;
  let i = 0;
  const open = (ct: Buffer, last: boolean) => {
    if (ct.length < TAG) throw corrupt('a segment is shorter than its tag');
    const d = createDecipheriv('aes-256-gcm', key, nonce(prefix!, i++, last));
    d.setAAD(segAad!);
    d.setAuthTag(ct.subarray(ct.length - TAG));
    try { return Buffer.concat([d.update(ct.subarray(0, ct.length - TAG)), d.final()]); }
    catch { throw corrupt('a segment fails its tag'); }
  };
  return new TransformStream({
    transform(chunk, ctl) {
      pending.push(chunk);
      if (!prefix) {
        if (pending.length < HEADER_BYTES) return;
        const h = pending.take(HEADER_BYTES);
        if (!h.subarray(0, 4).equals(MAGIC) || h[4] !== FORMAT) throw corrupt('it is not a sealed profile archive');
        segment = h.readUInt32BE(8);
        if (segment < 1024 || segment > 64 * 1024 * 1024) throw corrupt('its segment size is out of range');
        prefix = h.subarray(12, 19);
        segAad = Buffer.concat([h, aad]);
      }
      while (pending.length > segment + TAG) ctl.enqueue(open(pending.take(segment + TAG), false));
    },
    flush(ctl) {
      if (!prefix) throw corrupt('it is shorter than its header');
      ctl.enqueue(open(pending.take(pending.length), true));
    },
  });
}
