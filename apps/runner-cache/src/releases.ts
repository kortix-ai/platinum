// Release asset cache: one shared store of public GitHub release downloads on
// this host, for the tools
// that fetch a large binary from a release in every job and let a mirror be
// set by environment variable. Electron is the case it was built for:
// `electron`'s install script and electron-builder each download the
// ~110 MB Electron zip (ELECTRON_MIRROR), and electron-builder its AppImage /
// NSIS tools (ELECTRON_BUILDER_BINARIES_MIRROR).
//
//   GET /releases/v1/<owner>/<repo>/<tag>/<file>
//     stored  -> the file (Range honoured)
//     missing -> 302 to https://github.com/<owner>/<repo>/releases/download/<tag>/<file>,
//                and the asset is fetched into the store in the background
//     a tag that moves (canary, nightly, no version in it) -> always the 302, nothing stored
//
// Rules:
// - Only the repositories on the operator's list (PT_RUNNER_CACHE_RELEASE_REPOS).
//   Nothing else is ever fetched, whatever a VM asks for.
// - Anonymous fetches only: an asset is stored only when GitHub serves it
//   without credentials, so the store holds public files. Callers are still
//   runner VMs only (server.ts asks for the VM at the caller's address).
// - A miss is never slower than today: the VM is sent to GitHub at once and
//   the next job gets the cached copy. A stored file is the size GitHub said.
// - Keyed by the URL. A release asset is not expected to change under the
//   same tag and name; if one does, the client's own checksum (Electron ships
//   its SHASUMS in the npm package) fails loudly, and the operator removes
//   the file (`rm` under <dir>/assets, the index forgets missing files).
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FULL_NAME } from './gitmirror.ts';

/**
 * The release repositories Electron builds download from, and Bun's
 * (oven-sh/setup-bun downloads the Bun zip from a release in every job that
 * asks for a version range or `latest`; served through the JavaScript-action
 * redirect, run-job.actions.sh).
 */
export const DEFAULT_RELEASE_REPOS = ['electron/electron', 'electron-userland/electron-builder-binaries', 'oven-sh/bun'];

const TAG = /^[A-Za-z0-9][A-Za-z0-9._+@-]{0,99}$/;
const FILE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,199}$/;

/**
 * Tags that name one release for good: a version (digits, a dot, digits) at
 * the start or after `v`, `-` or `_` (v39.8.10, bun-v1.3.5, appimage-12.0.1),
 * and none of the words projects use for a tag they move (canary, nightly,
 * latest, ...). Anything else (bun's `canary`, a `nightly`) is re-published
 * under the same name, so it is never stored: always a 302 to GitHub.
 * apps/api/src/runners/images/release-redirect.cjs applies the same rule.
 */
export const VERSIONED_TAG = /(?:^|[-_v@])\d+\.\d+/;
export const MOVING_TAG = /(?:^|[^a-z])(?:canary|nightly|latest|snapshot|preview|edge|weekly|daily|head|main|master|tip)(?:[^a-z]|$)/i;
export const stableTag = (tag: string) => VERSIONED_TAG.test(tag) && !MOVING_TAG.test(tag);

export type AssetKey = { repo: string; tag: string; file: string };
const keyOf = (k: AssetKey) => `${k.repo.toLowerCase()}/${k.tag}/${k.file}`;

export type ReleaseAssetOptions = {
  dir: string;
  /** owner/repo list (case-insensitive); default DEFAULT_RELEASE_REPOS. */
  repos?: string[];
  /** github.com base (tests point it at a fake). */
  upstream?: string;
  /** Least recently used assets go first above this (default 20 GB). */
  maxBytes?: number;
  /** Largest asset stored (default 1 GiB). */
  maxAssetBytes?: number;
  /** An asset nobody asked for in this long is deleted (default 30 days). */
  idleMs?: number;
  /** A failed fetch is not retried for this long (default 10 min). */
  negativeMs?: number;
  /** Downloads at a time (default 2), and the most waiting (default 64). */
  concurrency?: number;
  maxQueue?: number;
  fetchTimeoutMs?: number;      // default 600 s
  log?: (msg: string, f?: Record<string, unknown>) => void;
};

type Asset = AssetKey & { size: number; lastUsed: number; fetchedAt: number };

export class ReleaseAssets {
  readonly counters = { hits: 0, misses: 0, unversioned: 0, fetched: 0, fetchFailures: 0, notPublic: 0, rejected: 0, evicted: 0, servedBytes: 0 };
  private o: Required<Omit<ReleaseAssetOptions, 'log'>> & { log: NonNullable<ReleaseAssetOptions['log']> };
  private repos: Set<string>;
  private idx: Record<string, Asset> = {};
  private dirty = false;
  private failed = new Map<string, number>();
  private queue: AssetKey[] = [];
  private inflight = new Set<string>();
  private running = 0;
  private waiters: Array<() => void> = [];

  constructor(opts: ReleaseAssetOptions) {
    this.o = {
      repos: DEFAULT_RELEASE_REPOS, upstream: 'https://github.com', maxBytes: 20e9, maxAssetBytes: 1024 ** 3,
      idleMs: 30 * 24 * 3600_000, negativeMs: 600_000, concurrency: 2, maxQueue: 64, fetchTimeoutMs: 600_000, log: () => {},
      // An unset env var reaches here as an explicit undefined; it must not erase the default.
      ...(Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)) as ReleaseAssetOptions),
    } as ReleaseAssets['o'];
    this.repos = new Set(this.o.repos.filter(r => FULL_NAME.test(r)).map(r => r.toLowerCase()));
    mkdirSync(join(this.o.dir, 'assets'), { recursive: true });
    mkdirSync(join(this.o.dir, 'incoming'), { recursive: true });
    for (const f of readdirSync(join(this.o.dir, 'incoming'))) rmSync(join(this.o.dir, 'incoming', f), { force: true, recursive: true });
    try { this.idx = JSON.parse(readFileSync(this.indexFile, 'utf8')) as Record<string, Asset>; } catch { /* new store */ }
    for (const [k, a] of Object.entries(this.idx)) if (!existsSync(this.file(a))) delete this.idx[k];
  }

  private get indexFile() { return join(this.o.dir, 'index.json'); }
  private file(k: AssetKey) { return join(this.o.dir, 'assets', k.repo.toLowerCase().replace('/', '_'), k.tag, k.file); }

  /** A request path's parts, or null when it is malformed or the repository is not on the list. */
  parse(owner: string, repo: string, tag: string, file: string): AssetKey | null {
    const name = `${owner}/${repo}`;
    if (!FULL_NAME.test(name) || !this.repos.has(name.toLowerCase())) return null;
    if (!TAG.test(tag) || !FILE.test(file) || tag.includes('..') || file.includes('..')) return null;
    return { repo: name, tag, file };
  }

  upstreamUrl(k: AssetKey) {
    return `${this.o.upstream.replace(/\/+$/, '')}/${k.repo}/releases/download/${encodeURIComponent(k.tag)}/${encodeURIComponent(k.file)}`;
  }

  /** The stored file, or null after queueing a fetch (the caller sends the client to upstreamUrl()). */
  lookup(k: AssetKey, now = Date.now()): { path: string; size: number } | null {
    // A tag that moves: never served from the store, never stored (the caller redirects to GitHub).
    if (!stableTag(k.tag)) { this.counters.unversioned++; return null; }
    const a = this.idx[keyOf(k)];
    if (a && existsSync(this.file(a))) {
      a.lastUsed = now;
      this.dirty = true;
      this.counters.hits++;
      return { path: this.file(a), size: a.size };
    }
    if (a) delete this.idx[keyOf(k)];
    this.counters.misses++;
    this.enqueue(k, now);
    return null;
  }

  has(k: AssetKey) { return !!this.idx[keyOf(k)]; }
  /** The listed repositories (lower case): what a VM may send here. */
  listed(): string[] { return [...this.repos].sort(); }
  served(bytes: number) { this.counters.servedBytes += bytes; }

  private enqueue(k: AssetKey, now: number) {
    const key = keyOf(k);
    if (this.inflight.has(key) || this.queue.some(q => keyOf(q) === key)) return;
    const f = this.failed.get(key);
    if (f && now - f < this.o.negativeMs) return;
    if (this.queue.length >= this.o.maxQueue) return;
    this.queue.push(k);
    this.pump();
  }

  private pump() {
    while (this.running < this.o.concurrency && this.queue.length) {
      const k = this.queue.shift()!;
      this.running++;
      this.inflight.add(keyOf(k));
      void this.fetchOne(k).finally(() => {
        this.running--;
        this.inflight.delete(keyOf(k));
        this.pump();
        if (!this.running && !this.queue.length) for (const w of this.waiters.splice(0)) w();
      });
    }
  }

  /** Resolves once nothing is queued or downloading (tests). */
  idle(): Promise<void> {
    if (!this.running && !this.queue.length) return Promise.resolve();
    return new Promise(r => this.waiters.push(r));
  }

  /** Download one asset anonymously, streamed to disk; stored only when complete. */
  private async fetchOne(k: AssetKey): Promise<boolean> {
    const key = keyOf(k);
    const t0 = Date.now();
    const tmp = join(this.o.dir, 'incoming', crypto.randomUUID());
    const fail = (why: string, counter: 'fetchFailures' | 'notPublic' | 'rejected') => {
      this.counters[counter]++;
      this.failed.set(key, Date.now());
      rmSync(tmp, { force: true });
      this.o.log('release cache: not stored', { asset: key, why });
      return false;
    };
    try {
      // No credentials of any kind: success means the asset is public.
      const r = await fetch(this.upstreamUrl(k), { redirect: 'follow', signal: AbortSignal.timeout(this.o.fetchTimeoutMs), headers: { 'user-agent': 'platinum-runner-cache' } });
      if (r.status === 404 || r.status === 401 || r.status === 403) { await r.body?.cancel(); return fail(`upstream ${r.status}`, 'notPublic'); }
      if (!r.ok || !r.body) { await r.body?.cancel(); return fail(`upstream ${r.status}`, 'fetchFailures'); }
      const len = r.headers.get('content-length');
      if (Number(len ?? 0) > this.o.maxAssetBytes) { await r.body.cancel(); return fail(`too large (${len} bytes)`, 'rejected'); }
      const w = Bun.file(tmp).writer();
      let size = 0;
      for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength;
        if (size > this.o.maxAssetBytes) { await w.end(); return fail('too large', 'rejected'); }
        w.write(chunk);
        await w.flush();
      }
      await w.end();
      if (len !== null && Number(len) !== size) return fail(`short read (${size} of ${len} bytes)`, 'fetchFailures');
      const dest = this.file(k);
      mkdirSync(join(dest, '..'), { recursive: true });
      renameSync(tmp, dest);
      const now = Date.now();
      this.idx[key] = { ...k, size, lastUsed: now, fetchedAt: now };
      this.dirty = true;
      this.failed.delete(key);
      this.counters.fetched++;
      this.o.log('release cache: stored', { asset: key, bytes: size, ms: now - t0 });
      return true;
    } catch (e) {
      return fail(String(e).slice(0, 200), 'fetchFailures');
    }
  }

  save() {
    if (!this.dirty) return;
    try {
      writeFileSync(this.indexFile + '.tmp', JSON.stringify(this.idx));
      renameSync(this.indexFile + '.tmp', this.indexFile);
      this.dirty = false;
    } catch (e) { this.o.log('release cache: index not saved', { err: String(e).slice(0, 200) }); }
  }

  /** Idle and over-cap assets out (least recently used first), the index to disk. */
  housekeeping(now = Date.now()) {
    let evicted = 0;
    const all = Object.entries(this.idx).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    let total = all.reduce((n, [, a]) => n + a.size, 0);
    for (const [k, a] of all) {
      if (now - a.lastUsed <= this.o.idleMs && total <= this.o.maxBytes) break;
      rmSync(this.file(a), { force: true });
      delete this.idx[k];
      total -= a.size;
      evicted++;
    }
    for (const [k, t] of this.failed) if (now - t > this.o.negativeMs) this.failed.delete(k);
    this.counters.evicted += evicted;
    if (evicted) this.dirty = true;
    this.save();
    return { evicted, assets: Object.keys(this.idx).length, bytes: total };
  }
}
