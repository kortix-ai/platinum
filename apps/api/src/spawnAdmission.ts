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

/** Bounded waiter queue — an unbounded one converts concurrency into memory. */
const MAX_WAITERS = 64;

/**
 * How long a spawn may wait for a slot before it is shed.
 *
 * Long enough that an ordinary burst rides through (a spawn transaction is ~10
 * sequential round trips; at an EU CP's 13.75 ms that is ~167 ms) and short
 * enough that the client is still there.
 */
const WAIT_GRACE_MS = 750;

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
let peak = 0;
let shed = 0;
let waited = 0;

interface Waiter { resolve: () => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout>; done: boolean }
const waiters: Waiter[] = [];

function release(): void {
  // Hand the slot straight to the next live waiter rather than decrementing and
  // letting it re-race — otherwise a waiter can time out with a slot sitting free.
  while (waiters.length) {
    const w = waiters.shift()!;
    if (w.done) continue;
    w.done = true;
    clearTimeout(w.timer);
    w.resolve();
    return;
  }
  inFlight = Math.max(0, inFlight - 1);
}

function acquire(cap: number): Promise<void> | null {
  if (inFlight < cap) { inFlight += 1; if (inFlight > peak) peak = inFlight; return null; }
  if (waiters.length >= MAX_WAITERS) { shed += 1; throw new SpawnBusyError(cap); }
  waited += 1;
  return new Promise<void>((resolve, reject) => {
    const w: Waiter = {
      resolve, reject, done: false,
      timer: setTimeout(() => {
        if (w.done) return;
        w.done = true;
        shed += 1;
        reject(new SpawnBusyError(cap));
      }, WAIT_GRACE_MS),
    };
    waiters.push(w);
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
export async function withSpawnSlot<T>(fn: () => Promise<T>): Promise<T> {
  const cap = spawnAdmissionCap();
  if (cap === 0) return fn();                   // disabled
  const wait = acquire(cap);                    // may throw SpawnBusyError
  // A queued waiter is handed an ALREADY-COUNTED slot by release(), so inFlight
  // is not incremented again here.
  if (wait) await wait;                         // may reject with SpawnBusyError
  try {
    return await fn();
  } finally {
    release();
  }
}

/** For /metrics and tests. */
export function spawnAdmissionCounters(): {
  inFlight: number; peak: number; shed: number; waited: number; waiting: number; cap: number;
} {
  return { inFlight, peak, shed, waited, waiting: waiters.length, cap: spawnAdmissionCap() };
}

export function __resetSpawnAdmissionForTest(): void {
  for (const w of waiters) { clearTimeout(w.timer); w.done = true; }
  waiters.length = 0;
  inFlight = 0; peak = 0; shed = 0; waited = 0;
}
