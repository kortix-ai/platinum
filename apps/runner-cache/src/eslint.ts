// ESLint result cache: one small file per (org, repository, ref, key), where
// the key is the hash the VM's preload computes from every input that changes
// ESLint's results (apps/api/src/runners/images/eslint-cache.cjs).
//
// Trust comes from the VM binding alone (the VM at the caller's address on the
// bridge), as for the git warm cache: nothing in the request names a
// repository or a ref.
//   read:  the binding's own ref first, then the default branch. A job of an
//          event that runs base-branch code for someone else's change
//          (pull_request_target, workflow_run, issue_comment) reads only the
//          default branch: its own ref may hold what an untrusted job wrote.
//   write: only the binding's own ref, and only
//            - a pull_request job into refs/pull/<n>/merge (no branch reads it), or
//            - a job of a trusted event (push, schedule, workflow_dispatch, ...)
//              into its branch, unless its head repository is known and is
//              not the repository itself (scope.ts decideWrite, the same rule).
//          Never pull_request_target, workflow_run or issue_comment, never a
//          binding the control plane has not enriched with its job.
// Only for repositories the control plane opted in: the binding carries the
// mode (runners.caches eslint.repos), and a VM without one is refused.
// Files are capped (8 MB), written atomically, last writer wins, and swept
// after a TTL without reads. Each tenant has a byte budget and the store a
// global one; over either, pull request files go first, oldest first, and
// only then branch files.
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { VmBinding } from './auth.ts';
import type { Tenant } from './store.ts';
import { NEVER_WRITE_SHARED, TRUSTED_WRITE_EVENTS } from './scope.ts';

export const LINT_KEY = /^[0-9a-f]{24,64}$/;
export const LINT_MAX_BYTES = 8 * 1024 * 1024;

const isPr = (ref: string) => /^refs\/pull\/\d+\/merge$/.test(ref);
const isBranch = (ref: string) => /^refs\/heads\/\S+$/.test(ref);

/** Whether the control plane opted this VM's repository in. */
export const lintCacheAllowed = (b: VmBinding) => b.eslintCache === 'safe' || b.eslintCache === 'local' || b.eslintCache === 'all';
const ORG_DIR = /^[A-Za-z0-9_-]{1,100}$/;

/** The refs a job may read lint results from, in lookup order. */
export function lintReadRefs(b: VmBinding): string[] {
  const out: string[] = [];
  const own = b.ref ?? '';
  const ev = b.event ?? '';
  if (b.enriched && own && !NEVER_WRITE_SHARED.has(ev) && (isPr(own) || isBranch(own))) out.push(own);
  if (b.enriched && b.defaultBranch) {
    const def = `refs/heads/${b.defaultBranch}`;
    if (!out.includes(def)) out.push(def);
  }
  return out;
}

export type LintWrite = { allow: true; ref: string } | { allow: false; why: string; pending?: boolean };

/** Whether a job may save lint results, and under which ref. Fails closed. */
export function decideLintWrite(b: VmBinding): LintWrite {
  if (!b.enriched) return { allow: false, why: 'binding pending', pending: true };
  const ev = b.event ?? '';
  const ref = b.ref ?? '';
  if (NEVER_WRITE_SHARED.has(ev)) return { allow: false, why: `event ${ev} may not write` };
  if (!ref) return { allow: false, why: 'no ref for this job' };
  if (isPr(ref)) {
    return ev === 'pull_request' ? { allow: true, ref } : { allow: false, why: `event ${ev || 'unknown'} may not write ${ref}` };
  }
  if (!isBranch(ref)) return { allow: false, why: `ref ${ref} is not a branch or pull request` };
  if (!TRUSTED_WRITE_EVENTS.has(ev)) return { allow: false, why: `event ${ev || 'unknown'} may not write ${ref}` };
  if (b.headRepoId != null && b.headRepoId !== b.repoId) return { allow: false, why: 'head repository is not the repository' };
  return { allow: true, ref };
}

export type LintCacheOptions = {
  dir: string;
  /** Largest file accepted (default 8 MB). */
  maxBytes?: number;
  /** Swept after this long without a read or write (default 7 days). */
  idleMs?: number;
  /** Per (org, repository): the oldest files go past this (default 512 MB). */
  repoBudgetBytes?: number;
  /** The whole store (default 4 GB). */
  maxTotalBytes?: number;
  /** Per (org, repository) file-count cap (default 4096). */
  maxRepoFiles?: number;
  /** Whole-store file-count cap (default 32768). */
  maxTotalFiles?: number;
};

type LintFile = { path: string; size: number; mtime: number; pr: boolean };
/** Over budget: pull request files first, then branch files; oldest first within each. */
const evictionOrder = (a: LintFile, b: LintFile) => (a.pr === b.pr ? a.mtime - b.mtime : a.pr ? -1 : 1);

/** Files on this host's disk: <dir>/<orgId>/<repoId>/<pr|br>-<sha256(ref)[:32]>/<key>. */
export class LintCache {
  readonly maxBytes: number;
  readonly idleMs: number;
  readonly repoBudgetBytes: number;
  readonly maxTotalBytes: number;
  readonly maxRepoFiles: number;
  readonly maxTotalFiles: number;
  stats = { hits: 0, misses: 0, saves: 0, refused: 0, evicted: 0 };
  constructor(private o: LintCacheOptions) {
    this.maxBytes = o.maxBytes ?? LINT_MAX_BYTES;
    this.idleMs = o.idleMs ?? 7 * 24 * 3600_000;
    this.repoBudgetBytes = o.repoBudgetBytes ?? 512 * 1024 * 1024;
    this.maxTotalBytes = o.maxTotalBytes ?? 4 * 1024 ** 3;
    this.maxRepoFiles = o.maxRepoFiles ?? 4096;
    this.maxTotalFiles = o.maxTotalFiles ?? 32768;
    mkdirSync(o.dir, { recursive: true });
  }

  private tenantDir(t: Tenant) {
    if (!ORG_DIR.test(t.orgId) || !Number.isSafeInteger(t.repoId) || t.repoId <= 0) throw new Error('bad lint cache tenant');
    return join(this.o.dir, t.orgId, String(t.repoId));
  }

  private pathOf(t: Tenant, ref: string, key: string) {
    if (!LINT_KEY.test(key)) throw new Error('bad lint cache key');
    const kind = isPr(ref) ? 'pr' : 'br';
    return join(this.tenantDir(t), `${kind}-${createHash('sha256').update(ref).digest('hex').slice(0, 32)}`, key);
  }

  /** The first file found along `refs`, touched (it is in use); null when none. */
  lookup(t: Tenant, refs: string[], key: string): { path: string; size: number; ref: string } | null {
    for (const ref of refs) {
      const p = this.pathOf(t, ref, key);
      try {
        const st = statSync(p);
        if (!st.isFile()) continue;
        const now = new Date();
        try { utimesSync(p, now, now); } catch { /* read-only is fine */ }
        this.stats.hits++;
        return { path: p, size: st.size, ref };
      } catch { /* next ref */ }
    }
    this.stats.misses++;
    return null;
  }

  save(t: Tenant, ref: string, key: string, body: Uint8Array): void {
    if (body.length > this.maxBytes) throw new Error('too large');
    const p = this.pathOf(t, ref, key);
    mkdirSync(join(p, '..'), { recursive: true });
    const part = `${p}.${process.pid}.${Math.random().toString(36).slice(2)}.part`;
    writeFileSync(part, body);
    renameSync(part, p);
    this.stats.saves++;
    // The budgets need a directory scan: not on the request path. At most
    // one scan a second, shortly after saves (and every housekeeping sweep).
    this.dirtyRepos.add(this.tenantDir(t));
    if (!this.budgetTimer) {
      this.budgetTimer = setTimeout(() => { this.budgetTimer = null; try { this.enforceBudgets(); } catch { /* next time */ } }, 1000);
      this.budgetTimer.unref?.();
    }
  }

  private dirtyRepos = new Set<string>();
  private budgetTimer: ReturnType<typeof setTimeout> | null = null;

  /** Apply the per-repository and global budgets now (saves schedule this; sweep calls it). */
  enforceBudgets(): void {
    const repos = [...this.dirtyRepos];
    this.dirtyRepos.clear();
    for (const d of repos) this.trim(this.files(d), this.repoBudgetBytes, this.maxRepoFiles);
    this.trim(this.allFiles(), this.maxTotalBytes, this.maxTotalFiles);
  }

  private allFiles(): LintFile[] {
    let orgs: string[];
    try { orgs = readdirSync(this.o.dir); } catch { return []; }
    return orgs.flatMap(o => {
      let repos: string[];
      try { repos = readdirSync(join(this.o.dir, o)); } catch { return []; }
      return repos.flatMap(r => this.files(join(this.o.dir, o, r)));
    });
  }

  private files(root: string): LintFile[] {
    const out: LintFile[] = [];
    let refs: string[];
    try { refs = readdirSync(root); } catch { return out; }
    for (const r of refs) {
      let names: string[];
      try { names = readdirSync(join(root, r)); } catch { continue; }
      for (const n of names) {
        const p = join(root, r, n);
        try { const st = statSync(p); if (st.isFile()) out.push({ path: p, size: st.size, mtime: st.mtimeMs, pr: r.startsWith('pr-') }); } catch { /* gone */ }
      }
    }
    return out;
  }

  private trim(files: LintFile[], budget: number, maxFiles: number) {
    const fs = files.sort(evictionOrder);
    let total = fs.reduce((s, f) => s + f.size, 0);
    let count = fs.length;
    for (const f of fs) {
      if (total <= budget && count <= maxFiles) break;
      try { rmSync(f.path, { force: true }); total -= f.size; count--; this.stats.evicted++; } catch { /* next */ }
    }
  }

  /** Drop files idle past the TTL and leftover partial writes. Returns how many went. */
  sweep(now = Date.now()): number {
    let n = 0;
    for (const f of this.allFiles()) {
      const stalePart = f.path.endsWith('.part') && now - f.mtime > 3600_000;
      if (stalePart || now - f.mtime > this.idleMs) {
        try { rmSync(f.path, { force: true }); n++; } catch { /* next */ }
      }
    }
    this.stats.evicted += n;
    const before = this.stats.evicted;
    this.enforceBudgets();
    return n + (this.stats.evicted - before);
  }
}
