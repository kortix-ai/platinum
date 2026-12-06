// Concurrency cap for the sandbox-spawn transaction, so it can never own the
// entire request pool.
//
// WHAT THIS IS NOT. It is not the rate limiter (rateLimit.ts spawnAdmit bounds
// requests per second per org and per IP) and not the in-flight cap
// (orgLimits().inflight bounds concurrent booting VMs per org). Both of those
// are tenant fairness. This one is a resource bound on THIS PROCESS: how many
// requests may simultaneously hold a pooled Postgres connection inside the spawn
// transaction.
//
// WHY IT IS NEEDED, and it is the same argument policyApplyGate.ts makes for the
// two policy-apply paths. postgres.js moves a transaction's connection into
// `reserved` for the transaction's whole life. The spawn transaction takes
// `pg_advisory_xact_lock(hashtext('sbx-spawn:<org>:<region>'))` at the top, so
// concurrent same-org spawns serialize INSIDE the transaction — every one of
// them sitting on a reserved connection while blocked in a statement. With a
// pool of 8, nine concurrent same-org creates leave nothing for anything else:
// not the dashboard, not /internal/hosts heartbeats, not the recompute the
// scheduler itself wants. Measured on PT_DB_POOL_MAX=8 with the nested-checkout
// deadlock already fixed: ten concurrent same-org spawn transactions starve an
// unrelated `select 1` for the full 10 s probe.
//
// THE CAP IS DERIVED, NOT PICKED. It is the real pool size minus a reserve, so
// there is always a connection left for a request that is not a spawn. A number
// chosen independently of the pool would be wrong on every deployment whose pool
// differs from the one it was tuned on — and the pool is clamped at boot
// (db/client.ts), so even the env is not the truth.
//
// SHED WITH A BRAKE, NOT INSTANTLY. authSemaphore.ts established that shedding
// beats queueing, and it is right — but a 503 answered in one millisecond is an
// invitation to retry in one millisecond, which is how a shed turns into an
// amplifier. So: a short grace for a normal burst to ride through, then a shed
// carrying a Retry-After the caller can actually act on. See sheddingBrake.ts.

import { requestPoolMax } from './db/poolSize';

/**
 * Connections kept out of this cap for everything that is not a spawn.
 *
 * Two, not one. One would leave a single connection for the whole rest of the
 * control plane, and the deferred capacity recompute is itself a non-spawn query
 * that a spawning request issues the moment its transaction ends.
 */
const POOL_RESERVE = 2;

/**
 * Bounded waiter queue — an unbounded one converts concurrency into memory.
 *
 * Sized for one client's burst on one control plane. A benchmark client's daily
 * benchmark opens 100 creates at once from one runner; at the old 64, the 23rd
 * to 86th waited and the rest were shed at once (503 spawn_busy), each retried
 * by the SDK after a spread Retry-After, which is the benchmark's p95. A waiter
 * is a pending promise, so 256 costs nothing. The default stays 64; an org with
 * the spawnBurstQueue setting (orgSpawnBurstQueue) waits in a queue of its own
 * class with 256 room, which never counts against the default's (burstWaiters).
 * PT_SPAWN_TX_WAITERS overrides both, read per call like PT_SPAWN_TX_MAX.
 */
export function spawnWaiterCap(burst = false): number {
  const n = parseInt(process.env.PT_SPAWN_TX_WAITERS ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : burst ? 256 : 64;
}

/**
 * How long a spawn may wait for a slot before it is shed.
 *
 * Long enough that a burst rides through and short enough that the client is
 * still there. A spawn transaction is ~10 sequential round trips (~167 ms at an
 * EU CP's 13.75 ms); prod's create-timing total was 231 ms on average (6 h,
 * n=3,487), so a pool of 24 (22 slots) drains ~95 spawns a second and a
 * 100-create burst clears in about a second. At the old 750 ms its tail was
 * shed; 2 s rides it through and is still bounded. The default stays 750 ms;
 * an org with spawnBurstQueue gets 2 s. PT_SPAWN_TX_GRACE_MS overrides both per
 * call, capped at 10 s.
 */
export function spawnWaitGraceMs(burst = false): number {
  const n = parseInt(process.env.PT_SPAWN_TX_GRACE_MS ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 10_000) : burst ? 2_000 : 750;
}

export class SpawnBusyError extends Error {
  readonly code = 'spawn_busy';
  constructor(readonly cap: number) {
    super(
      `this control plane is already running ${cap} sandbox creations and cannot start another ` +
      'without starving the rest of its database pool — retry in a moment',
    );
    this.name = 'SpawnBusyError';
  }
}

/**
 * Concurrent spawn transactions allowed on this process.
 *
 * `PT_SPAWN_TX_MAX` overrides it — read PER CALL, never cached, for the reason
 * rateLimit.ts states: an operator who has to restart the control plane to
 * retune a limiter during a flood has no escape hatch. 0 disables the cap.
 * Whatever is asked for, it is clamped strictly below the pool: a cap at or
 * above the pool size is not a cap.
 */
export function spawnAdmissionCap(): number {
  const pool = requestPoolMax();
  const ceiling = Math.max(1, pool - POOL_RESERVE);
  const raw = process.env.PT_SPAWN_TX_MAX;
  if (raw === undefined || raw === '') return ceiling;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) return ceiling;
  if (n === 0) return 0;                       // explicit kill switch
  return Math.min(n, ceiling);
}

let inFlight = 0;
/** Slots held by burst-class spawns (a subset of inFlight). */
let burstHeld = 0;
let peak = 0;
let shed = 0;
let waited = 0;

interface Waiter { resolve: () => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout>; done: boolean }

/**
 * TWO WAITER QUEUES, ONE SLOT COUNT. The slots (spawnAdmissionCap) are shared
 * by every caller exactly as before; only waiting is split by class.
 *
 * `waiters` is the default class, every org without spawnBurstQueue, and it is
 * main's queue unchanged: 64 room counted over its own entries, 750 ms each,
 * FIFO, a timed-out entry dropped when a release reaches it. `burstWaiters` is
 * the class with the setting (256 room, 2 s). One shared queue let a burst org
 * that parked 100 waiters shed every default-class spawn at once (the default
 * room counted the burst org's waiters) and time out the rest behind them (750
 * ms of grace queued behind 2 s ones).
 *
 * A freed slot goes to the default class first. Its grace is the shorter, and
 * the default class must see exactly the admission it had before the setting
 * existed, which any slot handed to a burst waiter ahead of a default one would
 * break. The burst class is not starved by it: it gets every slot freed while
 * no default-class spawn waits, which is every slot except while default-class
 * demand alone keeps all of them busy. That is an overloaded control plane,
 * where the default class is shedding too; a burst waiter is then shed after its
 * own 2 s with a Retry-After, the answer main gives any spawn in an overload.
 * Its timed-out entries leave its queue at once, so they never take room from
 * the burst waiters behind them while default-class spawns hold the slots.
 */
const waiters: Waiter[] = [];
const burstWaiters: Waiter[] = [];

/**
 * ONE SLOT IS NEVER THE BURST CLASS'S. A burst waiter outlives main's 750 ms
 * and takes a slot freed while no default-class spawn waits; a default spawn
 * arriving just after then queued behind that slot's transaction where main
 * (which had shed the burst spawn at 750 ms) would have admitted it at once.
 * Holding the burst class to cap - 1 slots keeps one slot that a burst spawn
 * can never occupy. With a cap below 2 there is no slot to spare, so the
 * setting does nothing and a burst caller is a default-class caller.
 */
export function burstSlotCap(cap: number): number {
  return cap >= 2 ? cap - 1 : 0;
}

function handOff(q: Waiter[]): boolean {
  while (q.length) {
    const w = q.shift()!;
    if (w.done) continue;
    w.done = true;
    clearTimeout(w.timer);
    w.resolve();
    return true;
  }
  return false;
}

function release(cap: number, wasBurst: boolean): void {
  if (wasBurst) burstHeld = Math.max(0, burstHeld - 1);
  // Hand the slot straight to the next live waiter rather than decrementing and
  // letting it re-race — otherwise a waiter can time out with a slot sitting free.
  if (handOff(waiters)) return;
  if (burstHeld < burstSlotCap(cap) && handOff(burstWaiters)) { burstHeld += 1; return; }
  inFlight = Math.max(0, inFlight - 1);
}

function acquire(cap: number, burst: boolean): Promise<void> | null {
  if (inFlight < cap && (!burst || burstHeld < burstSlotCap(cap))) {
    inFlight += 1; if (burst) burstHeld += 1;
    if (inFlight > peak) peak = inFlight;
    return null;
  }
  const q = burst ? burstWaiters : waiters;
  if (q.length >= spawnWaiterCap(burst)) { shed += 1; throw new SpawnBusyError(cap); }
  waited += 1;
  return new Promise<void>((resolve, reject) => {
    const w: Waiter = {
      resolve, reject, done: false,
      timer: setTimeout(() => {
        if (w.done) return;
        w.done = true;
        shed += 1;
        if (burst) { const i = burstWaiters.indexOf(w); if (i >= 0) burstWaiters.splice(i, 1); }
        reject(new SpawnBusyError(cap));
      }, spawnWaitGraceMs(burst)),
    };
    q.push(w);
  });
}

/**
 * Run `fn` holding one spawn slot.
 *
 * Throws SpawnBusyError when the cap is saturated past the grace or the waiter
 * queue is full. The slot is always returned, including when `fn` throws — a
 * leaked slot ratchets the cap down to zero and sheds every later spawn for
 * ever.
 */
export async function withSpawnSlot<T>(fn: () => Promise<T>, opts: { burst?: boolean } = {}): Promise<T> {
  const cap = spawnAdmissionCap();
  if (cap === 0) return fn();                   // disabled
  const burst = !!opts.burst && burstSlotCap(cap) > 0;
  const wait = acquire(cap, burst);             // may throw SpawnBusyError
  // A queued waiter is handed an ALREADY-COUNTED slot by release(), so inFlight
  // is not incremented again here.
  if (wait) await wait;                         // may reject with SpawnBusyError
  try {
    return await fn();
  } finally {
    release(cap, burst);
  }
}

/** For /metrics and tests. */
export function spawnAdmissionCounters(): {
  inFlight: number; peak: number; shed: number; waited: number; waiting: number; cap: number;
} {
  return { inFlight, peak, shed, waited, waiting: waiters.length + burstWaiters.length, cap: spawnAdmissionCap() };
}

export function __resetSpawnAdmissionForTest(): void {
  for (const w of [...waiters, ...burstWaiters]) { clearTimeout(w.timer); w.done = true; }
  waiters.length = 0;
  burstWaiters.length = 0;
  inFlight = 0; burstHeld = 0; peak = 0; shed = 0; waited = 0;
}
