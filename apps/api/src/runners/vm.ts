// Runners: the runner VM's lifecycle (runner_vms.state), and the rules that
// decide when one is started and when one goes. Pure: no DB, no clock of its
// own. runners/controller.ts does the I/O.
//
//   creating ──► booting ──► idle ──► busy
//      │            │  └───────────────►│
//      └────────────┴───────┬───────────┘
//                           ▼
//                        reaping ──► done | failed
//
//   creating  the row exists first, before any sandbox: sandbox_id is a
//             placeholder (pendingId) and the runner's name is already fixed
//   booting   the sandbox exists (sandbox_id is real); it boots while the
//             runner is registered at GitHub (gh_runner_id once known)
//   idle      run-job.sh has the JIT config (ready_at): waiting for its job
//   busy      GitHub gave it a job (job_id, busy_at)
//   reaping   it is going: deregister at GitHub, delete the sandbox, then
//             done (a clean end) or failed. A step that fails stays here and
//             the next pass tries again.

export const VM_STATES = ['creating', 'booting', 'idle', 'busy', 'reaping', 'done', 'failed'] as const;
export type VmState = (typeof VM_STATES)[number];

/** The legal moves: every write of runner_vms.state is one of these, checked in its UPDATE. */
const MOVES: Record<VmState, readonly VmState[]> = {
  creating: ['booting', 'reaping'],
  booting: ['idle', 'busy', 'reaping'],
  idle: ['busy', 'reaping'],
  busy: ['reaping'],
  reaping: ['done', 'failed'],
  done: [],
  failed: [],
};

/** The states a row may move to `to` from. */
export const sourcesOf = (to: VmState): VmState[] => VM_STATES.filter((s) => MOVES[s].includes(to));

/** A VM that exists, or may (it holds a slot under the org's cap until its sandbox is gone). */
export const LIVE_STATES: VmState[] = ['creating', 'booting', 'idle', 'busy', 'reaping'];
/** A VM that can still take a queued job: it counts against that job's demand. */
export const UNBOUND_STATES: VmState[] = ['creating', 'booting', 'idle'];

/** The sandbox id a row carries before its sandbox exists. Never a real sandbox id. */
export const pendingId = (runnerName: string) => `pending:${runnerName}`;
export const isPendingId = (id: string) => id.startsWith('pending:');

// ── limits ─────────────────────────────────────────────────────────────────

/** Live runner VMs one org may have at once, unless its limits say otherwise (config.ts orgMaxRunners: limits.org_overrides[org].maxRunners, else its tier's). */
export const ORG_MAX_RUNNERS = 20;
/** Spawns in flight at once in this process, every org together. */
export const MAX_SPAWNING = 16;
/** A spawn's wait for its sandbox to reach running. */
export const RUNNING_TIMEOUT_MS = 5 * 60_000;
/** A row left creating or booting by a spawn no longer running (a crash, another process) is reaped past this. */
export const START_GRACE_MS = 3 * 60_000;
/**
 * A ready runner still idle this long while its pool has jobs waiting may have
 * taken a job we never hear of (an organization's runner, a job of one of its
 * repositories the org does not serve): GitHub is asked whether it is busy.
 */
export const QUEUE_LAG_MS = 90_000;
/** A ready runner with no job for this long goes. */
export const IDLE_TTL_MS = 10 * 60_000;
/** GitHub's own job limit, counted from the job's start. */
export const MAX_JOB_MS = 6 * 60 * 60_000;
/**
 * A finished job's VM is kept this long for run-job.sh to exit (it saves the
 * sticky disk and writes its clean-stop marker after the job): it goes as soon
 * as run-job.sh exits, and past this whatever run-job.sh is doing.
 */
export const COMPLETION_GRACE_MS = 60_000;
/** No VM lives past this, whatever its state says: a backstop well past the longest job. */
export const MAX_VM_MS = 2 * MAX_JOB_MS;
/** GitHub cancels a job that waits this long for a runner: an older queued row is not demand. */
export const QUEUE_MAX_MS = 24 * 60 * 60_000;
/** After a failed spawn of a (repo, label), the next waits this long, doubling per failure up to the max. */
export const SPAWN_COOLDOWN_BASE_MS = 5_000;
export const SPAWN_COOLDOWN_MAX_MS = 30_000;

// ── why a VM goes ──────────────────────────────────────────────────────────

/** A reason that is a VM's normal end rather than a fault: such a reap ends `done`, every other `failed`. */
const CLEAN = new Set(['job finished', 'job cancelled before pickup', 'warm VM no longer wanted', 'repository disabled', 'idle past TTL', 'runner exited 0']);
export const endState = (reason: string): 'done' | 'failed' => (CLEAN.has(reason) ? 'done' : 'failed');

export type VmView = {
  state: VmState; createdAt: number; readyAt: number | null; busyAt: number | null;
  /** Its sandbox's state, or null when the sandbox row is missing or deleted. */
  sandbox: string | null;
  /** The status of the job it is bound to, if any. */
  jobStatus: string | null;
  /** When that job completed; null or absent: not known (the job goes as finished at once). */
  jobCompletedAt?: number | null;
  /** A spawn in this process is still working on it: the spawn, not the pass, decides its fate. */
  spawning: boolean;
  /** A debug hold keeps it past its job's end (runners/debugShell.ts held). */
  held?: boolean;
  /** How long it may wait idle for a job: IDLE_TTL_MS, or its pool's warm pool idleMinutes (runners/warmPool.ts). */
  idleTtlMs?: number;
};

const DEAD_SANDBOX = new Set(['failed-start', 'stopped', 'stopping', 'archived', 'archiving']);

/**
 * Why this VM should go now, or null to keep it. Rows already reaping are
 * the reaper's, and idle ones with no job are judged again by surplus (and
 * by whether run-job.sh still runs), which need more than this row.
 */
export function verdict(v: VmView, now: number): string | null {
  if (v.state === 'reaping' || v.state === 'done' || v.state === 'failed' || v.spawning) return null;
  if (v.state === 'creating' || v.state === 'booting') {
    if (now - v.createdAt > START_GRACE_MS) return v.state === 'creating' ? 'spawn interrupted' : 'stuck booting';
  }
  if (v.state !== 'creating') {
    if (v.sandbox === null) return 'sandbox gone';
    if (DEAD_SANDBOX.has(v.sandbox)) return `sandbox ${v.sandbox}`;
  }
  // A held VM stays for its debug shell; the age backstop below still applies.
  // Otherwise a finished job's VM waits for run-job.sh (the controller reaps
  // it the moment run-job.sh exits) up to COMPLETION_GRACE_MS.
  if (v.state === 'busy' && v.jobStatus === 'completed' && !v.held
    && (v.jobCompletedAt == null || now - v.jobCompletedAt > COMPLETION_GRACE_MS)) return 'job finished';
  if (v.state === 'busy' && now - (v.busyAt ?? now) > MAX_JOB_MS) return 'exceeded job time limit';
  if (now - v.createdAt > MAX_VM_MS) return 'outlived VM age limit';
  if (v.state === 'idle' && now - (v.readyAt ?? now) > (v.idleTtlMs ?? IDLE_TTL_MS)) return 'idle past TTL';
  return null;
}

/** What run-job.sh's process says, from the guest's process list: a reason when it is no longer running. */
export function runnerExit(procs: Array<{ cmd: string[]; running: boolean; exit_code: number }>, runJob: string): string | null {
  const p = procs.find((x) => x.cmd.includes(runJob));
  if (!p) return 'runner not running';
  return p.running ? null : `runner exited ${p.exit_code}`;
}

// ── demand ─────────────────────────────────────────────────────────────────

/** One pool of an org (the runners a (scope, label) shares): its queued jobs, and the VMs that can still take one. */
export type Demand = { pool: string; label: string; queued: number; unbound: number; oldestQueuedAt: number };

/**
 * How many VMs to start for each pool: its shortfall (queued jobs
 * no unbound VM covers), oldest waiting job first, within the room the
 * org's cap (`orgLive` of `ORG_MAX_RUNNERS`) and the process's spawn cap
 * (`spawnRoom`) leave.
 */
export function planSpawns(demand: Demand[], orgLive: number, spawnRoom: number, orgCap = ORG_MAX_RUNNERS): Array<{ pool: string; label: string; n: number }> {
  let room = Math.max(0, Math.min(orgCap - orgLive, spawnRoom));
  const out: Array<{ pool: string; label: string; n: number }> = [];
  for (const d of [...demand].sort((a, b) => a.oldestQueuedAt - b.oldestQueuedAt)) {
    if (room <= 0) break;
    const n = Math.min(Math.max(0, d.queued - d.unbound), room);
    if (n > 0) { out.push({ pool: d.pool, label: d.label, n }); room -= n; }
  }
  return out;
}

/** VMs of a pool beyond its queued jobs and its warm VMs (`warm`): idle ones this many can go. */
export const surplusOf = (queued: number, unbound: number, warm = 0): number => Math.max(0, unbound - queued - warm);

/** A pool's warm pool target (runners/warmPool.ts), with its demand: `want` unbound VMs on top of its `queued` jobs. */
export type WarmWant = { pool: string; label: string; want: number; queued: number; unbound: number };

/**
 * How many warm VMs to start for each pool, after the queued jobs' spawns
 * (`spawned`, per pool, already planned this pass): each pool's shortfall
 * against its queued jobs plus its warm target, within the room left under
 * the org's cap and the spawn cap (`room`) and the host slots left for its
 * label (`slots`, by label, each keeping `reserve` free). `slots` is spent
 * as planned.
 */
export function planWarm(wants: WarmWant[], spawned: Map<string, number>, room: number, slots: Map<string, number>, reserve: number): Array<{ pool: string; label: string; n: number }> {
  const out: Array<{ pool: string; label: string; n: number }> = [];
  let left = Math.max(0, room);
  for (const w of wants) {
    if (left <= 0) break;
    const short = w.queued + w.want - w.unbound - (spawned.get(w.pool) ?? 0);
    const free = Math.max(0, (slots.get(w.label) ?? 0) - reserve);
    const n = Math.min(Math.max(0, short), left, free);
    if (n > 0) { out.push({ pool: w.pool, label: w.label, n }); left -= n; slots.set(w.label, (slots.get(w.label) ?? 0) - n); }
  }
  return out;
}

/** The cooldown after `failures` failed spawns in a row. */
export const cooldownMs = (failures: number): number => Math.min(SPAWN_COOLDOWN_MAX_MS, SPAWN_COOLDOWN_BASE_MS * 2 ** Math.max(0, failures - 1));
