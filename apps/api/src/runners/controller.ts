// Runners: the controller. Each queued runner_jobs row gets one runner VM
// (a sandbox running a single-use just-in-time runner), and each VM is
// removed once its job is done. A region-leader loop (server.ts): only the
// leader acts, and it checks leadership again before every step that
// changes anything outside its own rows.
//
// The tables are the truth. A pass reads them and acts; a wake from the
// webhook (runners/wake.ts) only brings the next pass forward, for the org it
// names. Every PASS_MS a pass covers every org. Passes never overlap: a wake
// during one runs another right after it.
//
// Demand and supply are counted per pool, the (scope, label) a queued job can
// get a runner from (runners/github.ts runnerScope): a personal account's
// repository registers its own runners, an organization's repositories all
// share the organization's. So a VM is started for a pool's longest-waiting
// repository and may run any of the pool's jobs.
//
// One pass, per org (one org's failure never stops the others):
//   1. bind     a job GitHub reports in progress or completed on one of our
//               runner names marks that VM busy with its job, whatever
//               repository the job is of
//   2. judge    each live VM against the rules of runners/vm.ts (its sandbox
//               gone, stuck booting, its job finished past the completion
//               grace, past a time limit, idle past its TTL), and against
//               whether run-job.sh still runs (every idle or busy VM not held
//               for a debug shell: a finished job's VM goes the moment
//               run-job.sh exits, and one whose job's completion we never
//               heard of goes when it does);
//               an idle VM in a pool with jobs waiting past QUEUE_LAG_MS is
//               asked about at GitHub, and is busy if GitHub says so; idle
//               VMs beyond their pool's queued jobs are surplus (a job
//               cancelled before pickup, or a repository switched off); a
//               failed job's VM on a repository with a debug hold is kept
//               until the hold ends (runners/debugShell.ts)
//   3. reap     what was judged, and finish reaps an earlier pass left
//   4. sweep    sandboxes carrying one of our runner names that are not the
//               live sandbox of its row (a create that answered after its
//               spawn gave up), and the sticky disk copies of VMs now gone
//               (runners/sticky.ts settleSticky)
//   5. demand   queued jobs per (repo, label) against VMs that can still take
//               one, within the org's cap and the process's spawn cap; a label
//               the org cannot run is recorded once per job instead
//   6. warm     with the room left, each pool's warm VMs (runners/warmPool.ts):
//               ready runners kept waiting ahead of demand for the orgs that
//               ask for them, while the hosts have free slots for them
//
// A spawn writes its row first, so every sandbox and every runner
// registration it makes is named by a row before it exists:
//
//   row (creating, a placeholder sandbox id, the runner's name fixed)
//   → the repository's sticky disk forked for it, if it has one (a lease;
//     a create that refuses the disk is made once more without it)
//   → sandbox create → the row takes the real sandbox id (booting)
//   → at once: wait for running (running_at) and mint the JIT config
//     (gh_runner_id) → start run-job.sh, its stdin the config (idle, ready_at)
//
// Any failure moves the row to reaping, which deregisters the runner (by id,
// else by name), deletes every sandbox carrying the runner's name, and ends
// the row failed. A crash between any two steps leaves a creating or booting
// row no spawn is working on: past START_GRACE_MS (at once, on a new
// leader) it is reaped the same way.
//
// A create the sandbox layer refuses for want of room (503, or 429) is paced,
// not failed: the row goes, the job stays queued, and the next pass tries
// again, with no spawn failure recorded and no cooldown.
//
// Alongside the passes, the leader runs the safety poll (runners/poll.ts)
// every SAFETY_POLL_MS, and every FOLLOWER_WAKE_MS looks for jobs another
// control-plane process recorded queued (a webhook delivery that landed on a
// follower), so their spawn waits a second, not a PASS_MS.
//
// Sandboxes are made and deleted through the real /v1/sandboxes route,
// in-process (internalRequest), as the org: quota, credits, placement,
// metering and audit stay the sandbox layer's. Every sandbox and GitHub call
// is bounded by a timeout.

import { randomBytes } from 'crypto';
import { and, desc, eq, gt, inArray, isNull, min, notInArray, sql, count } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { orgMaxRunners, orgSpecLimits, runnersOn } from '../config';
import { internalRequest } from '../compat/core/dispatch';
import type { AuthCtx } from '../auth';
import { GitHubError } from '../github/client';
import { runnerInstallations, runnerJobs, runnerRepos, runnerSpawnFailures, runnerVms, runnerWebhookDeliveries } from './schema';
import { LABEL_PREFIX, parseLabel, unavailable, type Label } from './labels';
import { deleteRunner, generateJitConfig, getInstallation, runnerByName, runnerScope, scopeKey, type JitConfig, type RunnerScope } from './github';
import { RUN_JOB, RUNNER_NAME_KEY, WORK_FOLDER, jitStdin, readyRunnerTemplates, runJobProcess, runnerPool, runnerPoolFallback, sandboxSpec, warmTemplateFor } from './image';
import {
  IDLE_TTL_MS, LIVE_STATES, MAX_SPAWNING, ORG_MAX_RUNNERS, QUEUE_LAG_MS, QUEUE_MAX_MS, RUNNING_TIMEOUT_MS, START_GRACE_MS, UNBOUND_STATES,
  cooldownMs, endState, isPendingId, nextOrgOfPass, pendingId, planSpawns, planWarm, runnerExit, sourcesOf, surplusOf, verdict, type Demand, type VmState, type WarmWant,
} from './vm';
import { activeRepos, hostRoom, roomBeingTaken, warmPoolConfig, warmWanted } from './warmPool';
import { onRunnerWake, type RunnerWake } from './wake';
import { sameRepo } from './jobs';
import { bindLease, dropLease, leaseFor, settleSticky, type Lease } from './sticky';
import { stickyVolumes } from './stickyVolumes';
import { held, holdUntil } from './debugShell';
import { SAFETY_POLL_MS, resetSafetyPoll, safetyPoll } from './poll';
import { liveApiRunners } from './apiRunners';
import { grantSpawns, resetSpawnRate, returnSpawn, spawnRoom } from './abuseResponse';
import { agentEnvFor } from './tests/service';
import { cacheSwitches } from './caches';
import { isOrgSuspended } from '../orgSuspension';
import { collectTrace, span, traceForSpawn } from './trace';
import { sandboxNotificationVersion, waitForSandboxEvent } from '../sandboxEvents';
import { dbWakeHealthy, onDbWake, publishDbWake } from '../dbWake';
import { capState, endCap, noteCap, resetCapState, seedCapState } from './capWatch';

/** How often a pass covers every org. */
export const PASS_MS = 10_000;
/** Sandbox calls: a create (it answers once the sandbox has an id, not when it runs), and any other call. */
const CREATE_TIMEOUT_MS = 60_000;
const CALL_TIMEOUT_MS = 30_000;
/** Asking the guest for its process list. */
const PROCS_TIMEOUT_MS = 10_000;
/** Reading the guest's start trace once run-job.sh has exited: in the pass, ahead of its org's next spawn, so short. */
const TRACE_TIMEOUT_MS = 2_000;
/** Attempts at minting a JIT config when GitHub fails in a way it may not repeat (5xx, 429, the network). */
const JIT_ATTEMPTS = 3;
/** Reaps and guest checks in flight at once, per org. */
const IO_CONCURRENCY = 8;
/** Label refusals recorded per org per pass, and orphan sandboxes deleted. */
const BATCH = 200;

type Vm = typeof runnerVms.$inferSelect;
/**
 * A repository of the org: the installation that grants it, the scope its
 * runners register in, and its sticky disk and debug hold settings.
 */
type Repo = {
  fullName: string; repoId: number | null; ownerId: number | null; installationId: number | null; enabled: boolean; scope: RunnerScope; stickyDisk: boolean; debugHoldMinutes: number;
};

// ── in-process state ───────────────────────────────────────────────────────
// None of it is truth; all of it is bounded. A fresh process (or a new
// leader) starts with it empty and loses nothing.

/** Spawns working in this process, by runner name: their rows are theirs, not the pass's. */
const spawning = new Map<string, Promise<void>>();
/** Rows whose reap is running in this process, by row key. */
const reapingHere = new Set<string>();
/** (org, pool)s whose last spawn failed: when the next may try. */
const cooldown = new Map<string, { until: number; failures: number }>();
/** (org, pool)s whose last warm spawn found no room in the pool: when the next may try. */
const warmPaused = new Map<string, number>();
/** How long a warm refill the sandbox layer had no room for waits before the next try. */
const WARM_PAUSE_MS = 60_000;
/** Start traces whose spawn was paced here: the next spawn that takes one records itself as the retry (runners/trace.ts). */
const pacedTraces = new Set<string>();
/** (org, repo, label)s a wake named since the last pass: their spawns say 'webhook'. */
const woken = new Set<string>();
const keyOf = (orgId: string, repo: string, label: string) => `${orgId}|${repo}|${label}`;
/** The runners one (scope, label) of an org shares: an organization's repositories all share one. */
const poolOf = (scope: RunnerScope, label: string) => `${scopeKey(scope)}|${label}`;
/** Where a VM's runner is registered: its repository's installation and scope (a repository gone from the org: personal scope, no installation). */
const placeOf = (vm: Vm, repos: Map<string, Repo>): Repo =>
  repoOfRow(repos, vm.repo, vm.repoId)
  ?? { fullName: vm.repo, repoId: vm.repoId, ownerId: null, installationId: null, enabled: false, scope: runnerScope(vm.repo, 'User'), stickyDisk: false, debugHoldMinutes: 0 };

const byIdIndex = new WeakMap<Map<string, Repo>, Map<number, Repo>>();
/**
 * The org's repository a row (a VM, a job) recorded as (`name`, `id`) is: by
 * GitHub's id when the row has one, so a VM or job of a repository renamed
 * since keeps its repository, and one of a repository that had the name
 * before is not the new holder's. By name only where either side has no id.
 */
function repoOfRow(repos: Map<string, Repo>, name: string, id: number | null | undefined): Repo | undefined {
  let byId = byIdIndex.get(repos);
  if (!byId) {
    byId = new Map();
    for (const r of repos.values()) if (r.repoId !== null) byId.set(r.repoId, r);
    byIdIndex.set(repos, byId);
  }
  if (id != null) {
    const hit = byId.get(Number(id));
    if (hit) return hit;
  }
  const r = repos.get(name);
  return r && (id == null || r.repoId === null) ? r : undefined;
}

let isLeader: () => boolean = () => false;
const leading = () => isLeader();
class LostLeadership extends Error { constructor() { super('this process is no longer the region leader'); } }
const stillLeader = () => { if (!leading()) throw new LostLeadership(); };

// ── state writes ───────────────────────────────────────────────────────────
// Every change of runner_vms.state is one of these: the UPDATE only matches
// rows in a state that may move to `to` (runners/vm.ts MOVES).

async function move(key: string, to: VmState, set: Partial<typeof runnerVms.$inferInsert> = {}): Promise<boolean> {
  const rows = await db.update(runnerVms).set({ ...set, state: to })
    .where(and(eq(runnerVms.sandboxId, key), inArray(runnerVms.state, sourcesOf(to))))
    .returning({ key: runnerVms.sandboxId });
  return rows.length > 0;
}

// ── sandbox calls ──────────────────────────────────────────────────────────

/** The org itself, for its owner: never an operator's powers. */
const orgAuth = (orgId: string): AuthCtx => ({ orgId, apiKeyId: null, role: 'org', orgRole: 'owner', scopes: ['*'] });

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { t = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms); });
  return Promise.race([p, timeout]).finally(() => clearTimeout(t));
}

const sbx = (orgId: string, method: string, path: string, body?: unknown, ms = CALL_TIMEOUT_MS) =>
  withTimeout(internalRequest<any>(orgAuth(orgId), method, path, body), ms, `sandbox ${method} ${path.split('/').slice(0, 3).join('/')}`);

const answerOf = (r: { status: number; body: any }) => `${r.status}${r.body?.code ? ` ${r.body.code}` : ''}: ${r.body?.error ?? 'no detail'}`;

/** Every live sandbox of the org that is this VM's: its own, and any carrying its runner's name. */
async function sandboxesOf(vm: Vm): Promise<string[]> {
  const mine = sql`${sandboxes.metadata} ->> ${RUNNER_NAME_KEY} = ${vm.runnerName}`;
  const rows = await db.select({ id: sandboxes.id }).from(sandboxes).where(and(
    eq(sandboxes.orgId, vm.orgId), isNull(sandboxes.deletedAt),
    isPendingId(vm.sandboxId) ? mine : sql`(${sandboxes.id} = ${vm.sandboxId} OR ${mine})`,
  ));
  return rows.map((r) => r.id);
}

/** Delete them through the sandbox route. True once none is left (one already gone counts). */
async function deleteSandboxes(orgId: string, ids: string[]): Promise<boolean> {
  let ok = true;
  for (const id of ids) {
    try {
      // DESTROY(runner-vm-delete): UNSAFE through sweepOrphans (runner_name is not reserved); see destruction.ts.
      const r = await sbx(orgId, 'DELETE', `/${id}`);
      if (r.status >= 400 && r.status !== 404) { ok = false; console.warn(`[runners] delete ${id} refused: ${answerOf(r)}`); }
    } catch (e: any) { ok = false; console.warn(`[runners] delete ${id}: ${e?.message ?? e}`); }
  }
  return ok;
}

/**
 * The longest the wait for 'running' goes without reading the row. The host's
 * completion is committed by the process its poll is held on, which then
 * calls notifySandbox (api/hosts.ts): in that process the wait wakes at once.
 * This re-read is for a completion committed elsewhere (the other blue-green
 * colour, a second control plane) and for a sandbox that went without a
 * notification (deleted, reconciled). No event crosses processes, so there
 * it is the only wake: kept at the old poll's 500 ms (sandboxEvents.ts
 * SANDBOX_STATE_BACKSTOP_MS), so a completion that lands on the other colour
 * during a deploy waits no longer than before. A boot takes about one read.
 */
export const RUNNING_BACKSTOP_MS = 500;

/**
 * Wait for the sandbox to be 'running'. Woken by the in-process sandbox event
 * the completion handler fires after its commit; reads the row on each wake
 * and every `backstopMs` without one, so a lost event costs one backstop
 * interval, never the spawn.
 */
export async function waitRunning(sandboxId: string, stop: Stop, backstopMs = RUNNING_BACKSTOP_MS): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    if (stop.why) throw new Error(`stopped waiting for the sandbox: ${stop.why}`);
    // Taken before the read: a notification that lands while the read is in
    // flight changes it, and the loop reads again instead of waiting.
    const seen = sandboxNotificationVersion(sandboxId);
    const [s] = await db.select({ state: sandboxes.state, deletedAt: sandboxes.deletedAt }).from(sandboxes)
      .where(eq(sandboxes.id, sandboxId)).limit(1);
    if (!s || s.deletedAt || s.state === 'deleted') throw new Error('the sandbox was deleted before it ran');
    if (s.state === 'running') return;
    if (s.state === 'failed-start') throw new Error('the sandbox failed to start');
    const waited = Date.now() - t0;
    if (waited > RUNNING_TIMEOUT_MS) throw new Error(`the sandbox was still ${s.state} after ${RUNNING_TIMEOUT_MS / 1000}s`);
    if (stop.why) continue;
    if (sandboxNotificationVersion(sandboxId) !== seen) continue;
    // Parked until the sandbox's event, the backstop, or a stop (stop.wake).
    await new Promise<void>((resolve) => {
      stop.wake = resolve;
      void waitForSandboxEvent(sandboxId, Math.min(backstopMs, Math.max(1, RUNNING_TIMEOUT_MS - waited + 1))).then(() => resolve());
    });
    stop.wake = undefined;
  }
}

/** What stops a waitRunning: `why` set, then `wake` called so a parked wait sees it now. */
type Stop = { why?: string; wake?: () => void };

/** Why run-job.sh is not running in this VM, or null when it runs (or the guest cannot say). */
async function runnerStopped(vm: Vm): Promise<string | null> {
  try {
    const r = await sbx(vm.orgId, 'GET', `/${vm.sandboxId}/processes`, undefined, PROCS_TIMEOUT_MS);
    if (r.status >= 400 || !Array.isArray(r.body?.procs)) return null;
    return runnerExit(r.body.procs, RUN_JOB);
  } catch { return null; }
}

// ── GitHub ─────────────────────────────────────────────────────────────────

const transient = (e: unknown) => e instanceof GitHubError ? e.status === 429 || e.status >= 500 : !(e instanceof Error && e.message.startsWith('GitHub answered'));

async function mintJit(installationId: number, scope: RunnerScope, vm: Vm, onAttempt: (n: number) => void): Promise<JitConfig> {
  let relooked = false;
  for (let attempt = 1; ; attempt++) {
    onAttempt(attempt);
    try { return await generateJitConfig(installationId, scope, vm.runnerName, vm.label, WORK_FOLDER); }
    catch (e) {
      // An organization that answers 404 may have been renamed (a rename
      // whose webhook we missed): once, under the installation's login now.
      if (!relooked && scope.kind === 'org' && e instanceof GitHubError && e.status === 404) {
        relooked = true;
        const login = await currentLogin(installationId).catch(() => null);
        if (login && login.toLowerCase() !== scope.owner.toLowerCase()) { scope = { kind: 'org', owner: login }; continue; }
      }
      if (!transient(e) || attempt >= JIT_ATTEMPTS) throw e;
      await Bun.sleep(1000 * 2 ** (attempt - 1));
    }
  }
}

/** The installation's account login as GitHub has it now, stored for the next pass; null when GitHub does not say. */
async function currentLogin(installationId: number): Promise<string | null> {
  const login = (await getInstallation(installationId))?.account?.login;
  if (typeof login !== 'string' || !login) return null;
  await db.update(runnerInstallations).set({ accountLogin: login }).where(eq(runnerInstallations.installationId, installationId));
  console.log(`[runners] installation ${installationId}: registering under ${login}, its account's login now`);
  return login;
}

/**
 * Remove the VM's runner registration. 'gone': there is none now (removed,
 * never made, or GitHub will not let us ask: the installation is suspended or
 * gone, and an offline runner can take no job). 'busy': GitHub refused, the
 * runner is running a job. 'retry': GitHub could not answer; ask again later.
 */
async function deregister(place: Repo, vm: Vm): Promise<'gone' | 'busy' | 'retry'> {
  const { installationId, scope } = place;
  if (installationId === null || isPendingId(vm.sandboxId)) return 'gone';
  try {
    const id = vm.ghRunnerId ?? (await runnerByName(installationId, scope, vm.runnerName))?.id ?? null;
    if (id !== null) await deleteRunner(installationId, scope, id);
    return 'gone';
  } catch (e) {
    if (e instanceof GitHubError && e.status === 422) return 'busy';
    if (e instanceof GitHubError && [401, 403, 404].includes(e.status)) return 'gone';
    console.warn(`[runners] deregister ${vm.runnerName}: ${(e as Error)?.message ?? e}`);
    return 'retry';
  }
}

// ── reaping ────────────────────────────────────────────────────────────────

/**
 * Take a live VM down for `reason`. An idle one is deregistered before it is
 * claimed, so GitHub cannot hand it a job while it goes; if GitHub says it
 * just took one, it stays. True when the VM is gone and its row closed.
 */
async function reap(vm: Vm, reason: string, repos: Map<string, Repo>): Promise<boolean> {
  if (vm.state === 'idle') {
    const d = await deregister(placeOf(vm, repos), vm);
    // GitHub just gave it a job (of any repository its scope serves): it is busy, not going.
    if (d === 'busy') await markBusy(vm);
    if (d !== 'gone') return false;
  }
  if (!await move(vm.sandboxId, 'reaping', { reason })) return false;
  return finishReap({ ...vm, state: 'reaping', reason }, repos);
}

/**
 * The reap of a row in 'reaping': deregister, delete its sandboxes, close the
 * row. Each step is safe to repeat; one that fails leaves the row reaping for
 * the next pass. A runner GitHub says is busy is not waited for: the VM goes
 * anyway, and its registration with it once the job ends.
 */
async function finishReap(vm: Vm, repos: Map<string, Repo>): Promise<boolean> {
  if (reapingHere.has(vm.sandboxId)) return false;
  reapingHere.add(vm.sandboxId);
  try {
    if (await deregister(placeOf(vm, repos), vm) === 'retry') return false;
    if (!await deleteSandboxes(vm.orgId, await sandboxesOf(vm))) return false;
    const reason = vm.reason ?? 'reaped';
    const closed = await move(vm.sandboxId, endState(reason), { finishedAt: new Date() });
    if (closed) console.log(`[runners] ${vm.runnerName} (${vm.repo} ${vm.label}) gone: ${reason}`);
    return closed;
  } finally {
    reapingHere.delete(vm.sandboxId);
  }
}

// ── spawning ───────────────────────────────────────────────────────────────

/** Write the row, then start the spawn in the background. */
async function startSpawn(orgId: string, repo: Repo, l: Label, tpl: SpawnTemplate, decidedAt: Date, warm = false): Promise<void> {
  const runnerName = `${LABEL_PREFIX}-${randomBytes(8).toString('hex')}`;
  const why = warm ? 'warm' : woken.has(keyOf(orgId, repo.fullName, l.label)) ? 'webhook' : 'pass';
  // A warm VM is for no queued job: it takes no job's start trace.
  const trace = warm ? null : traceForSpawn(orgId, repo, l.label);
  const [vm] = await db.insert(runnerVms).values({
    sandboxId: pendingId(runnerName), orgId, repo: repo.fullName, repoId: repo.repoId, label: l.label, runnerName, state: 'creating',
    decidedAt, createRequestedAt: new Date(), spawnWhy: why, ...(trace ? { traceId: trace } : {}),
  }).returning();
  // The pass that decided it (its start), and the row: the first of this VM's start trace (runners/trace.ts).
  // A trace whose earlier spawn was paced keeps that one's spans; this one is its retry.
  const retry = vm!.traceId ? pacedTraces.has(vm!.traceId) : false;
  if (retry) pacedTraces.delete(vm!.traceId!);
  span(vm!.traceId, retry ? 'spawn.retry.pass' : 'controller.pass', decidedAt, { orgId, attrs: { why } });
  span(vm!.traceId, retry ? 'spawn.retry' : 'spawn.row', vm!.createRequestedAt, { orgId, attrs: { runner: runnerName } });
  const p = spawn(vm!, l, tpl, repo).finally(() => spawning.delete(runnerName));
  spawning.set(runnerName, p);
}

/** The template a spawn boots, and the disk it adds to the label's (a warm template's store and images). */
type SpawnTemplate = { templateId: string; extraDiskGb: number };

async function spawn(row: Vm, l: Label, tpl: SpawnTemplate, repo: Repo): Promise<void> {
  let vm = row;
  let step = 'create';
  let attempts = 1;
  let sandboxId: string | null = null;
  let lease: Lease | null = null;
  try {
    stillLeader();
    // The repository's sticky disk, as this VM's own fork (null: none, or none now). Only for a runner
    // that registers at the repository: leaseFor reads the setting again, and a VM of this pass that
    // registers at the organization starts without the disk when the setting was switched on meanwhile.
    lease = repo.scope.kind === 'repo'
      ? await leaseFor(vm.orgId, { fullName: vm.repo, repoId: vm.repoId ?? repo.repoId }, vm.runnerName, stickyVolumes) : null;
    const create = (vols: Lease['volumes'] | null) =>
      sbx(vm.orgId, 'POST', '/', sandboxSpec(tpl.templateId, l, vm.runnerName, vm.repo, runnerPool(vm.orgId), vols, tpl.extraDiskGb,
        vm.spawnWhy === 'warm' ? 'none' : runnerPoolFallback()), CREATE_TIMEOUT_MS);
    let res = await create(lease?.volumes ?? null);
    if (lease && refusedTheDisk(res)) {
      // The job gets a runner whatever happens to its disk: once more, without it.
      console.warn(`[runners] ${vm.runnerName}: the create refused the sticky disk (${answerOf(res)}); starting it without one`);
      await dropLease(vm.orgId, lease.leaseId, `the sandbox create refused the disk: ${answerOf(res)}`);
      lease = null;
      res = await create(null);
    }
    // 402: no credits. A job's spawn records it as the job's failure; a refill is for no job, and waits.
    if (PACED.has(res.status) || (res.status === 402 && vm.spawnWhy === 'warm')) throw new Paced(answerOf(res));
    sandboxId = typeof res.body?.id === 'string' ? res.body.id : null;
    if (res.status >= 400 || !sandboxId) throw new Error(`the sandbox create answered ${answerOf(res)}`);
    span(vm.traceId, 'sandbox.create.answered', Date.now(), { orgId: vm.orgId, attrs: { sandbox: sandboxId } });
    pacingOver(vm.orgId);
    if (!await move(vm.sandboxId, 'booting', { sandboxId })) throw new Error('the runner was reaped while its sandbox was being made');
    vm = { ...vm, sandboxId, state: 'booting' };
    const id = sandboxId;
    if (lease) await bindLease(vm.orgId, lease.leaseId, id);

    // The sandbox boots while the runner is registered: the JIT runner stays
    // offline (so GitHub gives it no job) until run-job.sh starts it.
    step = 'register';
    if (repo.installationId === null) throw new Error(`${vm.repo} is no longer granted to a linked installation`);
    const stop: Stop = {};
    const booted = waitRunning(id, stop).then(() => {
      const at = new Date();
      span(vm.traceId, 'sandbox.running.seen', at, { orgId: vm.orgId });
      return db.update(runnerVms).set({ runningAt: at }).where(eq(runnerVms.sandboxId, id));
    });
    const minted = (async () => {
      stillLeader();
      const jit = await mintJit(repo.installationId!, repo.scope, vm, (n) => { attempts = n; });
      span(vm.traceId, 'jit.minted', Date.now(), { orgId: vm.orgId, attrs: { attempts } });
      vm = { ...vm, ghRunnerId: jit.runner.id };
      // Known at once, so any failure after this deregisters it by id.
      await db.update(runnerVms).set({ ghRunnerId: jit.runner.id }).where(eq(runnerVms.sandboxId, id));
      return jit;
    })();
    let jit: JitConfig;
    try {
      [, jit] = await Promise.all([booted, minted]);
    } catch (e) {
      // Whichever failed first, the other settles before the cleanup, so a
      // registration still being minted is known (and deleted) by then.
      stop.why = String((e as Error)?.message ?? e).slice(0, 100);
      stop.wake?.();
      const [b, m] = await Promise.allSettled([booted, minted]);
      step = m.status === 'rejected' && m.reason === e ? 'register' : b.status === 'rejected' && b.reason === e ? 'boot' : step;
      throw e;
    }

    step = 'start';
    attempts = 1;
    stillLeader();
    // Test analytics: an upload token for this VM, sent after the JIT config
    // (run-job.sh writes it to /opt/platinum/agent.env). None when the org has
    // collection off or the deployment hands out none; never fails the spawn.
    const agentEnv = await agentEnvFor({ orgId: vm.orgId, repo: vm.repo, sandboxId: id, runnerName: vm.runnerName });
    // The caches beside actions/cache this VM uses (runners/caches.ts), on
    // the same stdin: run-job.sh keeps them for itself, never the job's.
    // A failure to decide is no caches, never a failed spawn.
    const caches = await cacheSwitches({ orgId: vm.orgId, repoId: vm.repoId ?? repo.repoId, ownerId: repo.ownerId, repoOnly: repo.scope.kind === 'repo', sandboxId: id })
      .catch((e) => { console.warn(`[runners] ${vm.runnerName}: cache switches not decided (${String(e?.message ?? e).slice(0, 200)}); none`); return {}; });
    // Not retried: a second start is a second runner process.
    const proc = await sbx(vm.orgId, 'POST', `/${id}/processes`, runJobProcess);
    const handle = proc.body?.handle;
    if (proc.status >= 400 || typeof handle !== 'string') throw new Error(`starting ${RUN_JOB} answered ${answerOf(proc)}`);
    span(vm.traceId, 'runjob.started', Date.now(), { orgId: vm.orgId });
    const fed = await sbx(vm.orgId, 'POST', `/${id}/processes/${encodeURIComponent(handle)}/stdin`, jitStdin(jit.encoded_jit_config, { ...agentEnv, ...caches }));
    if (fed.status >= 400) throw new Error(`writing the JIT config to ${RUN_JOB} answered ${answerOf(fed)}`);
    // Bound to a job already (one fast enough to beat this write): it stays busy.
    const readyAt = new Date();
    span(vm.traceId, 'runjob.fed', readyAt, { orgId: vm.orgId });
    await db.update(runnerVms).set({ readyAt }).where(eq(runnerVms.sandboxId, id));
    await move(id, 'idle');
    cooldown.delete(`${vm.orgId}|${poolOf(repo.scope, vm.label)}`);
  } catch (e) {
    if (e instanceof Paced) {
      await pace(vm, e.message, poolOf(repo.scope, vm.label)).catch((err) => console.warn(`[runners] pacing ${vm.runnerName}: ${err?.message ?? err}`));
      if (lease) await dropLease(vm.orgId, lease.leaseId, `the sandbox create was paced: ${e.message}`).catch(() => {});
      return;
    }
    const reason = `${step}: ${String((e as Error)?.message ?? e).slice(0, 300)}`;
    await failSpawn(vm, sandboxId, attempts, reason, repo).catch((err) => console.warn(`[runners] spawn cleanup ${vm.runnerName}: ${err?.message ?? err}`));
    // The fork goes now rather than at the lease's stale timeout (the sweep deletes it once unmounted).
    if (lease) await dropLease(vm.orgId, lease.leaseId, `spawn failed: ${reason}`).catch((err) => console.warn(`[runners] dropping the sticky disk lease of ${vm.runnerName}: ${err?.message ?? err}`));
  }
}

/** Sandbox create refusals that a create asking for a volume can get and one without it may not: a volume code, or no capacity. */
const DISK_REFUSALS = new Set(['template_lacks_volume_support', 'quota_exceeded']);
const refusedTheDisk = (r: { status: number; body: any }) => r.status === 503 || (r.status >= 400 && DISK_REFUSALS.has(r.body?.code));

/** Create answers that mean "no room right now", not "this cannot run": the spawn is paced. */
const PACED = new Set([429, 503]);
class Paced extends Error {}

/**
 * The sandbox layer had no room: no sandbox exists and no runner is
 * registered (the create comes before both), so the row goes and the job,
 * still queued, is the next pass's demand. Nothing is recorded as a failure
 * and the pool does not cool down.
 */
async function pace(vm: Vm, answer: string, pool: string): Promise<void> {
  // A warm refill with no room waits a while: no job is queued for it, so no retry is either.
  if (vm.spawnWhy === 'warm') {
    warmPaused.set(`${vm.orgId}|${pool}`, Date.now() + WARM_PAUSE_MS);
    await db.delete(runnerVms).where(and(eq(runnerVms.sandboxId, vm.sandboxId), eq(runnerVms.state, 'creating')));
    returnSpawn(vm.orgId);
    return;
  }
  span(vm.traceId, 'spawn.paced', Date.now(), { orgId: vm.orgId, attrs: { answer: answer.slice(0, 200) } });
  if (vm.traceId) { pacedTraces.add(vm.traceId); if (pacedTraces.size > 1_000) pacedTraces.delete(pacedTraces.values().next().value!); }
  await db.delete(runnerVms).where(and(eq(runnerVms.sandboxId, vm.sandboxId), eq(runnerVms.state, 'creating')));
  // It started nothing: its grant of the spawn rate goes back (abuseResponse.ts).
  returnSpawn(vm.orgId);
  const ms = retryPaced(vm.orgId);
  console.log(`[runners] spawn of ${vm.runnerName} (${vm.repo} ${vm.label}) paced, tried again within ${ms / 1000}s: ${answer}`);
}

// ── paced orgs ─────────────────────────────────────────────────────────────
// A paced spawn's job is still queued, so any pass of its org tries again.
// Rather than wait for the next full pass (PASS_MS), the org gets a pass of
// its own PACED_RETRY_MS after the pace, doubling for each pace in a row up
// to PACED_RETRY_MAX_MS. A create that goes through ends it. The room it
// waits for is usually one of the org's own VMs ending, which only a pass
// sees (run-job.sh's exit, runnerStopped); that pass reaps it before its own
// demand step, so a reap needs no wake of its own.

/** The first retry after a paced spawn. */
export const PACED_RETRY_MS = 1_000;
/** The longest gap between retries while the org stays paced: half a full pass. */
export const PACED_RETRY_MAX_MS = PASS_MS / 2;
/** The gap before the retry after `n` paces in a row (n >= 0). */
export const pacedRetryGap = (n: number): number => Math.min(PACED_RETRY_MAX_MS, PACED_RETRY_MS * 2 ** Math.min(n, 10));
/** Orgs whose last spawn was paced: paces in a row, when the retry runs, its timer. */
const pacedOrgs = new Map<string, { n: number; due: number; timer: ReturnType<typeof setTimeout> | null }>();

/** Schedule the org's retry (one at a time). Returns how soon it runs, in ms. */
function retryPaced(orgId: string): number {
  const now = Date.now();
  const p = pacedOrgs.get(orgId) ?? { n: 0, due: 0, timer: null };
  pacedOrgs.set(orgId, p);
  if (p.timer) return Math.max(0, p.due - now);
  const ms = pacedRetryGap(p.n);
  p.n++;
  p.due = now + ms;
  p.timer = setTimeout(() => { p.timer = null; wokenOrgs.add(orgId); kick(); }, ms);
  p.timer.unref?.();
  return ms;
}

/** A create of the org's went through: no retry pending. */
function pacingOver(orgId: string): void {
  const p = pacedOrgs.get(orgId);
  if (!p) return;
  if (p.timer) clearTimeout(p.timer);
  pacedOrgs.delete(orgId);
}

/** Record the failure, cool the (repo, label) down, and reap whatever the spawn made. */
async function failSpawn(vm: Vm, sandboxId: string | null, attempts: number, reason: string, repo: Repo): Promise<void> {
  const k = `${vm.orgId}|${poolOf(repo.scope, vm.label)}`;
  const failures = (cooldown.get(k)?.failures ?? 0) + 1;
  cooldown.set(k, { until: Date.now() + cooldownMs(failures), failures });
  console.warn(`[runners] spawn of ${vm.runnerName} (${vm.repo} ${vm.label}) failed: ${reason}`);
  // The record is for people; the cleanup below runs whether or not it could be written.
  await db.insert(runnerSpawnFailures).values({
    id: `rsf_${ulid()}`, orgId: vm.orgId, repo: vm.repo, repoId: vm.repoId, label: vm.label, sandboxId, attempts, reason,
  }).catch((e) => console.warn(`[runners] recording the spawn failure of ${vm.runnerName}: ${e?.message ?? e}`));
  await move(vm.sandboxId, 'reaping', { reason: `spawn failed: ${reason}`.slice(0, 500) });
  const [row] = await db.select().from(runnerVms).where(and(eq(runnerVms.orgId, vm.orgId), eq(runnerVms.runnerName, vm.runnerName))).limit(1);
  const repos = new Map([[repo.fullName, repo]]);
  if (row?.state === 'reaping') await finishReap(row, repos);
  // Closed by someone else first (a new leader): what this spawn made after that is still its own to remove.
  else if (sandboxId) await deleteSandboxes(vm.orgId, [sandboxId]);
}

// ── one org ────────────────────────────────────────────────────────────────

async function orgRepos(orgId: string): Promise<Map<string, Repo>> {
  const rows = await db.select({
    fullName: runnerRepos.fullName, repoId: runnerRepos.repoId, installationId: runnerRepos.installationId, enabled: runnerRepos.enabled,
    ownerType: runnerRepos.ownerType, suspendedAt: runnerInstallations.suspendedAt, login: runnerInstallations.accountLogin,
    stickyDisk: runnerRepos.stickyDisk, debugHoldMinutes: runnerRepos.debugHoldMinutes, ownerId: runnerRepos.ownerId,
  })
    .from(runnerRepos).leftJoin(runnerInstallations, eq(runnerInstallations.installationId, runnerRepos.installationId))
    .where(eq(runnerRepos.orgId, orgId));
  return new Map(rows.map((r) => [r.fullName, {
    fullName: r.fullName, repoId: r.repoId, ownerId: r.ownerId, installationId: r.installationId, enabled: r.enabled && r.installationId !== null && !r.suspendedAt,
    // A repository with a sticky disk registers its runners at itself even in
    // an organization: an organization's runner takes any of its repositories'
    // jobs, and another repository's job must not run with this one's disk.
    // An organization's under its installation's login: renamed on GitHub, it answers only to the new one.
    scope: runnerScope(r.fullName, r.stickyDisk ? 'User' : r.ownerType, r.login),
    stickyDisk: r.stickyDisk, debugHoldMinutes: r.debugHoldMinutes,
  }]));
}

/**
 * A job GitHub reports in progress or completed on one of our runners: that
 * VM is busy with it. By runner name alone, whatever repository the job is
 * of: an organization's runner takes any of its repositories' jobs, and a VM
 * already seen busy with a job not yet recorded takes the job once it is.
 */
async function bindJobs(orgId: string): Promise<void> {
  const from = sql.join([...sourcesOf('busy'), 'busy'].map((s) => sql`${s}`), sql`, `);
  await db.execute(sql`
    UPDATE ${runnerVms} AS v SET state = 'busy', job_id = j.id, busy_at = COALESCE(v.busy_at, j.started_at, now())
    FROM ${runnerJobs} AS j
    WHERE v.org_id = ${orgId} AND v.state IN (${from}) AND v.job_id IS NULL
      AND j.org_id = v.org_id AND j.runner_name = v.runner_name AND j.status IN ('in_progress', 'completed')`);
}

/** GitHub says the VM's runner is running a job we have no record of (one of a repository the org does not serve): busy, job unknown. */
async function markBusy(vm: Vm): Promise<void> {
  if (await move(vm.sandboxId, 'busy', { busyAt: new Date() })) console.log(`[runners] ${vm.runnerName} took a job not recorded here: busy`);
}

/** Whether GitHub has given the VM's runner a job; null when it cannot say. */
async function busyAtGitHub(vm: Vm, place: Repo): Promise<boolean | null> {
  if (place.installationId === null) return null;
  try { return (await runnerByName(place.installationId, place.scope, vm.runnerName))?.busy === true; }
  catch { return null; }
}

/**
 * Queued jobs per (repo, label) of the org's enabled repositories, young
 * enough to still be waiting. A job counts for its repository's row by
 * GitHub's id (jobs.ts sameRepo), under that row's name.
 */
async function queuedDemand(orgId: string, enabled: string[], now: number) {
  if (!enabled.length) return [];
  return db.select({ repo: runnerRepos.fullName, label: runnerJobs.label, n: count(), oldest: min(runnerJobs.createdAt) })
    .from(runnerJobs).innerJoin(runnerRepos, and(eq(runnerRepos.orgId, runnerJobs.orgId), sameRepo(runnerJobs))).where(and(
      eq(runnerJobs.orgId, orgId), eq(runnerJobs.status, 'queued'), inArray(runnerRepos.fullName, enabled),
      gt(runnerJobs.createdAt, new Date(now - QUEUE_MAX_MS)),
    )).groupBy(runnerRepos.fullName, runnerJobs.label);
}

/** Record, once per job, why the org's queued jobs of these labels get no machine. */
async function recordRefusals(orgId: string, enabled: string[], refused: Map<string, string>, now: number): Promise<void> {
  if (!refused.size || !enabled.length) return;
  const jobs = await db.select({
    id: runnerJobs.id, repo: runnerRepos.fullName, repoId: sql<number | null>`COALESCE(${runnerJobs.repoId}, ${runnerRepos.repoId})`.mapWith(Number),
    label: runnerJobs.label,
  }).from(runnerJobs).innerJoin(runnerRepos, and(eq(runnerRepos.orgId, runnerJobs.orgId), sameRepo(runnerJobs))).where(and(
    eq(runnerJobs.orgId, orgId), eq(runnerJobs.status, 'queued'), inArray(runnerRepos.fullName, enabled),
    inArray(runnerJobs.label, [...refused.keys()]), gt(runnerJobs.createdAt, new Date(now - QUEUE_MAX_MS)),
    sql`NOT EXISTS (SELECT 1 FROM ${runnerSpawnFailures} f WHERE f.org_id = ${runnerJobs.orgId} AND f.job_id = ${runnerJobs.id})`,
  )).limit(BATCH);
  if (!jobs.length) return;
  await db.insert(runnerSpawnFailures).values(jobs.map((j) => ({
    id: `rsf_${ulid()}`, orgId, repo: j.repo, repoId: j.repoId, label: j.label, attempts: 0, reason: refused.get(j.label)!, jobId: j.id,
  })));
}

/**
 * sweepOrphans' read: the org's live sandboxes carrying a runner name of one of its rows, that are
 * not the live sandbox of a row. The name check probes runner_vms_org_runner_name_idx
 * (migrations/2026-12-10-runner-vms-runner-name-index.sql) once per sandbox. Before it, every pass
 * hashed all of the org's runner_vms rows to answer it: prod EU 2026-12-10, 78.7k rows (every VM the
 * org ever ran; 5 live), 3,021 buffers and 73 ms per pass, ~100 passes a minute.
 */
export function orphanSandboxesQuery(orgId: string, now = Date.now()) {
  const name = sql`${sandboxes.metadata} ->> ${RUNNER_NAME_KEY}`;
  const live = sql.join(LIVE_STATES.map((s) => sql`${s}`), sql`, `);
  return db.select({ id: sandboxes.id, name: sql<string>`${name}` }).from(sandboxes).where(and(
    eq(sandboxes.orgId, orgId), isNull(sandboxes.deletedAt), sql`${name} IS NOT NULL`,
    sql`${sandboxes.createdAt} < ${new Date(now - START_GRACE_MS).toISOString()}::timestamptz`,
    sql`EXISTS (SELECT 1 FROM ${runnerVms} v WHERE v.org_id = ${orgId} AND v.runner_name = ${name})`,
    sql`NOT EXISTS (SELECT 1 FROM ${runnerVms} v WHERE v.sandbox_id = ${sandboxes.id} AND v.state IN (${live}))`,
  )).limit(BATCH);
}

/** Sandboxes carrying one of the org's runner names that are not the live sandbox of its row. */
async function sweepOrphans(orgId: string): Promise<void> {
  const rows = await orphanSandboxesQuery(orgId);
  for (const r of rows) {
    if (spawning.has(r.name)) continue;
    if (await deleteSandboxes(orgId, [r.id])) console.log(`[runners] orphan sandbox ${r.id} (${r.name}) deleted`);
  }
}

async function eachLimit<T>(items: T[], limit: number, fn: (t: T) => Promise<unknown>): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const item = items[i++]!;
      try { await fn(item); } catch (e: any) { console.warn(`[runners] ${e?.message ?? e}`); }
    }
  }));
}

async function passOrg(orgId: string, templatesReady: Map<string, string>, now: number): Promise<void> {
  const repos = await orgRepos(orgId);
  await bindJobs(orgId);
  const rows = await db.select({
    vm: runnerVms, sandbox: sandboxes.state, sandboxDeleted: sandboxes.deletedAt,
    job: runnerJobs.status, jobRepo: runnerJobs.repo, jobRepoId: runnerJobs.repoId, conclusion: runnerJobs.conclusion, completedAt: runnerJobs.completedAt,
  })
    .from(runnerVms)
    .leftJoin(sandboxes, eq(sandboxes.id, runnerVms.sandboxId))
    .leftJoin(runnerJobs, and(eq(runnerJobs.orgId, runnerVms.orgId), eq(runnerJobs.id, runnerVms.jobId)))
    .where(and(eq(runnerVms.orgId, orgId), inArray(runnerVms.state, LIVE_STATES)))
    .orderBy(desc(runnerVms.createdAt));
  // Demand and supply are counted per pool: the (scope, label) whose runners a
  // queued job can get. A personal account's repository is its own scope; an
  // organization's repositories share one.
  const poolOfVm = (vm: Vm) => poolOf(placeOf(vm, repos).scope, vm.label);
  // runners.enabled off: no repository has demand, so nothing new starts; VMs
  // already running finish their jobs and are reaped as usual.
  const enabled = runnersOn() ? [...repos.values()].filter((r) => r.enabled) : [];
  const queued = await queuedDemand(orgId, enabled.map((r) => r.fullName), now);
  const pools = new Map<string, { label: string; n: number; oldest: number; waiting: Array<{ repo: string; n: number; oldest: number }> }>();
  for (const q of queued) {
    const k = poolOf(repos.get(q.repo)!.scope, q.label);
    const oldest = q.oldest?.getTime() ?? now;
    const p = pools.get(k) ?? { label: q.label, n: 0, oldest, waiting: [] };
    p.n += q.n;
    p.oldest = Math.min(p.oldest, oldest);
    p.waiting.push({ repo: q.repo, n: q.n, oldest });
    pools.set(k, p);
  }
  // The warm pool (runners/warmPool.ts): the pools of the org's listed labels
  // that ran a job lately keep `want` unbound VMs on top of their queued
  // jobs, started for the pool's most recently active repository.
  const warmCfg = warmPoolConfig();
  const wanted = enabled.length ? warmWanted(orgId, warmCfg) : new Map<string, number>();
  const warmPools = new Map<string, { label: string; want: number; repo: string }>();
  if (wanted.size) {
    const active = await activeRepos(orgId, [...wanted.keys()], enabled.map((r) => r.fullName), new Date(now - warmCfg.activeMinutes * 60_000));
    for (const a of active) {
      const r = repos.get(a.repo);
      if (!r?.enabled) continue;
      const k = poolOf(r.scope, a.label);
      if (!warmPools.has(k)) warmPools.set(k, { label: a.label, want: wanted.get(a.label) ?? 0, repo: a.repo });
    }
  }
  const warmOf = (k: string) => warmPools.get(k)?.want ?? 0;
  const idleTtlOf = (vm: Vm) => (warmPools.has(poolOfVm(vm)) ? warmCfg.idleMinutes * 60_000 : IDLE_TTL_MS);

  /**
   * The repositories the next `n` spawns of a pool are for (their rows'
   * repo): its waiting jobs' repositories, the longest-waiting first, past
   * the `covered` jobs its unbound VMs already answer for.
   */
  const spawnRepos = (k: string, covered: number, n: number): string[] => {
    const line = pools.get(k)!.waiting.sort((a, b) => a.oldest - b.oldest).flatMap((w) => Array<string>(w.n).fill(w.repo));
    return line.slice(covered, covered + n);
  };

  // 2. judge
  // A failed job's VM on a repository with a debug hold is kept until its
  // end plus the hold (runners/debugShell.ts), once: a hold released (now) is
  // not taken again.
  for (const r of rows) {
    if (r.vm.state !== 'busy' || r.job !== 'completed' || r.vm.holdUntil !== null) continue;
    const minutes = (r.jobRepo !== null ? repoOfRow(repos, r.jobRepo, r.jobRepoId) : repoOfRow(repos, r.vm.repo, r.vm.repoId))?.debugHoldMinutes ?? 0;
    const until = holdUntil({ conclusion: r.conclusion, completedAt: r.completedAt }, minutes);
    if (!until) continue;
    const [w] = await db.update(runnerVms).set({ holdUntil: until, heldAt: new Date() })
      .where(and(eq(runnerVms.sandboxId, r.vm.sandboxId), isNull(runnerVms.holdUntil))).returning({ holdUntil: runnerVms.holdUntil });
    r.vm = { ...r.vm, holdUntil: w?.holdUntil ?? until };
  }
  const doomed = new Map<string, { vm: Vm; reason: string }>();
  const leftover: Vm[] = [];
  for (const r of rows) {
    const vm = r.vm;
    if (vm.state === 'reaping') { leftover.push(vm); continue; }
    const why = verdict({
      state: vm.state as VmState, createdAt: vm.createdAt.getTime(), readyAt: vm.readyAt?.getTime() ?? null,
      busyAt: vm.busyAt?.getTime() ?? null, sandbox: r.sandbox && !r.sandboxDeleted ? r.sandbox : null,
      jobStatus: r.job, jobCompletedAt: r.completedAt?.getTime() ?? null, spawning: spawning.has(vm.runnerName), held: held(vm, now),
      idleTtlMs: idleTtlOf(vm),
    }, now);
    if (why) doomed.set(vm.sandboxId, { vm, reason: why });
  }
  // Ready a while in a pool with jobs waiting, and still idle here: GitHub may
  // have given it a job we never hear of. Busy at GitHub, it is busy here.
  const waitingIdle = rows.map((r) => r.vm).filter((vm) => vm.state === 'idle' && !doomed.has(vm.sandboxId)
    && now - (vm.readyAt?.getTime() ?? now) > QUEUE_LAG_MS && (pools.get(poolOfVm(vm))?.n ?? 0) > 0);
  const tookUnknown = new Set<string>();
  await eachLimit(waitingIdle, IO_CONCURRENCY, async (vm) => {
    if (await busyAtGitHub(vm, placeOf(vm, repos))) { await markBusy(vm); tookUnknown.add(vm.sandboxId); }
  });
  // run-job.sh exiting ends a VM: an idle one's runner gave up; a busy one's
  // job is over, whether or not we heard it finish (a missed completed
  // webhook); a finished job's VM is kept only until it exits (it saves the
  // sticky disk and writes the clean-stop marker after the job). A VM held
  // for a debug shell is not watched: its job is over and it stays.
  const jobOf = new Map(rows.map((r) => [r.vm.sandboxId, r.job]));
  const watched = rows.map((r) => r.vm).filter((vm) => !doomed.has(vm.sandboxId)
    && (vm.state === 'idle' || (vm.state === 'busy' && !held(vm, now))));
  await eachLimit(watched, IO_CONCURRENCY, async (vm) => {
    const why = await runnerStopped(vm);
    if (!why) return;
    // Its start trace: the guest read before the VM goes; the rest is filed in the background (runners/trace.ts).
    await collectTrace(vm, (cmd) => sbx(vm.orgId, 'POST', `/${vm.sandboxId}/exec`, { cmd, timeout_ms: 1_500 }, TRACE_TIMEOUT_MS));
    const reason = jobOf.get(vm.sandboxId) === 'completed' ? 'job finished' : why;
    doomed.set(vm.sandboxId, { vm: tookUnknown.has(vm.sandboxId) ? { ...vm, state: 'busy' } : vm, reason });
  });

  const unbound = new Map<string, Vm[]>();
  for (const { vm } of rows) {
    if (!UNBOUND_STATES.includes(vm.state as VmState) || doomed.has(vm.sandboxId) || tookUnknown.has(vm.sandboxId)) continue;
    const k = poolOfVm(vm);
    unbound.set(k, [...(unbound.get(k) ?? []), vm]);
  }
  const surplusReason = (vm: Vm) => (!repoOfRow(repos, vm.repo, vm.repoId)?.enabled ? 'repository disabled'
    : vm.spawnWhy === 'warm' ? 'warm VM no longer wanted' : 'job cancelled before pickup');
  for (const [k, vms] of unbound) {
    let extra = surplusOf(pools.get(k)?.n ?? 0, vms.length, warmOf(k));
    for (const vm of vms) {           // newest first
      if (extra <= 0) break;
      if (vm.state !== 'idle') continue;
      doomed.set(vm.sandboxId, { vm, reason: surplusReason(vm) });
      unbound.set(k, unbound.get(k)!.filter((x) => x !== vm));
      extra--;
    }
  }
  // Queued jobs come first under the org's runner cap too: while the pools'
  // queued jobs need more new VMs than the cap leaves room for, idle warm VMs
  // beyond their own pool's queued jobs give way, so a warm VM never holds a
  // slot of the cap that a queued job is waiting for.
  const cap = orgMaxRunners(orgId, ORG_MAX_RUNNERS);
  // The org's limit is one for both kinds of runner: its live API runner VMs
  // (POST /v1/sandboxes { runner }) hold slots too, as an API create counts
  // these VMs (apiRunners.ts regionRunnerCounts). An API create racing this
  // pass sees the VMs it starts (their rows are written before the create) on
  // its recheck after create (apiRunner.ts overCapAfterCreate).
  const apiLive = await liveApiRunners(orgId);
  if (warmPools.size) {
    const capLimits = orgSpecLimits(orgId);
    let short = 0;
    for (const [k, p] of pools) {
      const l = parseLabel(p.label);
      if (!l || unavailable(l, capLimits, templatesReady.has(l.image)) || (cooldown.get(`${orgId}|${k}`)?.until ?? 0) > now) continue;
      short += Math.max(0, p.n - (unbound.get(k)?.length ?? 0));
    }
    let squeeze = Math.max(0, short - Math.max(0, cap - (rows.length - doomed.size + apiLive)));
    for (const [k, vms] of unbound) {
      let extra = Math.min(squeeze, surplusOf(pools.get(k)?.n ?? 0, vms.length));
      for (const vm of vms) {         // newest first
        if (extra <= 0) break;
        if (vm.state !== 'idle') continue;
        doomed.set(vm.sandboxId, { vm, reason: surplusReason(vm) });
        unbound.set(k, unbound.get(k)!.filter((x) => x !== vm));
        extra--; squeeze--;
      }
    }
  }

  // 3. reap
  let gone = 0;
  await eachLimit([...doomed.values()], IO_CONCURRENCY, async ({ vm, reason }) => { if (await reap(vm, reason, repos)) gone++; });
  await eachLimit(leftover.filter((vm) => !reapingHere.has(vm.sandboxId)), IO_CONCURRENCY, async (vm) => { if (await finishReap(vm, repos)) gone++; });

  // 4. sweep: orphan sandboxes, and the sticky disk copies of VMs now gone
  await sweepOrphans(orgId);
  await settleSticky(orgId, stickyVolumes).catch((e: any) => console.warn(`[runners] sticky disks of ${orgId}: ${e?.message ?? e}`));

  // 5. demand
  if (!leading()) return;
  // A suspended org starts nothing (the guard stops what it runs: abuse.ts).
  // Its jobs wait on the suspension, not on its runner cap.
  if (await isOrgSuspended(orgId)) { endCap(orgId); return; }
  const limits = orgSpecLimits(orgId);
  const refused = new Map<string, string>();
  const demand: Demand[] = [];
  for (const [k, p] of pools) {
    const l = parseLabel(p.label);
    if (!l) continue;
    const why = unavailable(l, limits, templatesReady.has(l.image));
    if (why) { refused.set(p.label, why); continue; }
    if ((cooldown.get(`${orgId}|${k}`)?.until ?? 0) > now) continue;
    demand.push({ pool: k, label: p.label, queued: p.n, unbound: unbound.get(k)?.length ?? 0, oldestQueuedAt: p.oldest, priority: l.priority });
  }
  const wants: WarmWant[] = [];
  for (const [k, w] of warmPools) {
    const l = parseLabel(w.label);
    if (!l || w.want <= 0 || unavailable(l, limits, templatesReady.has(l.image))) continue;
    if ((cooldown.get(`${orgId}|${k}`)?.until ?? 0) > now || (warmPaused.get(`${orgId}|${k}`) ?? 0) > now) continue;
    wants.push({ pool: k, label: w.label, size: l.size, want: w.want, queued: pools.get(k)?.n ?? 0, unbound: unbound.get(k)?.length ?? 0 });
  }
  await recordRefusals(orgId, enabled.map((r) => r.fullName), refused, now);
  // Room: this process's spawn cap, and the spawn rate limits (abuseResponse.ts:
  // per minute for a restricted org, and for the region), which count what starts.
  const room = Math.min(MAX_SPAWNING - spawning.size, spawnRoom(orgId));
  const live = rows.length - gone + apiLive;
  const plan = planSpawns(demand, live, room, cap);
  const planned = plan.reduce((n, p) => n + p.n, 0);
  // At its cap once this pass's spawns are counted, with jobs still unserved:
  // those jobs wait on the org's own limit. Counted after the spawns, so a pass
  // that refills a freed slot does not read as the cap lifting.
  noteCap(orgId, live + planned, cap, demand.reduce((n, d) => n + Math.max(0, d.queued - d.unbound), 0) - planned);
  // 6. warm: with what the queued jobs left of the cap and the spawn cap, and of the hosts' free CPU and RAM.
  const left = Math.max(0, Math.min(cap - live, room) - planned);
  let warmPlan: Array<{ pool: string; label: string; n: number }> = [];
  if (wants.length && left > 0) {
    const hosts = await hostRoom(runnerPool(orgId)).catch(() => []);
    // Every VM on its way takes its room first, whatever its label or org: those being created, and this pass's.
    const taken = [...await roomBeingTaken(runnerPool(orgId)), ...plan.flatMap((p) => Array(p.n).fill(parseLabel(p.label)!.size))];
    warmPlan = planWarm(wants, new Map(plan.map((p) => [p.pool, p.n])), left, hosts, taken, warmCfg.reserveSlots);
  }
  grantSpawns(orgId, planned + warmPlan.reduce((n, p) => n + p.n, 0));
  const decidedAt = new Date(now);
  for (const p of plan) {
    const l = parseLabel(p.label)!;
    for (const repo of spawnRepos(p.pool, unbound.get(p.pool)?.length ?? 0, p.n)) {
      const r = repos.get(repo)!;
      // The repository's warm template when it has a ready one (images/warm.ts)
      // and its bigger disk fits the org's limit, else the label's.
      const warm = await warmTemplateFor(orgId, r.repoId, l.image).catch(() => null);
      const fits = warm && l.size.diskGb + warm.extraDiskGb <= limits.maxDiskGb;
      await startSpawn(orgId, r, l, fits && warm ? warm : { templateId: templatesReady.get(l.image)!, extraDiskGb: 0 }, decidedAt);
    }
  }
  for (const p of warmPlan) {
    const l = parseLabel(p.label)!;
    const r = repos.get(warmPools.get(p.pool)!.repo)!;
    // Not the repository's warm template in an organization's pool: no job
    // is waiting for this VM, and the next job of any of the organization's
    // repositories takes it, so one repository's baked store and images
    // would run another's job. A repository's own pool keeps its template.
    const warm = r.scope.kind === 'repo' ? await warmTemplateFor(orgId, r.repoId, l.image).catch(() => null) : null;
    const fits = warm && l.size.diskGb + warm.extraDiskGb <= limits.maxDiskGb;
    for (let i = 0; i < p.n; i++) {
      await startSpawn(orgId, r, l, fits && warm ? warm : { templateId: templatesReady.get(l.image)!, extraDiskGb: 0 }, decidedAt, true);
    }
  }
}

// ── the loop ───────────────────────────────────────────────────────────────

/** Orgs with runner rows to look after: every org that has (or had) a runner repository. */
async function orgsToVisit(): Promise<string[]> {
  const rows = await db.selectDistinct({ orgId: runnerRepos.orgId }).from(runnerRepos);
  return rows.map((r) => r.orgId);
}

/**
 * A new leader: whatever a previous one was spawning is assumed dead. Its
 * creating and booting rows (none of this process's own spawns) go to
 * reaping, which the pass then finishes.
 */
async function recover(): Promise<void> {
  const from: VmState[] = ['creating', 'booting'];
  if (!from.every((s) => sourcesOf('reaping').includes(s))) throw new Error('runner_vms: creating/booting may not move to reaping');
  const mine = [...spawning.keys()];
  const n = await db.update(runnerVms).set({ state: 'reaping', reason: 'spawn interrupted' })
    .where(and(inArray(runnerVms.state, from), mine.length ? notInArray(runnerVms.runnerName, mine) : undefined))
    .returning({ key: runnerVms.sandboxId });
  if (n.length) console.log(`[runners] leader start: ${n.length} interrupted spawn(s) to reap`);
}

/** The first error of a pass, as recorded for the heartbeat; null when every org's pass went through. */
async function pass(orgs: string[]): Promise<string | null> {
  if (!orgs.length && !wokenOrgs.size) return null;
  const templatesReady = await readyRunnerTemplates();
  const now = Date.now();
  let failed: string | null = null;
  const line = [...orgs];
  // An org a wake named since this pass began goes next, ahead of the rest
  // of a full pass, rather than after all of it: a job queued mid-pass waits
  // for one org's pass at most. Its own visit later in the line is dropped.
  // Once per org per pass (nextOrgOfPass): a later wake for it waits for the
  // next pass (kick's `again`), so wakes cannot keep this pass from ending.
  const jumped = new Set<string>();
  for (;;) {
    if (!leading()) return failed;
    const next = nextOrgOfPass(line, wokenOrgs, jumped);
    if (!next) break;
    const orgId = next.orgId;
    const at = next.woken ? Date.now() : now;
    try { await passOrg(orgId, templatesReady, at); }
    catch (e: any) {
      console.warn(`[runners] pass for ${orgId} failed: ${e?.message ?? e}`);
      failed ??= `pass for ${orgId}: ${e?.message ?? e}`;
    }
  }
  woken.clear();
  for (const [k, c] of cooldown) if (c.until < now - 10 * 60_000) cooldown.delete(k);
  for (const [k, until] of warmPaused) if (until < now) warmPaused.delete(k);
  // A paced org whose job went (cancelled, taken elsewhere) leaves its count behind.
  for (const [k, p] of pacedOrgs) if (!p.timer && p.due < now - 10 * 60_000) pacedOrgs.delete(k);
  return failed;
}

// ── heartbeat ──────────────────────────────────────────────────────────────
// region_state[HEARTBEAT_KEY], so whoever watches the controller reads it
// from Postgres rather than from a process: passed_at is when the leader last
// finished a pass (one every PASS_MS while it leads, even with no org to
// visit), error_at and error when a pass, or one org's part of it, last
// failed. Each write merges into the row, so a pass that went through keeps
// the last error beside it. Never fatal: the pass's work is done either way.

export const HEARTBEAT_KEY = 'runners.controller';

// Each finished pass also publishes which orgs wait on their own runner cap
// and since when (capped, cap_spans: capWatch.ts), so alert-cron can tell a
// wait on the org's own limit from runners that start slowly.

/** The longest error text kept. */
const ERROR_MAX = 500;

/**
 * Record a pass: `passed` when it finished (passed_at), and its first error
 * if it had one (error_at, error).
 */
async function heartbeat(passed: boolean, error: string | null): Promise<void> {
  const at = new Date().toISOString();
  const v: Record<string, unknown> = passed ? { passed_at: at, ...capState() } : {};
  if (error) Object.assign(v, { error_at: at, error: error.slice(0, ERROR_MAX) });
  await db.execute(sql`
    INSERT INTO region_state (key, value, updated_by, updated_at)
    VALUES (${HEARTBEAT_KEY}, ${JSON.stringify(v)}::jsonb, 'runner-controller', now())
    ON CONFLICT (key) DO UPDATE SET value = region_state.value || EXCLUDED.value,
      updated_by = EXCLUDED.updated_by, updated_at = now()`)
    .catch((e: any) => console.warn(`[runners] heartbeat not recorded: ${e?.message ?? e}`));
}

/** A new leader continues the stretches at cap the last one published (capWatch.ts). */
async function takeOverCapState(): Promise<void> {
  try {
    const [r] = await db.execute<{ value: unknown }>(sql`SELECT value FROM region_state WHERE key = ${HEARTBEAT_KEY}`);
    seedCapState(r?.value ?? null);
  } catch (e: any) {
    resetCapState();
    console.warn(`[runners] runner cap state not taken over: ${e?.message ?? e}`);
  }
}

let started = false;
let running: Promise<void> | null = null;
let again = false;
let ledLastPass = false;
let fullDue = true;
const wokenOrgs = new Set<string>();

async function drive(): Promise<void> {
  do {
    again = false;
    try {
      if (!ledLastPass) { await recover(); await takeOverCapState(); ledLastPass = true; fullDue = true; }
      const full = fullDue;
      fullDue = false;
      const orgs = full ? await orgsToVisit() : [...wokenOrgs];
      wokenOrgs.clear();
      const failed = await pass(orgs);
      if (leading()) await heartbeat(true, failed);
    } catch (e: any) {
      console.warn(`[runners] controller pass failed: ${e?.message ?? e}`);
      if (leading()) await heartbeat(false, `controller pass: ${e?.message ?? e}`);
    }
  } while (again && leading());
}

/** Run a pass now, or right after the one in flight. Only the leader runs. */
function kick(): void {
  if (!leading()) { ledLastPass = false; return; }
  if (running) { again = true; return; }
  running = drive().finally(() => { running = null; });
}

// ── wakes from other processes ─────────────────────────────────────────────
// A webhook delivery may land on a follower: it records the job and its
// receipt, and its in-process wake reaches no one here. So the follower hands
// the wake on (dbWake.ts, a NOTIFY on RUNNER_WAKE_CHANNEL) and the leader
// takes it as its own. Behind that, the leader still looks for such jobs:
// receipts of the last WAKE_LOOKBACK_MS (runner_webhook_deliveries_received_idx)
// whose job is still queued, joined on runner_jobs' primary key, every
// FOLLOWER_WAKE_MS while cross-process wakes are not proven to arrive
// (dbWakeHealthy), and every FOLLOWER_SCAN_MS while they are. A job woken
// once (here or by an earlier look) is not woken again.

/** How often the leader looks for jobs other processes recorded queued, without cross-process wakes. */
export const FOLLOWER_WAKE_MS = 1_000;
/** How often it looks while cross-process wakes arrive: the backstop for a lost one. */
export const FOLLOWER_SCAN_MS = 5_000;
/** How far back each look reads receipts: past a slow commit, and a look that ran late. */
const WAKE_LOOKBACK_MS = 3 * FOLLOWER_SCAN_MS;
/** The NOTIFY channel a follower hands a job's wake to the leader on. */
export const RUNNER_WAKE_CHANNEL = 'pt_runner_wake';
/** Jobs this process has woken for, by org|job id, and when. */
const wakeSeen = new Map<string, number>();

/** A wake this process heard (its own webhook, or a follower's hand-off): the next pass, for its org, now. */
function takeWake(j: RunnerWake, handedOff = false): void {
  const k = `${j.orgId}|${j.jobId}`;
  // The hand-off of a queued job this process already woke for (a look found it first): nothing new.
  if (handedOff && j.status === 'queued' && wakeSeen.has(k)) return;
  wakeSeen.set(k, Date.now());
  if (j.status === 'queued') woken.add(keyOf(j.orgId, j.repo, j.label));
  wokenOrgs.add(j.orgId);
  kick();
}

/**
 * A job this process recorded moved. A follower keeps nothing: it hands the
 * wake to the leader (which also finds the row by followerWakes, or its pass).
 */
export function heardWake(j: RunnerWake): void {
  if (!leading()) { publishDbWake(RUNNER_WAKE_CHANNEL, j); return; }
  takeWake(j);
}

/** A follower's hand-off (RUNNER_WAKE_CHANNEL). */
export function heardHandOff(j: unknown): void {
  if (leading() && isRunnerWake(j)) takeWake(j, true);
}

const isRunnerWake = (j: unknown): j is RunnerWake => {
  const w = j as RunnerWake | null;
  return !!w && typeof w.orgId === 'string' && typeof w.repo === 'string' && typeof w.label === 'string'
    && typeof w.jobId === 'number' && typeof w.status === 'string';
};

/** Wake for the jobs another process recorded queued in the last few seconds. Returns how many. */
export async function followerWakes(now = Date.now()): Promise<number> {
  if (!leading() || !runnersOn()) return 0;
  const rows = await db.selectDistinct({ orgId: runnerJobs.orgId, id: runnerJobs.id, repo: runnerJobs.repo, label: runnerJobs.label })
    .from(runnerWebhookDeliveries)
    .innerJoin(runnerJobs, and(eq(runnerJobs.orgId, runnerWebhookDeliveries.orgId), eq(runnerJobs.id, runnerWebhookDeliveries.jobId)))
    .where(and(
      gt(runnerWebhookDeliveries.receivedAt, sql`now() - make_interval(secs => ${WAKE_LOOKBACK_MS / 1000})`),
      eq(runnerWebhookDeliveries.kind, 'workflow_job'), eq(runnerJobs.status, 'queued'),
    ));
  let n = 0;
  for (const r of rows) {
    const k = `${r.orgId}|${r.id}`;
    if (wakeSeen.has(k)) continue;
    wakeSeen.set(k, now);
    woken.add(keyOf(r.orgId, r.repo, r.label));
    wokenOrgs.add(r.orgId);
    n++;
  }
  for (const [k, at] of wakeSeen) if (now - at > 4 * WAKE_LOOKBACK_MS) wakeSeen.delete(k);
  if (n) kick();
  return n;
}

/**
 * The controller, on the region leader: a pass every PASS_MS, one as soon as
 * a webhook (in this process or, within FOLLOWER_WAKE_MS, another) records a
 * newly queued job, and the safety poll every SAFETY_POLL_MS.
 */
export function startRunnerController(leader: () => boolean): void {
  if (started) return;
  started = true;
  isLeader = leader;
  onRunnerWake(heardWake);
  onDbWake(RUNNER_WAKE_CHANNEL, heardHandOff);
  setInterval(() => { fullDue = true; kick(); }, PASS_MS).unref?.();
  // A timeout chain, not an interval: the gap follows dbWakeHealthy() look by look.
  const look = () => {
    const next = () => setTimeout(look, dbWakeHealthy() ? FOLLOWER_SCAN_MS : FOLLOWER_WAKE_MS).unref?.();
    if (!leading()) { next(); return; }
    followerWakes().catch((e: any) => console.warn(`[runners] follower wakes: ${e?.message ?? e}`)).finally(next);
  };
  setTimeout(look, FOLLOWER_WAKE_MS).unref?.();
  let polling = false;
  setInterval(() => {
    if (polling || !leading()) return;
    polling = true;
    safetyPoll(Date.now(), leading)
      .then((p) => { if (p.recorded || p.closed || p.errors) console.log(`[runners] safety poll: ${p.runs} runs read, ${p.recorded} jobs moved, ${p.closed} ghosts closed, ${p.skipped} skipped for the rate limit, ${p.errors} errors`); })
      .catch((e: any) => console.warn(`[runners] safety poll: ${e?.message ?? e}`))
      .finally(() => { polling = false; });
  }, SAFETY_POLL_MS).unref?.();
}

// ── test hooks ─────────────────────────────────────────────────────────────

/** One full pass, awaited (after any in flight), as the leader `leader` says. */
export async function passNow(leader: () => boolean = () => true): Promise<void> {
  if (!started) isLeader = leader;
  while (running) await running;
  fullDue = true;
  kick();
  if (running) await running;
}

/** Resolves once the pass in flight (if any) and any it queued are done. */
export async function passesSettled(): Promise<void> {
  while (running) await running;
}

/** Whether a retry of the org's paced spawn is scheduled (tests). */
export const pacedRetryPending = (orgId: string): boolean => !!pacedOrgs.get(orgId)?.timer;

/** Whether the (org, pool) is cooling down after failed spawns (tests). */
export const coolingDown = (orgId: string) => [...cooldown.keys()].some((k) => k.startsWith(`${orgId}|`));

/** Resolves once every spawn started so far is done. */
export async function spawnsSettled(): Promise<void> {
  while (spawning.size) await Promise.allSettled([...spawning.values()]);
}

/** Forget all in-process state, as a fresh process would. */
export function resetRunnerController(): void {
  spawning.clear(); reapingHere.clear(); cooldown.clear(); warmPaused.clear(); woken.clear(); wokenOrgs.clear(); wakeSeen.clear(); pacedTraces.clear();
  for (const p of pacedOrgs.values()) if (p.timer) clearTimeout(p.timer);
  pacedOrgs.clear();
  resetSafetyPoll(); resetSpawnRate(); resetCapState();
  ledLastPass = false; fullDue = true;
}
