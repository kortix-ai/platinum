// Git warm cache: one bare mirror per (org, repository) on this host, kept
// current from GitHub in the background, handed to that repository's runner
// VMs as plain pack files. A VM points git's alternates at its copy
// (apps/api/src/runners/images/run-job.git.sh), so `actions/checkout`
// negotiates with the mirror's refs and fetches only the commits the mirror
// does not have yet.
//
// GitHub stays the source of truth: the checkout still fetches the job's
// commit from github.com, and the mirror only saves the transfer. A stale,
// missing or broken mirror costs speed, never correctness.
//
// Tenancy is (org, repository id), as for every other entry this cache holds:
// the mirror is fetched with a token the control plane mints from that org's
// installation, and only that org's VMs whose job is of that repository read
// it, during a checkout whose token can read it (checkout.ts, server.ts).
//
// What it holds: the repository's default branch alone. No other branch, no
// tag: the job's own ref comes from GitHub in its checkout, with the job's
// own token. A mirror from before (every branch and tag) is cut down at its
// next refresh and repacked, so the other refs' objects are gone too.
//
// Consistency rule: refs in a manifest only ever name objects in that
// manifest's packs. A manifest is computed under the mirror's lock (no fetch
// or repack running) from the packs on disk and `for-each-ref`, and a pack a
// manifest named stays downloadable for RETIRED_KEEP_MS after a repack
// replaces it.
//
// Disk: a mirror bigger than maxRepoBytes is deleted (or its clone killed as
// it crosses the cap) and not tried again for idleMs; all mirrors together are
// kept under maxTotalBytes by deleting the least recently used ones, never one
// a VM was served in the last inUseMs or that is being fetched.
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Tenant } from './store.ts';

/**
 * Where a repository comes from: its full name and a read token (null:
 * anonymous, tests and public repos). `mode` is why the control plane mirrors
 * it (listed, picked automatically as busy, or every repository).
 */
export type GitSource = {
  fullName: string; token: string | null; mode?: GitMirrorMode;
  /** The repository's default branch, the only one mirrored. Unknown: no mirror. */
  defaultBranch?: string | null;
};
export type GitMirrorMode = 'listed' | 'auto' | 'all';
const MODES = new Set<string>(['listed', 'auto', 'all']);

export interface GitCredentials { source(t: Tenant): Promise<GitSource | null> }

export const FULL_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
/**
 * A default branch name this cache will fetch: plain characters, no `..`,
 * `//`, `@{`, leading `-` or `.`, trailing `/`, `.` or `.lock`. Anything else
 * is treated as unknown (no mirror).
 */
export function validBranch(b: unknown): b is string {
  return typeof b === 'string' && /^[A-Za-z0-9_][A-Za-z0-9._\/-]{0,254}$/.test(b)
    && !/\.\.|\/\/|\/\.|@\{|\.lock$|[/.]$/.test(b);
}
/** The only file names a VM may ask for. */
export const PACK_FILE = /^pack-[0-9a-f]{40}(?:[0-9a-f]{24})?\.(?:pack|idx)$/;
/** An org id as a directory name. */
const ORG_DIR = /^[A-Za-z0-9_-]{1,100}$/;
/** Ref names copied into a manifest (anything else in the mirror is skipped). */
const REF_LINE = /^([0-9a-f]{40}(?:[0-9a-f]{24})?) (refs\/(?:heads|tags)\/[^\s]+)$/;
const RETIRED_KEEP_MS = 15 * 60_000;
const RETIRED = 'retired';
/** The first line of every manifest (run-job.git.sh checks it). */
export const GIT_MANIFEST_HEADER = 'runner-git-mirror 1';

/**
 * The control plane's `POST /internal/hosts/self/runner-cache/git-source`,
 * with this host's own key: the repository's name and a short-lived token
 * that can read only that repository's contents, for a repository the control
 * plane mirrors and whose runner VMs this host has run. Cached for ttlMs; the
 * token never leaves this process (it reaches git through its environment,
 * never argv or a file).
 */
export class ControlPlaneGitCredentials implements GitCredentials {
  private cache = new Map<string, { at: number; s: GitSource | null }>();
  constructor(private o: { url: string; hostKey: string; hostId?: string; ttlMs?: number; timeoutMs?: number }) {}
  async source(t: Tenant): Promise<GitSource | null> {
    const k = `${t.orgId}/${t.repoId}`;
    const hit = this.cache.get(k);
    if (hit && Date.now() - hit.at < (this.o.ttlMs ?? 10 * 60_000)) return hit.s;
    const url = new URL(`/internal/hosts/${encodeURIComponent(this.o.hostId || 'self')}/runner-cache/git-source`, this.o.url);
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.o.hostKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ orgId: t.orgId, repoId: t.repoId }),
        signal: AbortSignal.timeout(this.o.timeoutMs ?? 10_000),
      });
      if (r.status === 404) { this.cache.set(k, { at: Date.now(), s: null }); return null; }
      if (!r.ok) return null;
      const b = (await r.json()) as { fullName?: unknown; token?: unknown; mode?: unknown; defaultBranch?: unknown };
      if (typeof b.fullName !== 'string' || !FULL_NAME.test(b.fullName)) return null;
      const s: GitSource = {
        fullName: b.fullName, token: typeof b.token === 'string' && b.token ? b.token : null,
        defaultBranch: validBranch(b.defaultBranch) ? b.defaultBranch : null,
      };
      if (typeof b.mode === 'string' && MODES.has(b.mode)) s.mode = b.mode as GitMirrorMode;
      this.cache.set(k, { at: Date.now(), s });
      if (this.cache.size > 10_000) this.cache.delete(this.cache.keys().next().value!);
      return s;
    } catch {
      return null;
    }
  }
}

export type GitMirrorOptions = {
  /** Mirrors live at <dir>/<orgId>/<repoId>.git, their bookkeeping at <dir>/<orgId>/<repoId>.json. */
  dir: string;
  credentials: GitCredentials;
  /** Base URL of the forge (default https://github.com; tests use a local path). */
  upstream?: string;
  /** A manifest request refreshes a mirror fetched longer ago than this (default 15 s). */
  refreshMinMs?: number;
  /** Mirrors used within activeMs are refreshed in the background this often (default 5 min). */
  backgroundRefreshMs?: number;
  activeMs?: number;            // default 24 h
  /** A mirror no VM asked for in this long is deleted (default 7 days). */
  idleMs?: number;
  /** More packs than this: one full repack (default 12). */
  maxPacks?: number;
  /** A refresh (or the first clone) that takes longer is killed (default 20 min). */
  fetchTimeoutMs?: number;
  /** One mirror bigger than this is deleted and skipped for idleMs; a clone crossing it is killed (default 5 GB). */
  maxRepoBytes?: number;
  /** All mirrors together: over this, the least recently used ones not in use are deleted (default 50 GB). */
  maxTotalBytes?: number;
  /** A mirror that served a manifest or pack this recently is in use and never evicted (default 15 min). */
  inUseMs?: number;
  /**
   * GitHub's REST API, asked for a repository's size before its first clone
   * so one far over maxRepoBytes is skipped without transferring anything.
   * Default: api.github.com when upstream is github.com, else none.
   */
  apiUrl?: string;
  git?: string;
  log?: (msg: string, f?: Record<string, unknown>) => void;
};

type Meta = {
  fullName?: string; lastUsed: number; lastFetch: number; lastError?: string; mode?: GitMirrorMode;
  /** Over maxRepoBytes at `at`: not cloned again until idleMs later. */
  tooBig?: { bytes: number; at: number };
  /** The one branch the mirror holds, set once a refresh has cut it to that branch. Unset (an earlier version's mirror): not served until then. */
  branch?: string;
};
type State = { meta: Meta; manifest: string | null; lock: Promise<unknown>; refreshing: Promise<boolean> | null; usedWritten: number; lastServed: number };

export type GitMirrorStats = {
  orgId: string; repoId: number; fullName?: string; mode?: GitMirrorMode; lastUsed: number; lastFetch: number; bytes: number; packs: number; lastError?: string;
  tooBig?: { bytes: number; at: number };
};

/** `<orgId>/<repoId>`: one mirror's key, and its place under the mirror directory. */
const keyOf = (t: Tenant) => `${t.orgId}/${t.repoId}`;
const tenantOf = (k: string): Tenant => { const i = k.lastIndexOf('/'); return { orgId: k.slice(0, i), repoId: Number(k.slice(i + 1)) }; };
const validTenant = (t: Tenant) => ORG_DIR.test(t.orgId) && Number.isSafeInteger(t.repoId) && t.repoId > 0;

export class GitMirrors {
  private states = new Map<string, State>();
  readonly counters = { refreshes: 0, refreshFailures: 0, clones: 0, repacks: 0, deleted: 0, created: 0, evicted: 0, skippedTooBig: 0, skippedFull: 0 };
  private o: Required<Omit<GitMirrorOptions, 'log'>> & { log: NonNullable<GitMirrorOptions['log']> };

  constructor(opts: GitMirrorOptions) {
    this.o = {
      upstream: 'https://github.com', refreshMinMs: 15_000, backgroundRefreshMs: 5 * 60_000, activeMs: 24 * 3600_000,
      idleMs: 7 * 24 * 3600_000, maxPacks: 12, fetchTimeoutMs: 20 * 60_000, git: 'git', log: () => {},
      maxRepoBytes: 5e9, maxTotalBytes: 50e9, inUseMs: 15 * 60_000, apiUrl: '',
      // An option passed as undefined (an unset env var) keeps its default.
      ...Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)),
    } as unknown as GitMirrors['o'];
    if (opts.apiUrl === undefined && /^https:\/\/github\.com\/?$/.test(this.o.upstream)) this.o.apiUrl = 'https://api.github.com';
    mkdirSync(this.o.dir, { recursive: true });
  }

  private gitDir = (k: string) => { const t = tenantOf(k); return join(this.o.dir, t.orgId, `${t.repoId}.git`); };
  private metaFile = (k: string) => { const t = tenantOf(k); return join(this.o.dir, t.orgId, `${t.repoId}.json`); };

  private state(k: string): State {
    let s = this.states.get(k);
    if (!s) {
      let meta: Meta = { lastUsed: 0, lastFetch: 0 };
      try { meta = { ...meta, ...JSON.parse(readFileSync(this.metaFile(k), 'utf8')) as Meta }; } catch { /* new */ }
      s = { meta, manifest: null, lock: Promise.resolve(), refreshing: null, usedWritten: 0, lastServed: 0 };
      this.states.set(k, s);
    }
    return s;
  }

  private saveMeta(k: string, s: State) {
    try {
      mkdirSync(join(this.metaFile(k), '..'), { recursive: true });
      const tmp = this.metaFile(k) + '.tmp';
      writeFileSync(tmp, JSON.stringify(s.meta));
      renameSync(tmp, this.metaFile(k));
    } catch (e) { this.o.log('git mirror: meta not saved', { mirror: k, err: String(e).slice(0, 200) }); }
  }

  /** Serialise everything that touches one mirror on disk. */
  private locked<T>(k: string, fn: () => Promise<T>): Promise<T> {
    const s = this.state(k);
    const run = s.lock.then(fn, fn);
    s.lock = run.catch(() => {});
    return run;
  }

  private async git(args: string[], o: { cwd?: string; env?: Record<string, string>; timeoutMs?: number; abortIf?: () => string | null; stdin?: string } = {}) {
    let scheme = 'https';
    try { scheme = new URL(this.o.upstream).protocol.replace(/:$/, '').toLowerCase(); } catch { /* default https */ }
    const hardened = ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never', '-c', `protocol.${scheme}.allow=always`, ...args];
    const p = Bun.spawn([this.o.git, ...hardened], {
      cwd: o.cwd, stdin: o.stdin === undefined ? 'ignore' : new TextEncoder().encode(o.stdin), stdout: 'pipe', stderr: 'pipe',
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/tmp',
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_PROTOCOL_FROM_USER: '0',
        GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true', ...o.env,
      },
    });
    const timer = o.timeoutMs ? setTimeout(() => p.kill('SIGKILL'), o.timeoutMs) : null;
    // Polled while git runs (a clone growing past the size cap): a reason kills it.
    let aborted: string | null = null;
    const watch = o.abortIf ? setInterval(() => { if (!aborted && (aborted = o.abortIf!())) p.kill('SIGKILL'); }, 1000) : null;
    const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    if (timer) clearTimeout(timer);
    if (watch) clearInterval(watch);
    if (aborted) throw new TooBig(aborted);
    if (code !== 0) throw new Error(`git ${args[0] === '-C' ? args[2] : args[0]}: exit ${code}: ${err.trim().slice(-300)}`);
    return out;
  }

  /**
   * The manifest for a repository's VM: its packs and refs, or null while
   * there is no mirror yet. Refreshes a mirror older than refreshMinMs first,
   * waiting at most waitMs for it (the VM asks at boot, before its job starts,
   * so the commit that queued the job is usually in by then).
   */
  async manifest(t: Tenant, waitMs = 0): Promise<string | null> {
    if (!validTenant(t)) return null;
    const k = keyOf(t);
    const s = this.state(k);
    const now = Date.now();
    s.meta.lastUsed = now;
    s.lastServed = now;
    if (now - s.usedWritten > 60_000) { s.usedWritten = now; this.saveMeta(k, s); }
    // Too big last time: the VM checks out as before, nothing is fetched.
    if (this.skippedTooBig(s, now)) return null;
    if (now - s.meta.lastFetch >= this.o.refreshMinMs) {
      const r = this.refreshKey(k);
      if (waitMs > 0) await Promise.race([r, Bun.sleep(waitMs)]);
    }
    // After a restart: compute it from disk, unless a fetch (a first clone,
    // say) holds the lock, which may be for minutes.
    if (s.manifest === null && !s.refreshing && existsSync(this.gitDir(k))) {
      s.manifest = await this.locked(k, () => this.computeManifest(k)).catch(() => null);
    }
    return s.manifest;
  }

  /** Where the tenant's repository comes from (the control plane's answer, cached): its name and default branch. */
  source(t: Tenant): Promise<GitSource | null> {
    return validTenant(t) ? this.o.credentials.source(t) : Promise.resolve(null);
  }

  /** One fetch from GitHub (the first one clones); concurrent callers share it. */
  refresh(t: Tenant): Promise<boolean> {
    return validTenant(t) ? this.refreshKey(keyOf(t)) : Promise.resolve(false);
  }

  private refreshKey(k: string): Promise<boolean> {
    const s = this.state(k);
    if (s.refreshing) return s.refreshing;
    s.refreshing = this.locked(k, () => this.doRefresh(k, s)).finally(() => { s.refreshing = null; });
    return s.refreshing;
  }

  private async doRefresh(k: string, s: State): Promise<boolean> {
    const t0 = Date.now();
    const src = await this.o.credentials.source(tenantOf(k));
    if (!src) {
      s.meta.lastFetch = Date.now();   // do not ask again on every request
      s.meta.lastError = 'no source for this repository';
      this.saveMeta(k, s);
      return false;
    }
    const dir = this.gitDir(k);
    if (!validBranch(src.defaultBranch)) {
      // Only the default branch is ever mirrored: without its name, nothing is,
      // and a mirror from before goes.
      rmSync(dir, { recursive: true, force: true });
      s.manifest = null;
      s.meta.lastFetch = Date.now();
      s.meta.lastError = 'default branch not known';
      s.meta.branch = undefined;
      this.saveMeta(k, s);
      return false;
    }
    const branch = `refs/heads/${src.defaultBranch}`;
    const fresh = !existsSync(join(dir, 'HEAD'));
    if (src.mode) s.meta.mode = src.mode;
    if (this.skippedTooBig(s, Date.now())) return false;
    if (fresh) {
      // Before transferring anything: GitHub's idea of the size, and room under the total cap.
      const hint = await this.sizeHint(src);
      if (hint !== null && hint > this.o.maxRepoBytes) { this.markTooBig(k, s, src.fullName, hint, 'size reported by GitHub'); return false; }
      const room = await this.makeRoom(hint ?? 0, k);
      if (!room) {
        this.counters.skippedFull++;
        s.meta.lastFetch = Date.now();
        s.meta.lastError = 'total cap reached, every other mirror in use';
        this.saveMeta(k, s);
        this.o.log('git mirror skipped: total cap', { mirror: k, repo: src.fullName, totalBytes: this.totalBytes(), maxTotalBytes: this.o.maxTotalBytes });
        return false;
      }
    }
    try {
      if (fresh) {
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(join(dir, '..'), { recursive: true });
        await this.git(['init', '--bare', '--quiet', dir]);
        // Packs only (no loose objects: a VM downloads packs), and nothing
        // that deletes a pack behind a download's back but our own repack.
        for (const [key, v] of [['gc.auto', '0'], ['fetch.unpackLimit', '1'], ['transfer.unpackLimit', '1'],
          ['core.logAllRefUpdates', 'false'], ['repack.writeBitmaps', 'false'], ['pack.writeReverseIndex', 'false']]) {
          await this.git(['-C', dir, 'config', key!, v!]);
        }
        this.counters.clones++;
      }
      const upstreamBase = this.o.upstream.replace(/\/+$/, '');
      const url = `${upstreamBase}/${src.fullName}.git`;
      const env: Record<string, string> = {};
      if (src.token) {
        // Through the environment, scoped strictly to this upstream origin so
        // redirects never carry the installation token to another host.
        env.GIT_CONFIG_COUNT = '1';
        env.GIT_CONFIG_KEY_0 = `http.${upstreamBase}/.extraHeader`;
        env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${Buffer.from(`x-access-token:${src.token}`).toString('base64')}`;
      }
      const abortIf = () => { const b = this.mirrorBytes(k); return b > this.o.maxRepoBytes ? String(b) : null; };
      await this.git(['-C', dir, 'fetch', '--quiet', '--prune', '--no-tags', '--no-write-fetch-head', '--', url,
        `+${branch}:${branch}`], { env, timeoutMs: this.o.fetchTimeoutMs, abortIf });
      // Every other ref goes (a mirror from before held every branch and tag,
      // or the default branch was renamed), and with them their objects.
      const others = (await this.git(['-C', dir, 'for-each-ref', '--format=%(refname)']))
        .split('\n').filter((r) => r && r !== branch);
      if (others.length) await this.git(['-C', dir, 'update-ref', '--stdin'], { stdin: others.map((r) => `delete ${r}\n`).join('') });
      await this.compact(k, others.length > 0);
      const bytes = this.mirrorBytes(k);
      if (bytes > this.o.maxRepoBytes) throw new TooBig(String(bytes));
      s.meta = { ...s.meta, fullName: src.fullName, lastFetch: Date.now(), lastError: undefined, branch };
      s.manifest = await this.computeManifest(k);
      this.saveMeta(k, s);
      this.counters.refreshes++;
      this.o.log('git mirror refreshed', { mirror: k, repo: src.fullName, ms: Date.now() - t0, clone: fresh, packs: this.packs(k).length });
      if (fresh) {
        this.counters.created++;
        this.o.log('git mirror created', { mirror: k, repo: src.fullName, mode: s.meta.mode, bytes, totalBytes: this.totalBytes(), ms: Date.now() - t0 });
      }
      return true;
    } catch (e) {
      if (e instanceof TooBig) {
        // Deleted whole, existing or not: a VM must never get a half-cut mirror.
        rmSync(dir, { recursive: true, force: true });
        s.manifest = null;
        this.markTooBig(k, s, src.fullName, Number(e.message), fresh ? 'clone crossed the cap' : 'grew past the cap');
        return false;
      }
      this.counters.refreshFailures++;
      s.meta.lastFetch = Date.now();
      s.meta.lastError = String(e)
        .replace(/x-access-token:[^@\s]*/g, 'x-access-token:***')
        .replace(/Authorization:\s*(?:Basic|Bearer)\s+\S+/gi, 'Authorization: ***')
        .replace(/\bgh[a-z]_[A-Za-z0-9_]+/g, 'gh_***')
        .slice(0, 300);
      this.saveMeta(k, s);
      // A first clone that failed leaves nothing a VM could use.
      if (fresh) { rmSync(dir, { recursive: true, force: true }); s.manifest = null; }
      this.o.log('git mirror refresh failed', { mirror: k, repo: src.fullName, err: s.meta.lastError });
      return false;
    }
  }

  /** Too big recently: skip until idleMs after it was found too big. */
  private skippedTooBig(s: State, now: number): boolean {
    if (!s.meta.tooBig) return false;
    if (now - s.meta.tooBig.at < this.o.idleMs) return true;
    s.meta.tooBig = undefined;
    return false;
  }

  private markTooBig(k: string, s: State, fullName: string, bytes: number, why: string) {
    this.counters.skippedTooBig++;
    s.meta = { ...s.meta, fullName, tooBig: { bytes, at: Date.now() }, lastFetch: Date.now(), lastError: `too big: ${bytes} bytes > ${this.o.maxRepoBytes} (${why})` };
    this.saveMeta(k, s);
    this.o.log('git mirror skipped: too big', { mirror: k, repo: fullName, bytes, maxRepoBytes: this.o.maxRepoBytes, why });
  }

  /** GitHub's size of the repository in bytes (its `size` is KiB, roughly the packed .git), or null when unknown. */
  private async sizeHint(src: GitSource): Promise<number | null> {
    if (!this.o.apiUrl) return null;
    try {
      const r = await fetch(`${this.o.apiUrl.replace(/\/+$/, '')}/repos/${src.fullName}`, {
        headers: { accept: 'application/vnd.github+json', ...(src.token ? { authorization: `Bearer ${src.token}` } : {}) },
        signal: AbortSignal.timeout(10_000),
      });
      if (!r.ok) return null;
      const size = ((await r.json()) as { size?: unknown }).size;
      return typeof size === 'number' && size >= 0 ? size * 1024 : null;
    } catch { return null; }
  }

  /** Bytes under a mirror's objects/ (packs, a fetch's temporary pack, loose objects). */
  private mirrorBytes(k: string): number {
    const walk = (d: string): number => {
      let n = 0;
      let ents: import('node:fs').Dirent[] = [];
      try { ents = readdirSync(d, { withFileTypes: true }); } catch { return 0; }
      for (const e of ents) {
        const f = join(d, e.name);
        if (e.isDirectory()) n += walk(f);
        else if (e.isFile()) { try { n += statSync(f).size; } catch { /* gone */ } }
      }
      return n;
    };
    return walk(join(this.gitDir(k), 'objects'));
  }

  /** Every file `<orgId>/<repoId><suffix>` under the mirror directory, as mirror keys. */
  private keysWith(suffix: '.git' | '.json'): string[] {
    const out: string[] = [];
    let orgs: string[] = [];
    try { orgs = readdirSync(this.o.dir); } catch { return out; }
    for (const org of orgs) {
      if (!ORG_DIR.test(org)) continue;
      let files: string[] = [];
      try { files = readdirSync(join(this.o.dir, org)); } catch { continue; }
      for (const f of files) {
        const m = (suffix === '.git' ? /^(\d+)\.git$/ : /^(\d+)\.json$/).exec(f);
        if (m) out.push(`${org}/${m[1]}`);
      }
    }
    return out;
  }
  private mirrorKeys(): string[] { return this.keysWith('.git'); }

  /** All mirrors' bytes on disk. */
  totalBytes(): number {
    return this.mirrorKeys().reduce((n, k) => n + this.mirrorBytes(k), 0);
  }

  /** Served to a VM within inUseMs, or being fetched: never evicted. */
  private inUse(k: string, now: number): boolean {
    const s = this.states.get(k);
    return !!s && (s.refreshing !== null || now - s.lastServed < this.o.inUseMs);
  }

  /**
   * Delete least recently used mirrors (never `keep`, never one in use) until
   * the total plus `reserve` fits under maxTotalBytes. False when it cannot.
   */
  private async makeRoom(reserve: number, keep: string | null, now = Date.now()): Promise<boolean> {
    const sizes = new Map(this.mirrorKeys().map(k => [k, this.mirrorBytes(k)]));
    let total = [...sizes.values()].reduce((a, b) => a + b, 0);
    if (total + reserve <= this.o.maxTotalBytes) return true;
    const lru = [...sizes.keys()].filter(k => k !== keep).sort((a, b) => this.state(a).meta.lastUsed - this.state(b).meta.lastUsed);
    for (const k of lru) {
      if (total + reserve <= this.o.maxTotalBytes) break;
      if (this.inUse(k, now)) continue;
      const bytes = sizes.get(k)!;
      const gone = await this.locked(k, async () => {
        // Checked again under the lock: a VM may have asked, or a refresh queued, meanwhile.
        if (this.inUse(k, Math.max(now, Date.now()))) return false;
        this.removeMirror(k);
        return true;
      });
      if (!gone) continue;
      total -= bytes;
      this.counters.evicted++;
      this.o.log('git mirror evicted', { mirror: k, repo: this.states.get(k)?.meta.fullName, reason: 'lru', bytes, totalBytes: total, maxTotalBytes: this.o.maxTotalBytes });
      this.states.delete(k);
    }
    return total + reserve <= this.o.maxTotalBytes;
  }

  private removeMirror(k: string) {
    rmSync(this.gitDir(k), { recursive: true, force: true });
    rmSync(this.metaFile(k), { force: true });
  }

  /** Pack names (without extension) that have both their .pack and .idx. */
  private packs(k: string): string[] {
    const d = join(this.gitDir(k), 'objects/pack');
    let files: string[] = [];
    try { files = readdirSync(d); } catch { return []; }
    const set = new Set(files);
    return files.filter(f => f.endsWith('.idx') && set.has(f.replace(/\.idx$/, '.pack'))).map(f => f.slice(0, -4)).sort();
  }

  private hasLoose(k: string): boolean {
    const d = join(this.gitDir(k), 'objects');
    try {
      return readdirSync(d).some(x => /^[0-9a-f]{2}$/.test(x) && readdirSync(join(d, x)).length > 0);
    } catch { return false; }
  }

  /**
   * Loose objects, or too many packs: one full repack; the old packs stay
   * downloadable for a while. `cut`: refs were deleted, so the repack drops
   * their objects, and no old pack (which still has them) is kept.
   */
  private async compact(k: string, cut = false) {
    const before = this.packs(k);
    if (!cut && before.length <= this.o.maxPacks && !this.hasLoose(k)) return;
    const dir = this.gitDir(k);
    const retired = join(dir, RETIRED);
    if (cut) rmSync(retired, { recursive: true, force: true });
    else {
      mkdirSync(retired, { recursive: true });
      for (const p of before) for (const ext of ['.pack', '.idx']) {
        try { linkSync(join(dir, 'objects/pack', p + ext), join(retired, p + ext)); } catch { /* already there */ }
      }
    }
    // -a -d: one pack of what the refs reach; anything unreachable is not kept.
    await this.git(['-C', dir, 'repack', '-a', '-d', '-q'], { timeoutMs: this.o.fetchTimeoutMs });
    await this.git(['-C', dir, 'prune-packed']);
    this.counters.repacks++;
  }

  private async computeManifest(k: string): Promise<string | null> {
    const dir = this.gitDir(k);
    const branch = this.state(k).meta.branch;
    if (!existsSync(join(dir, 'HEAD')) || !branch) return null;
    const refs = (await this.git(['-C', dir, 'for-each-ref', '--format=%(objectname) %(refname)', '--', branch]))
      .split('\n').filter(l => REF_LINE.test(l));
    const packs = this.packs(k);
    if (!refs.length || !packs.length || this.hasLoose(k)) return null;
    const lines = [GIT_MANIFEST_HEADER];
    for (const p of packs) for (const ext of ['.pack', '.idx']) {
      lines.push(`pack ${p}${ext} ${statSync(join(dir, 'objects/pack', p + ext)).size}`);
    }
    for (const r of refs) lines.push(`ref ${r}`);
    return lines.join('\n') + '\n';
  }

  /** A pack file of this tenant's mirror (current, or retired by a recent repack), or null. */
  packPath(t: Tenant, name: string): string | null {
    if (!validTenant(t) || !PACK_FILE.test(name)) return null;
    const k = keyOf(t);
    for (const d of ['objects/pack', RETIRED]) {
      const f = join(this.gitDir(k), d, name);
      if (existsSync(f)) { this.state(k).lastServed = Date.now(); return f; }
    }
    return null;
  }

  /**
   * Background upkeep, one mirror at a time: delete idle mirrors, drop
   * retired packs, refresh active mirrors, then evict least recently used
   * ones while the total is over maxTotalBytes.
   */
  async housekeeping(now = Date.now()) {
    let refreshed = 0, deleted = 0;
    const evictedBefore = this.counters.evicted;
    const mirrors = new Set(this.mirrorKeys());
    // A too-big marker with no mirror: gone once nobody asked for idleMs.
    for (const k of this.keysWith('.json')) {
      if (mirrors.has(k)) continue;
      if (!this.inUse(k, now) && now - this.state(k).meta.lastUsed > this.o.idleMs) {
        rmSync(this.metaFile(k), { force: true });
        this.states.delete(k);
      }
    }
    for (const k of mirrors) {
      const s = this.state(k);
      if (now - (s.meta.lastUsed || statSync(this.gitDir(k)).mtimeMs) > this.o.idleMs) {
        const bytes = this.mirrorBytes(k);
        const gone = await this.locked(k, async () => {
          if (this.states.get(k)?.refreshing) return false;
          this.removeMirror(k);
          return true;
        });
        if (!gone) continue;
        this.states.delete(k);
        this.counters.deleted++;
        deleted++;
        this.o.log('git mirror evicted', { mirror: k, repo: s.meta.fullName, reason: 'idle', bytes, idleDays: Math.round((now - s.meta.lastUsed) / 864e5) });
        continue;
      }
      await this.locked(k, async () => {
        const r = join(this.gitDir(k), RETIRED);
        for (const x of existsSync(r) ? readdirSync(r) : []) {
          if (now - statSync(join(r, x)).ctimeMs > RETIRED_KEEP_MS) rmSync(join(r, x), { force: true });
        }
      });
      if (now - s.meta.lastUsed < this.o.activeMs && now - s.meta.lastFetch >= this.o.backgroundRefreshMs && !this.skippedTooBig(s, now)) {
        if (await this.refreshKey(k)) refreshed++;
      }
    }
    await this.makeRoom(0, null, now);
    const evicted = this.counters.evicted - evictedBefore;
    const totalBytes = this.totalBytes();
    if (deleted || evicted) this.o.log('git mirror disk', { mirrors: this.mirrorKeys().length, totalBytes, maxTotalBytes: this.o.maxTotalBytes, deleted, evicted });
    return { refreshed, deleted, evicted, totalBytes };
  }

  stats(): GitMirrorStats[] {
    const out: GitMirrorStats[] = [];
    const mirrors = new Set(this.mirrorKeys());
    for (const k of mirrors) {
      const packs = this.packs(k);
      const bytes = packs.reduce((n, p) => n + statSync(join(this.gitDir(k), 'objects/pack', p + '.pack')).size, 0);
      const { meta } = this.state(k);
      out.push({ ...tenantOf(k), fullName: meta.fullName, mode: meta.mode, lastUsed: meta.lastUsed, lastFetch: meta.lastFetch, bytes, packs: packs.length, lastError: meta.lastError });
    }
    // Repositories skipped as too big have a marker and no mirror: listed too, with no bytes.
    for (const k of this.keysWith('.json')) {
      if (mirrors.has(k)) continue;
      const { meta } = this.state(k);
      if (!meta.tooBig) continue;
      out.push({ ...tenantOf(k), fullName: meta.fullName, mode: meta.mode, lastUsed: meta.lastUsed, lastFetch: meta.lastFetch, bytes: 0, packs: 0, lastError: meta.lastError, tooBig: meta.tooBig });
    }
    return out;
  }

  /** Gauges for /metrics. */
  gauges(): Record<string, number> {
    const keys = this.mirrorKeys();
    return { mirrors: keys.length, bytes: keys.reduce((n, k) => n + this.mirrorBytes(k), 0), max_total_bytes: this.o.maxTotalBytes, max_repo_bytes: this.o.maxRepoBytes };
  }
}

/** A mirror over maxRepoBytes; the message is its size in bytes. */
class TooBig extends Error {}
