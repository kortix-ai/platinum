// Action archive cache: one shared, content-addressed store of public GitHub
// Actions tarballs on this host, laid out the way the runner's
// ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE expects them:
//
//   <dir>/archives/<owner>_<repo>/<commit sha>.tar.gz
//
// A job VM downloads the archives its repository used recently into its own
// copy of that directory at boot (apps/api/src/runners/images/run-job.actions.sh), so the runner's "Set up job" copies them
// instead of downloading each action from GitHub. The VM reports the
// (action, sha) pairs its runner resolved; anything not in the store yet is
// fetched here, from codeload.github.com, without credentials.
//
// Rules:
// - Only public repositories. An archive is stored only when the anonymous
//   download succeeds, so a private action never enters the store, whoever
//   reports it. Nothing here holds or asks for a GitHub token.
// - Keyed by commit sha, so an entry never changes. What a VM gets for a sha
//   is what GitHub serves for it.
// - Every archive is checked (gzip, one top-level directory, as the runner
//   requires) before it is stored: a bad archive would fail the job, a
//   missing one only costs the download.
// - A repository's manifest lists only what that (org, repository)'s own jobs
//   used (plus the operator's seed list for a repository with no history
//   yet): one tenant never learns which actions another one runs.
// - Seeds are resolved only once a VM has asked for a manifest or sent a
//   report, so a host whose VMs never use the cache makes no outside calls.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FULL_NAME } from './gitmirror.ts';
import type { Tenant } from './store.ts';

/** A commit sha, as the runner resolves an action ref to. */
export const SHA = /^[0-9a-f]{40}$/;
/** A ref in a seed (`owner/repo@ref`): a tag or branch name. */
const REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;

/** What the runner and actions/runner-images use most, at their current majors. */
export const DEFAULT_SEEDS = [
  'actions/checkout@v4', 'actions/checkout@v5', 'actions/setup-node@v4', 'actions/setup-python@v5', 'actions/setup-go@v5',
  'actions/setup-java@v4', 'actions/cache@v4', 'actions/upload-artifact@v4', 'actions/download-artifact@v4',
  'actions/github-script@v7', 'oven-sh/setup-bun@v2', 'pnpm/action-setup@v4',
  'docker/setup-buildx-action@v3', 'docker/setup-qemu-action@v3', 'docker/login-action@v3',
  'docker/build-push-action@v6', 'docker/metadata-action@v5',
];

export type ActionKey = { name: string; sha: string };
/** `<owner>_<repo>/<sha>.tar.gz`, the runner's file name under the cache dir. */
export const archiveRel = (k: ActionKey) => `${k.name.replace('/', '_')}/${k.sha}.tar.gz`;
const keyOf = (k: ActionKey) => `${k.name.toLowerCase()}@${k.sha}`;
const tenantKey = (t: Tenant) => `${t.orgId}/${t.repoId}`;
/** The first line of every manifest (run-job.actions.sh checks it). */
export const ACTIONS_MANIFEST_HEADER = 'runner-actions 1';

export function parseKey(name: string, sha: string): ActionKey | null {
  return FULL_NAME.test(name) && SHA.test(sha) ? { name, sha } : null;
}

export type ActionArchiveOptions = {
  dir: string;
  /** codeload base (default https://codeload.github.com); tests point it at a fake. */
  upstream?: string;
  /** git remote base for resolving seed refs (default https://github.com). */
  gitUpstream?: string;
  /** owner/repo@ref list; [] for none (default DEFAULT_SEEDS). */
  seeds?: string[];
  /** The store's cap: least recently used archives go first (default 20 GB). */
  maxBytes?: number;
  /** Largest archive stored (default 256 MiB). */
  maxArchiveBytes?: number;
  /** An archive nobody used in this long is deleted (default 30 days). */
  idleMs?: number;
  /** A manifest lists what its repository used within this long (default 14 days). */
  historyMs?: number;
  /** A manifest lists at most this many archives / bytes (default 64 / 512 MiB). */
  manifestMax?: number;
  manifestMaxBytes?: number;
  /** A failed fetch is not retried for this long (default 1 h). */
  negativeMs?: number;
  /** Seeds are re-resolved this often (default 6 h). */
  seedRefreshMs?: number;
  /** Downloads from upstream at a time (default 2), and the most waiting (default 256). */
  concurrency?: number;
  maxQueue?: number;
  fetchTimeoutMs?: number;      // default 120 s
  git?: string;
  tar?: string;
  log?: (msg: string, f?: Record<string, unknown>) => void;
};

type Archive = { name: string; sha: string; size: number; lastUsed: number; fetchedAt: number };
type Index = {
  archives: Record<string, Archive>;
  /** `<orgId>/<repoId>` → key → last used by that tenant's jobs. */
  repos: Record<string, Record<string, number>>;
  /** seed spec → resolved key. */
  seeds: Record<string, { key: string; at: number }>;
  seedsAt: number;
};

export class ActionArchives {
  readonly counters = { fetched: 0, fetchFailures: 0, notPublic: 0, rejected: 0, evicted: 0, served: 0, servedBytes: 0, reports: 0 };
  private o: Required<Omit<ActionArchiveOptions, 'log'>> & { log: NonNullable<ActionArchiveOptions['log']> };
  private idx: Index;
  private dirty = false;
  private failed = new Map<string, number>();
  private queue: ActionKey[] = [];
  private inflight = new Map<string, Promise<boolean>>();
  private running = 0;
  private waiters: Array<() => void> = [];
  /** A VM has used the cache since this process started: seeds are worth resolving. */
  private active = false;

  constructor(opts: ActionArchiveOptions) {
    this.o = {
      upstream: 'https://codeload.github.com', gitUpstream: 'https://github.com', seeds: DEFAULT_SEEDS,
      maxBytes: 20e9, maxArchiveBytes: 256 * 1024 ** 2, idleMs: 30 * 24 * 3600_000, historyMs: 14 * 24 * 3600_000,
      manifestMax: 64, manifestMaxBytes: 512 * 1024 ** 2, negativeMs: 3600_000, seedRefreshMs: 6 * 3600_000,
      concurrency: 2, maxQueue: 256, fetchTimeoutMs: 120_000, git: 'git', tar: 'tar', log: () => {},
      // An unset env var reaches here as an explicit undefined; it must not erase the default.
      ...(Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)) as ActionArchiveOptions),
    } as ActionArchives['o'];
    mkdirSync(join(this.o.dir, 'archives'), { recursive: true });
    mkdirSync(join(this.o.dir, 'incoming'), { recursive: true });
    for (const f of readdirSync(join(this.o.dir, 'incoming'))) rmSync(join(this.o.dir, 'incoming', f), { force: true, recursive: true });
    this.idx = { archives: {}, repos: {}, seeds: {}, seedsAt: 0 };
    try { this.idx = { ...this.idx, ...JSON.parse(readFileSync(this.indexFile, 'utf8')) as Index }; } catch { /* new store */ }
    // The disk is the truth for what is there: drop entries whose file is gone.
    for (const [k, a] of Object.entries(this.idx.archives)) if (!existsSync(this.file(a))) delete this.idx.archives[k];
  }

  private get indexFile() { return join(this.o.dir, 'index.json'); }
  private file(k: ActionKey) { return join(this.o.dir, 'archives', archiveRel(k)); }

  /** Write the index if it changed (housekeeping and close call this; tests too). */
  save() {
    if (!this.dirty) return;
    try {
      writeFileSync(this.indexFile + '.tmp', JSON.stringify(this.idx));
      renameSync(this.indexFile + '.tmp', this.indexFile);
      this.dirty = false;
    } catch (e) { this.o.log('action cache: index not saved', { err: String(e).slice(0, 200) }); }
  }

  has(k: ActionKey) { return !!this.idx.archives[keyOf(k)]; }

  /**
   * A VM's runner resolved these actions for a job of tenant `t`. Records the use
   * (for that repository's next manifest) and queues a download of whatever
   * the store does not have. Returns how many were queued.
   */
  report(t: Tenant, keys: ActionKey[], now = Date.now()): number {
    this.counters.reports++;
    this.active = true;
    const repoId = tenantKey(t);
    const mine = (this.idx.repos[repoId] ??= {});
    let queued = 0;
    for (const k of keys) {
      const key = keyOf(k);
      mine[key] = now;
      const a = this.idx.archives[key];
      if (a) { a.lastUsed = now; continue; }
      if (this.enqueue(k, now)) queued++;
    }
    // Only the most recent uses per repository are worth keeping.
    const entries = Object.entries(mine);
    if (entries.length > 4 * this.o.manifestMax) {
      entries.sort((a, b) => b[1] - a[1]);
      this.idx.repos[repoId] = Object.fromEntries(entries.slice(0, 2 * this.o.manifestMax));
    }
    this.dirty = true;
    return queued;
  }

  private enqueue(k: ActionKey, now = Date.now()): boolean {
    const key = keyOf(k);
    if (this.inflight.has(key) || this.queue.some(q => keyOf(q) === key)) return false;
    const f = this.failed.get(key);
    if (f && now - f < this.o.negativeMs) return false;
    if (this.queue.length >= this.o.maxQueue) return false;
    this.queue.push(k);
    this.pump();
    return true;
  }

  private pump() {
    while (this.running < this.o.concurrency && this.queue.length) {
      const k = this.queue.shift()!;
      this.running++;
      const p = this.fetchOne(k).finally(() => {
        this.running--;
        this.inflight.delete(keyOf(k));
        this.pump();
        if (!this.running && !this.queue.length) for (const w of this.waiters.splice(0)) w();
      });
      this.inflight.set(keyOf(k), p);
    }
  }

  /** Resolves once nothing is queued or downloading (tests, warm-up). */
  idle(): Promise<void> {
    if (!this.running && !this.queue.length) return Promise.resolve();
    return new Promise(r => this.waiters.push(r));
  }

  /** Download one archive from codeload, anonymously; store it only if it is a valid action archive. */
  private async fetchOne(k: ActionKey): Promise<boolean> {
    const key = keyOf(k);
    const t0 = Date.now();
    const [owner, repo] = k.name.split('/') as [string, string];
    const url = `${this.o.upstream.replace(/\/+$/, '')}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/legacy.tar.gz/${k.sha}`;
    const tmp = join(this.o.dir, 'incoming', `${crypto.randomUUID()}.tar.gz`);
    const fail = (why: string, counter: 'fetchFailures' | 'notPublic' | 'rejected') => {
      this.counters[counter]++;
      this.failed.set(key, Date.now());
      rmSync(tmp, { force: true });
      this.o.log('action cache: not stored', { action: `${k.name}@${k.sha}`, why });
      return false;
    };
    try {
      // No credentials of any kind: success means the repository is public.
      const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(this.o.fetchTimeoutMs), headers: { 'user-agent': 'platinum-runner-cache' } });
      if (r.status === 404 || r.status === 401 || r.status === 403) { await r.body?.cancel(); return fail(`upstream ${r.status} (private or missing)`, 'notPublic'); }
      if (!r.ok || !r.body) { await r.body?.cancel(); return fail(`upstream ${r.status}`, 'fetchFailures'); }
      const len = Number(r.headers.get('content-length') ?? 0);
      if (len > this.o.maxArchiveBytes) { await r.body.cancel(); return fail(`too large (${len} bytes)`, 'rejected'); }
      const w = Bun.file(tmp).writer();
      let size = 0;
      for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength;
        if (size > this.o.maxArchiveBytes) { await w.end(); return fail('too large', 'rejected'); }
        w.write(chunk);
        await w.flush();
      }
      await w.end();
      const why = await this.check(tmp);
      if (why) return fail(why, 'rejected');
      const dest = this.file(k);
      mkdirSync(join(dest, '..'), { recursive: true });
      renameSync(tmp, dest);
      const now = Date.now();
      this.idx.archives[key] = { name: k.name, sha: k.sha, size, lastUsed: now, fetchedAt: now };
      this.dirty = true;
      this.failed.delete(key);
      this.counters.fetched++;
      this.o.log('action cache: stored', { action: `${k.name}@${k.sha}`, bytes: size, ms: now - t0 });
      return true;
    } catch (e) {
      return fail(String(e).slice(0, 200), 'fetchFailures');
    }
  }

  /** null if tar can list it and every entry is under one top-level directory (what the runner unwraps). */
  private async check(file: string): Promise<string | null> {
    const p = Bun.spawn([this.o.tar, '-tzf', file], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C' } });
    const LIST_MAX = 16 * 1024 * 1024;
    let killed: string | null = null;
    const timer = setTimeout(() => { killed = 'tar listing timed out'; p.kill('SIGKILL'); }, 30_000);
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      const reader = p.stdout.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > LIST_MAX) {
          killed = 'listing too large';
          p.kill('SIGKILL');
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
      }
    } finally {
      clearTimeout(timer);
    }
    const code = await p.exited;
    if (killed) return killed;
    if (code !== 0) return 'not a gzip tar';
    const buf = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
    const out = new TextDecoder().decode(buf);
    const tops = new Set<string>();
    for (const raw of out.split('\n')) {
      if (!raw || raw === 'pax_global_header') continue;
      if (raw.startsWith('/')) return 'absolute path in archive';
      const norm = raw.replace(/^\.\//, '');
      const parts = norm.split('/');
      if (parts.includes('..')) return 'path traversal in archive';
      if (parts[0]) tops.add(parts[0]);
    }
    return tops.size === 1 ? null : `${tops.size} top-level entries`;
  }

  /**
   * The archives a VM of tenant `t` should have before its job: what that
   * tenant's jobs used lately, plus the current sha of each seed whose
   * action it used (a moved major tag), or every seed when it has no history.
   * Most recent first, capped. Lines: `archive <owner>_<repo>/<sha>.tar.gz <bytes>`.
   */
  manifest(t: Tenant, now = Date.now()): string {
    this.active = true;
    const mine = this.idx.repos[tenantKey(t)] ?? {};
    const recent = Object.entries(mine).filter(([, t]) => now - t < this.o.historyMs).sort((a, b) => b[1] - a[1]).map(([k]) => k);
    const used = new Set(recent.map(k => k.split('@')[0]));
    const seeds = Object.values(this.idx.seeds).map(s => s.key).filter(k => !recent.length || used.has(k.split('@')[0]));
    const lines = [ACTIONS_MANIFEST_HEADER];
    let bytes = 0, n = 0;
    const seen = new Set<string>();
    for (const k of [...recent, ...seeds]) {
      const a = this.idx.archives[k];
      if (!a || seen.has(k)) continue;
      if (n >= this.o.manifestMax || bytes + a.size > this.o.manifestMaxBytes) break;
      seen.add(k);
      lines.push(`archive ${archiveRel(a)} ${a.size}`);
      bytes += a.size;
      n++;
    }
    return lines.join('\n') + '\n';
  }

  /** The stored archive for `<owner>_<repo>/<sha>.tar.gz`, or null. */
  archivePath(rel: string): string | null {
    const m = /^([A-Za-z0-9-]{1,39})_([A-Za-z0-9._-]{1,100})\/([0-9a-f]{40})\.tar\.gz$/.exec(rel);
    if (!m) return null;
    // `_` is legal in a repo name but not in an owner: the first one splits them.
    const a = this.idx.archives[keyOf({ name: `${m[1]}/${m[2]}`, sha: m[3]! })];
    if (!a) return null;
    const f = this.file(a);
    if (!existsSync(f)) return null;
    a.lastUsed = Date.now();
    this.dirty = true;
    return f;
  }

  served(bytes: number) { this.counters.served++; this.counters.servedBytes += bytes; }

  /** Resolve each seed's ref to a commit with `git ls-remote` (anonymous, no API calls) and queue what is missing. */
  async refreshSeeds(now = Date.now()) {
    const out: Index['seeds'] = {};
    for (const spec of this.o.seeds) {
      const at = spec.lastIndexOf('@');
      const name = spec.slice(0, at), ref = spec.slice(at + 1);
      if (at < 0 || !FULL_NAME.test(name) || !REF.test(ref) || ref.includes('..')) { this.o.log('action cache: bad seed', { seed: spec }); continue; }
      const sha = await this.resolve(name, ref).catch(e => { this.o.log('action cache: seed not resolved', { seed: spec, err: String(e).slice(0, 200) }); return null; });
      const prev = this.idx.seeds[spec];
      if (!sha) { if (prev) out[spec] = prev; continue; }
      out[spec] = { key: keyOf({ name, sha }), at: now };
      if (!this.has({ name, sha })) this.enqueue({ name, sha }, now);
    }
    this.idx.seeds = out;
    this.idx.seedsAt = now;
    this.dirty = true;
  }

  private async resolve(name: string, ref: string): Promise<string | null> {
    const url = `${this.o.gitUpstream.replace(/\/+$/, '')}/${name}.git`;
    const scheme = new URL(url).protocol.replace(/:$/, '').toLowerCase();
    const p = Bun.spawn([this.o.git, '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never', '-c', `protocol.${scheme}.allow=always`, 'ls-remote', '--', url, `refs/tags/${ref}`, `refs/tags/${ref}^{}`, `refs/heads/${ref}`], {
      stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/tmp',
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_PROTOCOL_FROM_USER: '0',
        GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true',
      },
    });
    const timer = setTimeout(() => p.kill('SIGKILL'), 30_000);
    const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    clearTimeout(timer);
    if (code !== 0) throw new Error(`ls-remote exit ${code}: ${err.trim().slice(-200)}`);
    const refs = new Map(out.split('\n').map(l => l.split('\t')).filter(x => x.length === 2 && SHA.test(x[0]!)).map(x => [x[1]!, x[0]!]));
    // An annotated tag's commit, else the tag, else the branch: the order GitHub resolves `uses:` refs in.
    return refs.get(`refs/tags/${ref}^{}`) ?? refs.get(`refs/tags/${ref}`) ?? refs.get(`refs/heads/${ref}`) ?? null;
  }

  /** Seeds when due (once a VM has used the cache), idle and over-cap archives out (least recently used first), the index to disk. */
  async housekeeping(now = Date.now()) {
    if (this.active && now - this.idx.seedsAt >= this.o.seedRefreshMs) await this.refreshSeeds(now);
    let evicted = 0;
    const all = Object.entries(this.idx.archives).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    let total = all.reduce((n, [, a]) => n + a.size, 0);
    const seedKeys = new Set(Object.values(this.idx.seeds).map(s => s.key));
    for (const [k, a] of all) {
      const idle = now - a.lastUsed > this.o.idleMs && !seedKeys.has(k);
      if (!idle && total <= this.o.maxBytes) break;
      rmSync(this.file(a), { force: true });
      delete this.idx.archives[k];
      total -= a.size;
      evicted++;
    }
    for (const [repo, m] of Object.entries(this.idx.repos)) {
      for (const [k, t] of Object.entries(m)) if (now - t > this.o.historyMs) delete m[k];
      if (!Object.keys(m).length) delete this.idx.repos[repo];
    }
    for (const [k, t] of this.failed) if (now - t > this.o.negativeMs) this.failed.delete(k);
    this.counters.evicted += evicted;
    this.dirty = true;
    this.save();
    return { evicted, archives: Object.keys(this.idx.archives).length, bytes: total };
  }

  stats() {
    const a = Object.values(this.idx.archives);
    return {
      archives: a.length, bytes: a.reduce((n, x) => n + x.size, 0), repos: Object.keys(this.idx.repos).length,
      seeds: Object.keys(this.idx.seeds).length, queued: this.queue.length + this.running, counters: this.counters,
    };
  }

  /** Size on disk, for a sanity check against the index (tests). */
  diskBytes(): number {
    let n = 0;
    const d = join(this.o.dir, 'archives');
    for (const o of readdirSync(d)) for (const f of readdirSync(join(d, o))) n += statSync(join(d, o, f)).size;
    return n;
  }
}

/** A VM's report body: lines of `<owner>/<repo> <sha>`; anything else is skipped. At most 128 lines. */
export function parseReport(body: string): ActionKey[] {
  const out: ActionKey[] = [];
  const seen = new Set<string>();
  for (const line of body.split('\n').slice(0, 128)) {
    const [name, sha] = line.trim().split(/\s+/);
    const k = name && sha ? parseKey(name, sha) : null;
    if (k && !seen.has(keyOf(k))) { seen.add(keyOf(k)); out.push(k); }
  }
  return out;
}
