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
export type Demand = { pool: string; label: string; queued: number; unbound: number; oldestQueuedAt: number; priority?: boolean };

/**
 * How many VMs to start for each pool: its shortfall (queued jobs no unbound
 * VM covers), within the room the org's cap (`orgLive` of `ORG_MAX_RUNNERS`)
 * and the process's spawn cap (`spawnRoom`) leave. The room is dealt one VM at
 * a time round the pools with a shortfall, oldest waiting job first in each
 * round, so no pool starves another. Oldest-first alone gave a pool all of it:
 * 2026-12-06 at 5 spawns/min region-wide, a 4-vCPU pool whose oldest job stayed
 * queued took every spawn for 20 min while 59 platinum-2vcpu jobs (Kortix dev
 * deploys among them) waited with no VM.
 *
 * A `-priority` label's pool (labels.ts) is served first, in full, before the
 * round goes on: the same day a Production deploy's job sat 5 min and its host
 * roll's 15 min behind 90-odd CI jobs of the same 4-vCPU label.
 */
export function planSpawns(demand: Demand[], orgLive: number, spawnRoom: number, orgCap = ORG_MAX_RUNNERS): Array<{ pool: string; label: string; n: number }> {
  let room = Math.max(0, Math.min(orgCap - orgLive, spawnRoom));
  const line = [...demand].sort((a, b) => Number(!!b.priority) - Number(!!a.priority) || a.oldestQueuedAt - b.oldestQueuedAt)
    .map((d) => ({ d, want: Math.max(0, d.queued - d.unbound), n: 0 }))
    .filter((x) => x.want > 0);
  for (const x of line) {
    if (!x.d.priority) break;
    x.n = Math.min(x.want, room); room -= x.n;
  }
  while (room > 0 && line.some((x) => x.n < x.want)) {
    for (const x of line) {
      if (room <= 0) break;
      if (x.n < x.want) { x.n++; room--; }
    }
  }
  return line.filter((x) => x.n > 0).map((x) => ({ pool: x.d.pool, label: x.d.label, n: x.n }));
}

/** VMs of a pool beyond its queued jobs and its warm VMs (`warm`): idle ones this many can go. */
export const surplusOf = (queued: number, unbound: number, warm = 0): number => Math.max(0, unbound - queued - warm);

/** What one VM takes of a host, and what one host has left. */
export type Room = { vcpu: number; ramMb: number };

/** A pool's warm pool target (runners/warmPool.ts), with its demand: `want` unbound VMs of `size` on top of its `queued` jobs. */
export type WarmWant = { pool: string; label: string; size: Room; want: number; queued: number; unbound: number };

/** How many more VMs of this size the hosts can take. */
const slotsOf = (hosts: Room[], size: Room): number =>
  hosts.reduce((n, h) => n + Math.max(0, Math.floor(Math.min(h.vcpu / size.vcpu, h.ramMb / size.ramMb))), 0);
/** The hosts with one VM of this size placed on the one with the most CPU left that can take it, or null when none can. */
function place(hosts: Room[], size: Room): Room[] | null {
  let best = -1;
  hosts.forEach((h, i) => { if (h.vcpu >= size.vcpu && h.ramMb >= size.ramMb && (best < 0 || h.vcpu > hosts[best]!.vcpu)) best = i; });
  return best < 0 ? null : hosts.map((h, i) => (i === best ? { vcpu: h.vcpu - size.vcpu, ramMb: h.ramMb - size.ramMb } : h));
}

/**
 * How many warm VMs to start for each pool, after the queued jobs' spawns
 * (`spawned`, per pool, already planned this pass): each pool's shortfall
 * against its queued jobs plus its warm target, within the room left under
 * the org's cap and the spawn cap (`room`).
 *
 * One budget for every label: the free CPU and RAM of each host. `taken` (the
 * VMs on their way to these hosts, of any label) comes off it first; when that
 * alone does not fit, jobs are waiting for room and no warm VM starts. Each
 * warm VM then comes off it too, and starts only while `reserve` more of its
 * size, and of every size started here, still fit.
 */
export function planWarm(wants: WarmWant[], spawned: Map<string, number>, room: number, hosts: Room[], taken: Room[], reserve: number): Array<{ pool: string; label: string; n: number }> {
  const out: Array<{ pool: string; label: string; n: number }> = [];
  let free = hosts;
  for (const size of taken) {
    const next = place(free, size);
    if (!next) return out;
    free = next;
  }
  let left = Math.max(0, room);
  const sizes: Room[] = [];
  for (const w of wants) {
    const short = Math.max(0, w.queued + w.want - w.unbound - (spawned.get(w.pool) ?? 0));
    let n = 0;
    while (n < short && left > 0) {
      const next = place(free, w.size);
      if (!next || [...sizes, w.size].some((size) => slotsOf(next, size) < reserve)) break;
      free = next; n++; left--;
    }
    if (n > 0) { out.push({ pool: w.pool, label: w.label, n }); sizes.push(w.size); }
  }
  return out;
}

/** The cooldown after `failures` failed spawns in a row. */
export const cooldownMs = (failures: number): number => Math.min(SPAWN_COOLDOWN_MAX_MS, SPAWN_COOLDOWN_BASE_MS * 2 ** Math.max(0, failures - 1));

/**
 * The next org of a pass (controller.ts pass): an org a wake named goes ahead
 * of the rest of the line, once per pass. A wake for an org that already went
 * ahead in this pass waits in `woken` for the next pass, so a steady stream of
 * wakes cannot hold back the orgs in the line (or the pass's end). Mutates
 * `line`, `woken` and `jumped`; null once the line is empty and no wake can jump.
 */
export function nextOrgOfPass(line: string[], woken: Set<string>, jumped: Set<string>): { orgId: string; woken: boolean } | null {
  for (const w of woken) {
    if (jumped.has(w)) continue;
    woken.delete(w);
    jumped.add(w);
    const i = line.indexOf(w);
    if (i >= 0) line.splice(i, 1);
    return { orgId: w, woken: true };
  }
  const orgId = line.shift();
  return orgId === undefined ? null : { orgId, woken: false };
}
