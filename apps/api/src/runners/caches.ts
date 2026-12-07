// Runners: which of the runner image's caches beside actions/cache a VM uses.
//
// The host's runner cache (apps/runner-cache) serves four of them next to
// actions/cache: the git warm cache (/git/v1), the action archive cache
// (/actions/v1), the release asset cache (/releases/v1) and the ESLint result
// cache (/eslint/v1). run-job.sh turns each on for its VM only when the
// controller sends the switch after the JIT config on stdin (image.ts
// jitStdin), and only once the cache answers. This file decides the switches,
// from runners.caches (config.ts RunnerCaches): every cache is off by
// default, and each one's `on` is the operator's kill switch, read at every
// spawn.
//
// Repositories are GitHub's repository ids and owners GitHub's account ids,
// never names: a renamed repository keeps its settings, and a repository that
// takes over a name gets none of them.
//
// The rules:
//   git      a listed repository or owner; with autoMinJobs, a busy one (that
//            many runner VMs that took a job in 24 h); with neither a list
//            nor auto mode, every repository. A VM whose runner takes one
//            repository's jobs alone (repository scope: a personal account's
//            repository, or one with a sticky disk) gets CI_GIT_MIRROR=1, an
//            organization's runner CI_GIT_MIRROR=job; the VM handles both the
//            same way. Nothing reaches it at boot or job start: the mirror of
//            the job's repository (its default branch alone) is asked for
//            from inside the checkout's fetch, and the host's cache serves it
//            only once GitHub's webhook has told the control plane this
//            runner took a job of that repository (cacheBinding.ts) and
//            GitHub says the checkout's token can read it (apps/runner-cache
//            checkout.ts, server.ts).
//   actions  every repository (the store holds public action tarballs only).
//   releases every repository; `redirect` adds JavaScript actions' release
//            downloads (release-redirect.cjs).
//   eslint   the listed repositories or owners only, each with its mode. The
//            host's cache also reads the mode from the VM's binding
//            (cacheBinding.ts), so a VM whose job turns out to be another
//            repository's gets no lint results it is not opted in for.
//   docker   the Docker Hub mirror the templates were built with, when set;
//            with dockerMirrorAll, on templates built without one too.
//   apt      the host's apt proxy, when set: every repository (the proxy
//            serves public Ubuntu and Debian archives only).
//
// And whether run-job.sh looks for the runner cache at all (CI_RUNNER_CACHE,
// hostRunnerCache below): 0 when the VM's host certainly drops a guest's
// connection to it, so the probe would only wait out its timeouts.

import { and, eq, gt, inArray, isNotNull, or, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { hosts, sandboxes } from '../db/schema';
import { K, RUNNER_CACHES_DEFAULT, cfgJson, validateRunnerCaches, type RunnerCacheMode, type RunnerCaches } from '../config';
import { runnerInstallations, runnerJobs, runnerRepos, runnerVms } from './schema';
import { repoReadToken } from './github';

/** runners.caches, with every field present (an invalid stored value never reaches here: config.ts falls back to the default). */
export function runnerCaches(): RunnerCaches {
  let v: Partial<RunnerCaches> | undefined;
  try { v = cfgJson<Partial<RunnerCaches>>(K.RUNNERS_CACHES); } catch { v = undefined; }
  if (!v || validateRunnerCaches(v) !== null) return RUNNER_CACHES_DEFAULT;
  const d = RUNNER_CACHES_DEFAULT;
  return {
    git: { ...d.git, ...v.git }, actions: { ...d.actions, ...v.actions }, releases: { ...d.releases, ...v.releases },
    eslint: { ...d.eslint, ...v.eslint }, dockerMirror: v.dockerMirror ?? d.dockerMirror,
    dockerMirrorAll: v.dockerMirrorAll ?? d.dockerMirrorAll, aptProxy: v.aptProxy ?? d.aptProxy,
    warm: { ...d.warm, ...v.warm },
  };
}

/** A repository as GitHub knows it: its id and its owner's id (either may not be known yet). */
export type RepoIds = { orgId: string; repoId: number | null; ownerId: number | null };

// ── git: auto mode's busy repositories ─────────────────────────────────────

/** How often auto mode re-reads the busy repositories. */
export const BUSY_TTL_MS = 5 * 60_000;
const BUSY_WINDOW_MS = 24 * 3600_000;
let busy: { at: number; minJobs: number; keys: Set<string> } | null = null;
let busyLoading: Promise<void> | null = null;
const tenantKey = (orgId: string, repoId: number) => `${orgId}/${repoId}`;

/**
 * Auto mode: the (org, repository)s with at least autoMinJobs runner VMs that
 * took a job in the last 24 h, re-read at most every BUSY_TTL_MS. Concurrent
 * callers share one query. Never throws: on a database error the previous set
 * stays (a mirror more or less only changes checkout speed).
 */
export async function refreshGitBusy(now = Date.now()): Promise<void> {
  const c = runnerCaches().git;
  if (!c.on || c.autoMinJobs <= 0) return;
  if (busy && busy.minJobs === c.autoMinJobs && now - busy.at < BUSY_TTL_MS) return;
  busyLoading ??= (async () => {
    try {
      const rows = await db.select({ orgId: runnerVms.orgId, repoId: runnerVms.repoId }).from(runnerVms)
        .where(and(gt(runnerVms.createdAt, new Date(now - BUSY_WINDOW_MS)), isNotNull(runnerVms.jobId), isNotNull(runnerVms.repoId)))
        .groupBy(runnerVms.orgId, runnerVms.repoId)
        .having(sql`count(*) >= ${c.autoMinJobs}`);
      busy = { at: now, minJobs: c.autoMinJobs, keys: new Set(rows.map((r) => tenantKey(r.orgId, Number(r.repoId)))) };
    } catch (e) {
      busy = { at: now, minJobs: c.autoMinJobs, keys: busy?.keys ?? new Set() };
      console.warn(`[runners] git warm cache: busy repositories not read, keeping the last set: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    } finally {
      busyLoading = null;
    }
  })();
  await busyLoading;
}

/** Tests: forget the loaded busy set. */
export function forgetGitBusy(): void { busy = null; }

export type GitMirrorMode = 'listed' | 'auto' | 'all';

/**
 * Why the git warm cache is on for this repository, or null when it is off:
 * `listed` (its id or its owner's in git.repos / git.owners), `auto` (busy, in
 * auto mode, as refreshGitBusy last loaded it), or `all` (no list and no auto
 * mode: every repository).
 */
export function gitMirrorMode(r: RepoIds, c: RunnerCaches = runnerCaches()): GitMirrorMode | null {
  if (!c.git.on || r.repoId === null) return null;
  if (c.git.repos.includes(r.repoId) || (r.ownerId !== null && c.git.owners.includes(r.ownerId))) return 'listed';
  if (c.git.autoMinJobs > 0) return busy?.keys.has(tenantKey(r.orgId, r.repoId)) ? 'auto' : null;
  return c.git.repos.length || c.git.owners.length ? null : 'all';
}

// ── eslint ─────────────────────────────────────────────────────────────────

/** The ESLint result cache mode for this repository, or null when it is not opted in. An exact repository wins over its owner. */
export function eslintCacheMode(r: { repoId: number | null; ownerId: number | null }, c: RunnerCaches = runnerCaches()): RunnerCacheMode | null {
  if (!c.eslint.on || r.repoId === null) return null;
  return c.eslint.repos[String(r.repoId)] ?? (r.ownerId !== null ? c.eslint.owners[String(r.ownerId)] : undefined) ?? null;
}

// ── the switches ───────────────────────────────────────────────────────────

/**
 * Whether any repository of the org may have a mirror: an organization's
 * runner does not know its job's repository until the job starts, so it asks
 * then (and the cache's answer for that repository is gitMirrorSource's).
 * A list counts only when it names one of this org's repositories or owners:
 * the lists are region-wide, and every other org's runners would otherwise
 * ask at every job start for a mirror that is never there.
 */
export async function orgMayMirror(orgId: string, c: RunnerCaches = runnerCaches()): Promise<boolean> {
  if (!c.git.on) return false;
  const listed = c.git.repos.length > 0 || c.git.owners.length > 0;
  if (listed) {
    const conds = [
      ...(c.git.repos.length ? [inArray(runnerRepos.repoId, c.git.repos)] : []),
      ...(c.git.owners.length ? [inArray(runnerRepos.ownerId, c.git.owners)] : []),
    ];
    const [hit] = await db.select({ one: sql<number>`1` }).from(runnerRepos)
      .where(and(eq(runnerRepos.orgId, orgId), or(...conds))).limit(1);
    if (hit) return true;
  }
  if (c.git.autoMinJobs > 0) return [...busy?.keys ?? []].some((k) => k.startsWith(`${orgId}/`));
  return !listed;
}

/**
 * The CI_* lines run-job.sh reads after the JIT config, for one VM of
 * repository `r`. `repoOnly`: the VM's runner takes this repository's jobs
 * alone (its registration scope is the repository). `sandboxId`: the VM, for
 * what its host serves (hostGuestInput): CI_RUNNER_CACHE (runnerCacheSwitch)
 * and CI_DOCKER_MIRROR (dockerMirrorSwitch). Empty when every cache is off and
 * the host is not known.
 */
export async function cacheSwitches(r: RepoIds & { repoOnly: boolean; sandboxId?: string }): Promise<Record<string, string>> {
  const c = runnerCaches();
  const out: Record<string, string> = {};
  const host = r.sandboxId ? await hostGuestInput(r.sandboxId) : null;
  if (host) {
    const v = runnerCacheSwitch(host);
    if (v) out.CI_RUNNER_CACHE = v;
  }
  if (c.git.on) {
    if (c.git.autoMinJobs > 0) await refreshGitBusy();
    if (r.repoOnly ? gitMirrorMode(r, c) : await orgMayMirror(r.orgId, c)) out.CI_GIT_MIRROR = r.repoOnly ? '1' : 'job';
  }
  if (c.actions.on) out.CI_ACTION_CACHE = '1';
  if (c.releases.on) {
    out.CI_RELEASE_CACHE = '1';
    if (c.releases.redirect) out.CI_RELEASE_REDIRECT = '1';
  }
  const mode = eslintCacheMode(r, c);
  if (mode) out.CI_ESLINT_CACHE = mode;
  // Only where the VM's host is known to serve it: elsewhere every pull waits ~30 s on the mirror first.
  if (c.dockerMirror && host && dockerMirrorSwitch(host, c.dockerMirror)) {
    out.CI_DOCKER_MIRROR = c.dockerMirror;
    if (c.dockerMirrorAll) out.CI_DOCKER_MIRROR_ALL = '1';
  }
  if (c.aptProxy) out.CI_APT_PROXY = c.aptProxy;
  return out;
}

// ── the runner cache itself ────────────────────────────────────────────────

/** The port run-job.sh probes on the VM's gateway (CI_RUNNER_CACHE_PORT, which the controller never sends). */
export const RUNNER_CACHE_PORT = 7470;
/** A guest input report older than this says nothing about the host now. */
export const GUEST_INPUT_FRESH_MS = 10 * 60_000;

/**
 * CI_RUNNER_CACHE for a VM on a host whose heartbeat metadata is `md`
 * (hosts.ts keeps the agent's guestInput there, host-agent guestinput.go):
 * '1' when the host's guest input chain lets guests reach RUNNER_CACHE_PORT
 * (PT_GUEST_HOST_TCP_PORTS, which install-runner-cache.sh sets), '0' when the
 * chain is enforcing, healthy and does not (its last rule drops the SYN, so
 * the probe could only time out), null when the report is missing, stale,
 * in audit mode or failed: then nothing is sent and run-job.sh probes as before.
 */
export function runnerCacheSwitch(md: unknown, now = Date.now()): '0' | '1' | null {
  const gi = freshGuestInput(md, now);
  if (!gi) return null;
  const open = offersPort(gi, RUNNER_CACHE_PORT);
  if (open === null) return null;
  if (open) return '1';
  return gi.mode === 'enforce' && !gi.error ? '0' : null;
}

/**
 * Whether a VM on a host whose heartbeat metadata is `md` gets the Docker Hub
 * mirror `mirror` (runners.caches.dockerMirror, a URL; its port, else 80 or
 * 443). Only when the host's guest input report is fresh, enforcing and
 * healthy, and offers that port to guests (PT_GUEST_HOST_TCP_PORTS, which
 * install-registry-mirror.sh sets to include 5000 on a host that runs the
 * mirror). Anything else, a missing, stale, audit-mode or failed report
 * included, is false: run-job.sh then takes the mirror out of the image's
 * daemon.json and BuildKit config, and pulls go to Docker Hub at once
 * instead of first waiting ~30 s on a mirror the host does not run.
 */
export function dockerMirrorSwitch(md: unknown, mirror: string, now = Date.now()): boolean {
  const gi = freshGuestInput(md, now);
  if (!gi || gi.mode !== 'enforce' || gi.error) return false;
  let port: number;
  try {
    const u = new URL(mirror);
    port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
  } catch {
    return false;
  }
  return offersPort(gi, port) === true;
}

type GuestInputReport = { mode?: unknown; extraTcp?: unknown; error?: unknown };

/** The host's guest input report from its metadata, when one is there and fresh (GUEST_INPUT_FRESH_MS). */
function freshGuestInput(md: unknown, now: number): GuestInputReport | null {
  const m = (md ?? {}) as { guestInput?: GuestInputReport | null; guestInputAt?: unknown };
  const gi = m.guestInput;
  const at = Date.parse(String(m.guestInputAt ?? ''));
  return gi && typeof gi === 'object' && now - at <= GUEST_INPUT_FRESH_MS ? gi : null;
}

/** Whether the report's extraTcp ("5000", "8000-9000") offers `port` to guests; null when extraTcp is malformed. */
function offersPort(gi: GuestInputReport, port: number): boolean | null {
  const extra = gi.extraTcp ?? [];
  if (!Array.isArray(extra)) return null;
  return extra.some((p) => {
    const m = /^(\d+)(?:-(\d+))?$/.exec(String(p));
    return !!m && Number(m[1]) <= port && port <= Number(m[2] ?? m[1]);
  });
}

/**
 * The guest input report of the host sandbox `sandboxId` runs on, as
 * runnerCacheSwitch and dockerMirrorSwitch read it; null when that is not
 * known. Never throws.
 */
export async function hostGuestInput(sandboxId: string): Promise<{ guestInput: unknown; guestInputAt: unknown } | null> {
  try {
    // Only the guest input report, never the whole (large) metadata.
    const [h] = await db.select({ guestInput: sql<unknown>`${hosts.metadata}->'guestInput'`, guestInputAt: sql<unknown>`${hosts.metadata}->>'guestInputAt'` })
      .from(sandboxes).innerJoin(hosts, eq(hosts.id, sandboxes.hostId)).where(eq(sandboxes.id, sandboxId)).limit(1);
    return h ?? null;
  } catch (e) {
    console.warn(`[runners] ${sandboxId}: its host's guest input not looked up (${String((e as Error)?.message ?? e).slice(0, 200)}); the VM probes for the runner cache and gets no Docker mirror`);
    return null;
  }
}


// ── the host cache's git source ────────────────────────────────────────────

/** A mirror is served to a host whose runner VMs ran the repository this recently. */
const SOURCE_WINDOW_MS = 24 * 3600_000;

/** `defaultBranch`: the one branch the host mirrors (null: unknown, and the host mirrors nothing). */
export type GitMirrorSource = { fullName: string; token: string | null; mode: GitMirrorMode; defaultBranch: string | null };

/**
 * The host runner cache's git-source question: the repository's name and a
 * token that can read only its contents, for (org, repository) when the git
 * warm cache is on for it, the org has it enabled under a live installation,
 * and a runner VM of it ran on `hostId` within SOURCE_WINDOW_MS. Anything else
 * is null (404): a host never learns about a repository it has no VMs of, nor
 * gets a token for one. When no read token can be minted (an App installed
 * without Contents permission), the source is anonymous: a public repository
 * still mirrors and a private one simply fails to fetch.
 */
export async function gitMirrorSource(hostId: string, orgId: string, repoId: number, now = Date.now()): Promise<GitMirrorSource | null> {
  const c = runnerCaches();
  if (!c.git.on) return null;
  const [repo] = await db.select({
    fullName: runnerRepos.fullName, ownerId: runnerRepos.ownerId, installationId: runnerRepos.installationId,
    enabled: runnerRepos.enabled, suspendedAt: runnerInstallations.suspendedAt, defaultBranch: runnerRepos.defaultBranch,
  }).from(runnerRepos).leftJoin(runnerInstallations, eq(runnerInstallations.installationId, runnerRepos.installationId))
    .where(and(eq(runnerRepos.orgId, orgId), eq(runnerRepos.repoId, repoId))).limit(1);
  if (!repo || !repo.enabled || repo.installationId === null || repo.suspendedAt) return null;
  if (c.git.autoMinJobs > 0) await refreshGitBusy(now);
  const mode = gitMirrorMode({ orgId, repoId, ownerId: repo.ownerId }, c);
  if (!mode) return null;
  // Started for the repository, or (an organization's runner) took a job of it.
  const [ran] = await db.select({ id: runnerVms.sandboxId }).from(runnerVms)
    .innerJoin(sandboxes, eq(sandboxes.id, runnerVms.sandboxId))
    .where(and(eq(runnerVms.orgId, orgId), eq(sandboxes.hostId, hostId),
      eq(sandboxes.orgId, orgId), gt(runnerVms.createdAt, new Date(now - SOURCE_WINDOW_MS)),
      or(eq(runnerVms.repoId, repoId), sql`EXISTS (SELECT 1 FROM ${runnerJobs} j WHERE j.org_id = ${runnerVms.orgId}
        AND (j.id = ${runnerVms.jobId} OR j.runner_name = ${runnerVms.runnerName}) AND j.repo_id = ${repoId})`)))
    .limit(1);
  if (!ran) return null;
  try {
    return { fullName: repo.fullName, token: await repoReadToken(repo.installationId, repoId), mode, defaultBranch: repo.defaultBranch ?? null };
  } catch (e) {
    console.warn(`[runners] git warm cache: no read token for ${repo.fullName}, mirroring anonymously: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    return { fullName: repo.fullName, token: null, mode, defaultBranch: repo.defaultBranch ?? null };
  }
}
