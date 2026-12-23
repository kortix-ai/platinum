// Runners: abuse protection, on top of what every sandbox already has (a
// suspended org gets no sandbox, credits and spend limits bound what an org
// can run, limits.* cap how many and how large).
//
//   fork PRs   a job from a pull request opened from a fork, on a public
//              repository, is refused: anyone can open one, and its
//              workflow would run their code on the org's machines. Refused
//              at the webhook before the job is recorded, so the controller
//              never sees it; the refusal is a runner_spawn_failures row
//              (attempts 0) the org and operators both see. One org opts in
//              with limits.org_overrides[org].runnerForkPrs = true. GitHub
//              still hands a refused job to any idle runner of its scope
//              and labels: a delivery naming one of the org's VMs as the
//              refused job's runner stops that VM (reaping).
//              pull_request_target runs the base branch's workflow and is
//              not a fork's code by itself, so it is let through.
//   job time   a busy runner VM whose job has run past the org's limit
//              (config.ts runnerJobLimitMs) is stopped: its row moves to
//              reaping, which the controller finishes.
//   mining     every busy VM's CPU, memory and disk, as the host's heartbeat
//              wrote them on its sandbox row, sampled into a short history;
//              sustained flat all-core CPU with nothing else moving
//              (runners/detector.ts) is flagged for an operator. On a
//              restricted org (free tier) the job's run is also cancelled,
//              the VM stopped and the org suspended; elsewhere a flag is a
//              heuristic and nothing is stopped by it (abuseResponse.ts).
//   suspended  a suspended org's live runner VMs are stopped.
//   egress     connections to a mining pool (blocklist.ts), as the hosts'
//              flow samplers report them (egressFlows.ts, abuseResponse.ts
//              onEgressSample), stop the job and suspend the org on any tier.
//   api        API runner VMs (apiRunners.ts, metadata runner=api) get the
//              job time and mining checks too (apiAbuse.ts), each pass.
//
// The guard runs on the region leader every GUARD_MS. Its sample history is
// in memory: a new leader starts it empty and needs one detection window
// before it can flag again.

import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from '../db/client';
import type { DbTx } from '../db/global';
import { runnerForkPrsAllowed, runnerJobLimitMs } from '../config';
import { installationRun, type GhRunOrigin } from './github';
import { evaluateCpu, prune, type Point } from './detector';
import { prune as pruneSamples, record as recordSample } from './rightsize';
import { runnerAbuseFlags, runnerRepos, runnerSpawnFailures, runnerVms } from './schema';
import { respond, stopSuspendedOrgs } from './abuseResponse';
import { apiGuardPass } from './apiAbuse';

export const GUARD_MS = 30_000;
const MIB = 1024 * 1024;

// ── fork pull requests ─────────────────────────────────────────────────────

/** Events whose workflow runs the pull request's own code. */
const PR_EVENTS = new Set(['pull_request', 'pull_request_review', 'pull_request_review_comment']);
const RUN_TTL_MS = 10 * 60_000;
const RUN_CACHE_MAX = 5_000;
// A run's jobs (a matrix) arrive together: one GitHub read answers them all.
const runCache = new Map<string, { at: number; run: Promise<GhRunOrigin> }>();

/** The run as GitHub has it now. Throws when the answer does not say which run it is and what started it. */
export async function readRun(installationId: number, repo: string, runId: number): Promise<GhRunOrigin> {
  const r = await installationRun(installationId, repo, runId);
  // An answer that could not be read is {}: no event would pass for a push.
  if (r?.id !== runId || typeof r.event !== 'string' || !r.event) throw new Error('GitHub answered without the run');
  return r;
}

function cachedRun(installationId: number, repo: string, runId: number): Promise<GhRunOrigin> {
  const key = `${installationId}|${runId}`;
  const now = Date.now();
  const hit = runCache.get(key);
  if (hit && now - hit.at < RUN_TTL_MS) return hit.run;
  const run = readRun(installationId, repo, runId);
  runCache.set(key, { at: now, run });
  run.catch(() => runCache.delete(key));
  if (runCache.size > RUN_CACHE_MAX) runCache.delete(runCache.keys().next().value!);
  return run;
}
/** One run as GitHub reports it, through the fork check's cache: a run's jobs and its backfill (runs.ts) share one read. */
export const runViaCache = (installationId: number, repo: string, runId: number) => cachedRun(installationId, repo, runId);
/** Tests: forget the cached runs. */
export const resetForkCache = () => runCache.clear();

/** How the refusal of a job starts when GitHub would not say where its run comes from. The safety poll reads the run's id back out of it and asks again (poll.ts). */
export const UNKNOWN_ORIGIN = 'refused: GitHub would not say whether run ';

/**
 * Why a job seen for the first time must not run, or null when it may: a
 * job of a public repository from a fork's pull request, unless the org
 * allows those. A run GitHub will not describe is refused too: on a public
 * repository nothing runs until its origin is known.
 */
export async function forkRefusal(
  orgId: string, installationId: number, repo: string, payloadRepo: { id?: unknown; private?: unknown } | null | undefined, runId: number,
): Promise<string | null> {
  if (runnerForkPrsAllowed(orgId)) return null;
  let isPrivate = typeof payloadRepo?.private === 'boolean' ? payloadRepo.private : null;
  if (isPrivate === null) {
    const [r] = await db.select({ private: runnerRepos.private }).from(runnerRepos)
      .where(and(eq(runnerRepos.orgId, orgId), eq(runnerRepos.fullName, repo))).limit(1);
    isPrivate = r?.private ?? true;
  }
  if (isPrivate) return null;
  let run: GhRunOrigin;
  try { run = await cachedRun(installationId, repo, runId); }
  catch (e: any) {
    return `${UNKNOWN_ORIGIN}${runId} comes from a fork's pull request (${String(e?.message ?? e).slice(0, 120)}); on a public repository a job runs only once that is known`;
  }
  return forkRunRefusal(orgId, run, typeof payloadRepo?.id === 'number' ? payloadRepo.id : null);
}

/** Why the jobs of this run of a public repository (`repoId`) must not run, or null when they may. */
export function forkRunRefusal(orgId: string, run: GhRunOrigin, repoId: number | null): string | null {
  if (runnerForkPrsAllowed(orgId) || !PR_EVENTS.has(run.event ?? '')) return null;
  const base = run.repository?.id ?? repoId;
  const head = run.head_repository;
  if (head?.id != null && base != null && head.id === base) return null;
  return `refused: a pull request from a fork (${head?.full_name ?? 'a deleted fork'}) on a public repository; fork pull requests do not run on this org's runners`;
}

/** Record a refused job once, as a spawn failure with no attempt. */
export async function recordRefusal(tx: DbTx, orgId: string, repo: string, label: string, jobId: number, reason: string, repoId: number | null = null): Promise<void> {
  await tx.execute(sql`
    INSERT INTO ${runnerSpawnFailures} (id, org_id, repo, repo_id, label, attempts, reason, job_id)
    SELECT ${`rsf_${ulid()}`}, ${orgId}, ${repo}, ${repoId}::bigint, ${label}, 0, ${reason.slice(0, 500)}, ${jobId}
    WHERE NOT EXISTS (SELECT 1 FROM ${runnerSpawnFailures} f WHERE f.org_id = ${orgId} AND f.job_id = ${jobId})`);
}

/**
 * GitHub gave a refused job (recordRefusal) to the org's runner `runnerName`
 * anyway: an idle runner takes any queued job of its scope with its labels,
 * whether or not Platinum spawned it for that job. That VM is stopped as the
 * guard stops one (reaping: the controller deregisters and deletes it), with
 * the reason on its row. Only on GitHub's word that this runner has this job,
 * never on a busy runner whose job is merely unknown here. True when stopped now.
 */
export async function stopRefusedJobRunner(tx: DbTx, orgId: string, runnerName: string, jobId: number, refusal: string): Promise<boolean> {
  const why = `took refused job ${jobId}: ${refusal.replace(/^refused: /, '')}`;
  const moved = await tx.update(runnerVms).set({ state: 'reaping', reason: why.slice(0, 500) })
    .where(and(eq(runnerVms.orgId, orgId), eq(runnerVms.runnerName, runnerName), inArray(runnerVms.state, ['booting', 'idle', 'busy'])))
    .returning({ k: runnerVms.sandboxId });
  if (moved.length) console.warn(`[runners] ${runnerName} (${orgId}) stopped: ${why}`);
  return moved.length > 0;
}

// ── the guard: job time and mining ─────────────────────────────────────────

type Busy = {
  sandbox_id: string; org_id: string; repo: string; repo_id: string | null; label: string; job_id: string | null; started: string | null;
  cpu_pct: string | null; res_at: string | null; mem_bytes: string | null; disk_total: string | null; disk_avail: string | null;
  vcpus: number | null;
};

/** Old metric samples go at most this often (rightsize.ts RETENTION_DAYS). */
const PRUNE_MS = 3_600_000;
let prunedAt = 0;

/** Each busy VM's recent samples, by sandbox id. */
const history = new Map<string, Point[]>();
/** Tests: forget every sample. */
export const resetGuard = () => history.clear();

const numOrNull = (v: unknown) => (v == null || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);

async function flag(vm: Busy, kind: 'cpu' | 'job_time', detail: string): Promise<boolean> {
  const rows = await db.insert(runnerAbuseFlags).values({
    id: `raf_${ulid()}`, orgId: vm.org_id, sandboxId: vm.sandbox_id, repo: vm.repo, repoId: vm.repo_id == null ? null : Number(vm.repo_id),
    label: vm.label, jobId: vm.job_id == null ? null : Number(vm.job_id), kind, detail: detail.slice(0, 1000),
  }).onConflictDoNothing().returning({ id: runnerAbuseFlags.id });
  return rows.length > 0;
}

/**
 * One guard pass over every busy runner VM: stop those past their org's job
 * time limit, sample the rest and flag mining-like ones. Returns what it did.
 */
export async function guardPass(now = Date.now()): Promise<{ stopped: string[]; flagged: string[] }> {
  const res = (k: string): SQL => sql.raw(`s.metadata->'res'->>'${k}'`);
  const busy = (await db.execute(sql`
    SELECT v.sandbox_id, v.org_id, v.repo, COALESCE(v.repo_id, CASE WHEN j.repo = v.repo THEN j.repo_id END)::text AS repo_id, v.label, v.job_id::text AS job_id,
           COALESCE(j.started_at, v.busy_at) AS started,
           ${res('cpuPct')} AS cpu_pct, ${res('at')} AS res_at, ${res('memCurrentBytes')} AS mem_bytes,
           s.metadata->'vmDisk'->>'totalBytes' AS disk_total, s.metadata->'vmDisk'->>'availBytes' AS disk_avail, s.cpu AS vcpus
    FROM ${runnerVms} v
    LEFT JOIN runner_jobs j ON j.org_id = v.org_id AND j.id = v.job_id
    LEFT JOIN sandboxes s ON s.id = v.sandbox_id
    WHERE v.state = 'busy'`)) as unknown as Busy[];

  const stopped: string[] = [], flagged: string[] = [];
  const seen = new Set<string>();
  for (const vm of busy) {
    seen.add(vm.sandbox_id);
    const limit = runnerJobLimitMs(vm.org_id);
    const started = vm.started ? new Date(vm.started).getTime() : null;
    if (started !== null && now - started > limit) {
      const why = `exceeded the job time limit (${Math.round(limit / 60_000)} min)`;
      const moved = await db.update(runnerVms).set({ state: 'reaping', reason: why })
        .where(and(eq(runnerVms.sandboxId, vm.sandbox_id), eq(runnerVms.state, 'busy'))).returning({ k: runnerVms.sandboxId });
      if (moved.length) {
        stopped.push(vm.sandbox_id);
        await flag(vm, 'job_time', `${why}: ran ${Math.round((now - started) / 60_000)} min`);
        console.warn(`[runners] ${vm.sandbox_id} (${vm.org_id} ${vm.repo}) stopped: ${why}`);
      }
      history.delete(vm.sandbox_id);
      continue;
    }
    const cpu = numOrNull(vm.cpu_pct), t = vm.res_at ? Date.parse(vm.res_at) : NaN;
    if (cpu === null || !Number.isFinite(t)) continue;
    const pts = history.get(vm.sandbox_id) ?? [];
    if (pts.length && pts[pts.length - 1]!.t >= t) continue;   // the same heartbeat as last time
    const mem = numOrNull(vm.mem_bytes), total = numOrNull(vm.disk_total), avail = numOrNull(vm.disk_avail);
    pts.push({ t, cpu, memMb: mem === null ? null : mem / MIB, diskMb: total === null || avail === null ? null : (total - avail) / MIB });
    // The same sample is the job's resource series (Rightsize); a failed write never stops the guard.
    await recordSample({
      sandboxId: vm.sandbox_id, orgId: vm.org_id, t, cpuPct: cpu, vcpus: Number(vm.vcpus) || 0,
      memBytes: mem, diskUsedBytes: total === null || avail === null ? null : total - avail,
    }).catch((e: any) => console.warn(`[runners] metric sample of ${vm.sandbox_id} not kept: ${e?.message ?? e}`));
    const kept = prune(pts);
    history.set(vm.sandbox_id, kept);
    const v = evaluateCpu(kept);
    if (v.mining && await flag(vm, 'cpu', v.why)) {
      flagged.push(vm.sandbox_id);
      console.warn(`[runners] abuse flag: ${vm.sandbox_id} (${vm.org_id} ${vm.repo}) looks like mining: ${v.why}`);
      // A restricted org's VM is stopped and the org suspended; any other is left for an operator (abuseResponse.ts).
      if (await respond(vm, 'cpu', v.why) === 'stopped') { stopped.push(vm.sandbox_id); history.delete(vm.sandbox_id); }
    }
  }
  for (const id of history.keys()) if (!seen.has(id)) history.delete(id);
  if (now - prunedAt >= PRUNE_MS) {
    prunedAt = now;
    await pruneSamples(now).catch((e: any) => console.warn(`[runners] metric prune failed: ${e?.message ?? e}`));
  }
  // API runner VMs: the same checks (apiAbuse.ts); a failure there never stops the guard.
  try {
    const api = await apiGuardPass(now);
    stopped.push(...api.stopped); flagged.push(...api.flagged);
  } catch (e: any) { console.warn(`[runners] api runner guard failed: ${e?.message ?? e}`); }
  // A suspended org runs nothing: its VMs (a miner's other matrix jobs too) are stopped.
  for (const id of await stopSuspendedOrgs()) if (!stopped.includes(id)) stopped.push(id);
  return { stopped, flagged };
}

/** The guard's loop: one pass every GUARD_MS, on the region leader only. */
export function startRunnerGuard(leader: () => boolean): void {
  let running = false;
  const tick = async () => {
    if (running || !leader()) return;
    running = true;
    try { await guardPass(); }
    catch (e: any) { console.warn(`[runners] guard pass failed: ${e?.message ?? e}`); }
    finally { running = false; }
  };
  setInterval(() => void tick(), GUARD_MS).unref?.();
}

// ── operators ──────────────────────────────────────────────────────────────

const FLAGS_MAX = 200;
const iso = (d: Date | string | null) => (d == null ? null : new Date(d).toISOString());

/**
 * GET /internal/admin/runners/abuse.json: the open flags (newest first), the
 * last 30 days' reviewed ones, and the last day's fork refusals per org.
 */
export async function adminAbuse(now = Date.now()) {
  const since = new Date(now - 30 * 86_400_000);
  const [flags, forks] = await Promise.all([
    db.execute(sql`
      SELECT f.*, o.name AS org_name,
             EXISTS (SELECT 1 FROM org_suspensions s WHERE s.org_id = f.org_id AND s.expires_at > now()) AS org_suspended,
             v.state AS vm_state
      FROM ${runnerAbuseFlags} f
      LEFT JOIN bauth_organization o ON o.id = f.org_id
      LEFT JOIN ${runnerVms} v ON v.sandbox_id = f.sandbox_id
      WHERE f.reviewed_at IS NULL OR f.flagged_at >= ${since.toISOString()}::timestamptz
      ORDER BY (f.reviewed_at IS NULL) DESC, f.flagged_at DESC LIMIT ${FLAGS_MAX}`) as unknown as Promise<any[]>,
    db.execute(sql`
      SELECT f.org_id, o.name AS org_name, count(*)::int AS n, count(DISTINCT f.repo)::int AS repos, max(f.failed_at) AS last
      FROM ${runnerSpawnFailures} f LEFT JOIN bauth_organization o ON o.id = f.org_id
      WHERE f.attempts = 0 AND f.reason LIKE 'refused:%' AND f.failed_at >= ${new Date(now - 86_400_000).toISOString()}::timestamptz
      GROUP BY 1, 2 ORDER BY n DESC LIMIT 50`) as unknown as Promise<any[]>,
  ]);
  return {
    flags: flags.map((f) => ({
      id: f.id, org_id: f.org_id, org_name: f.org_name, org_suspended: !!f.org_suspended, sandbox_id: f.sandbox_id,
      vm_state: f.vm_state ?? null, repo: f.repo, label: f.label, job_id: f.job_id == null ? null : String(f.job_id),
      kind: f.kind, detail: f.detail, flagged_at: iso(f.flagged_at), reviewed_at: iso(f.reviewed_at),
      reviewed_by: f.reviewed_by, resolution: f.resolution,
    })),
    fork_refusals: forks.map((r) => ({ org_id: r.org_id, org_name: r.org_name, refused: r.n, repos: r.repos, last_at: iso(r.last) })),
  };
}

export const RESOLUTIONS = ['confirmed', 'dismissed'] as const;

/** Close one open flag. Null when there is no such open flag. */
export async function reviewAbuseFlag(id: string, resolution: (typeof RESOLUTIONS)[number], by: string) {
  const [row] = await db.update(runnerAbuseFlags).set({ reviewedAt: new Date(), reviewedBy: by, resolution })
    .where(and(eq(runnerAbuseFlags.id, id), isNull(runnerAbuseFlags.reviewedAt)))
    .returning({ id: runnerAbuseFlags.id, orgId: runnerAbuseFlags.orgId, sandboxId: runnerAbuseFlags.sandboxId, kind: runnerAbuseFlags.kind });
  return row ?? null;
}

