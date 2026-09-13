// Concurrency caps for the authentication path.
//
// This is the layer that actually holds under a flood, unlike a per-IP bucket:
// an attacker can rotate a bucket key at will behind a proxy, but they cannot
// rotate around a global cap on how many auth calls may be touching Postgres at
// once. Every unauthenticated request still costs at least one indexed lookup
// (api_keys by prefix, or a better-auth session read), so without a cap the
// request pool fills with auth work and everything else queues behind it.
//
// Shedding beats queueing. A request that waits 40s on a pool connection is a
// request whose client has already given up, and its connection is held the
// whole time. Failing it fast as 503 keeps the pool free for traffic that can
// still be served.
//
// FAIL-CLOSED by construction: overload THROWS. It never returns a value that a
// caller could mistake for "authenticated" or for "no such credential".

export class AuthOverloadedError extends Error {
  constructor(lane: string) {
    super(`auth overloaded (lane=${lane})`);
    this.name = 'AuthOverloadedError';
  }
}

/**
 * The credential could not be CHECKED. Not the same statement as "the credential
 * is bad", and the difference is what a user sees.
 *
 * The session resolver wraps its whole body in a try that turns any error into
 * null, and null means 401 — so a starved pool, a reaped pooler connection or a
 * failover surfaced to a signed-in dashboard user as `401 unauthorized`, which
 * the browser handles by logging them out. The comment two functions up in
 * auth.ts already names this hazard ("that catch turns any error into null (=
 * 401)") and solves it for the semaphore by acquiring outside the try; the
 * database half was left inside.
 *
 * Carried as its own error for the same reason AuthOverloadedError is: it has to
 * be answerable BEFORE the generic auth branch, and it must be impossible to
 * mistake for a value meaning "authenticated" or "no such credential".
 */
export class AuthUnavailableError extends Error {
  readonly code = 'auth_unavailable';
  constructor(readonly cause: unknown) {
    super('the credential could not be verified — the database is unavailable');
    this.name = 'AuthUnavailableError';
  }
}

export type AuthLane = 'user' | 'internal' | 'session';

// Lanes, not one shared cap. 'internal' is RESERVED so that a /v1 flood can
// never starve host-agent authentication: if the fleet cannot authenticate, the
// CP stops processing heartbeats and starts marking hosts lost, which is the
// exact failure this whole change exists to prevent.
const LANE_ENV: Record<AuthLane, [string, number]> = {
  user: ['PT_AUTH_MAX_CONC', 24],
  internal: ['PT_AUTH_MAX_CONC_INTERNAL', 8],
  session: ['PT_AUTH_MAX_CONC_SESSION', 12],
};

// Bounded waiter queue. An unbounded queue is just the pool queue with extra
// steps: it converts a concurrency problem into a memory problem.
const MAX_WAITERS = 128;
// A short grace so a normal burst rides through instead of shedding at the
// first contention. Longer than this and the client has usually gone.
const WAIT_GRACE_MS = 300;

interface Waiter {
  resolve: () => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  done: boolean;
}

interface LaneState {
  inFlight: number;
  waiters: Waiter[];
}

const lanes: Record<AuthLane, LaneState> = {
  user: { inFlight: 0, waiters: [] },
  internal: { inFlight: 0, waiters: [] },
  session: { inFlight: 0, waiters: [] },
};

function laneCap(lane: AuthLane): number {
  const [name, dflt] = LANE_ENV[lane];
  const raw = process.env[name];
  if (raw === undefined || raw === '') return dflt;
  const n = parseInt(raw, 10);
  // 0 = unlimited: the kill switch, usable without a restart of anything else.
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

const shed: Record<AuthLane, number> = { user: 0, internal: 0, session: 0 };

/** Shed counters per lane, exported for /metrics. */
export function authSemaphoreCounters(): Record<AuthLane, number> {
  return { ...shed };
}

/** Test-only: current in-flight count for a lane. */
export function __inFlightForTest(lane: AuthLane): number {
  return lanes[lane].inFlight;
}
/** Test-only: reset all lane state between cases. */
export function __resetLanesForTest(): void {
  for (const l of Object.keys(lanes) as AuthLane[]) {
    for (const w of lanes[l].waiters) { clearTimeout(w.timer); w.done = true; }
    lanes[l] = { inFlight: 0, waiters: [] };
    shed[l] = 0;
  }
}

function release(lane: AuthLane): void {
  const st = lanes[lane];
  // Hand the slot straight to the next live waiter instead of decrementing and
  // letting it re-race: otherwise a waiter can time out while a slot sits free.
  while (st.waiters.length) {
    const w = st.waiters.shift()!;
    if (w.done) continue;
    w.done = true;
    clearTimeout(w.timer);
    w.resolve();
    return;
  }
  st.inFlight = Math.max(0, st.inFlight - 1);
}

function acquire(lane: AuthLane): Promise<void> | null {
  const cap = laneCap(lane);
  if (cap === 0) return null;                       // unlimited
  const st = lanes[lane];
  if (st.inFlight < cap) { st.inFlight += 1; return null; }
  if (st.waiters.length >= MAX_WAITERS) {
    shed[lane] += 1;
    throw new AuthOverloadedError(lane);
  }
  return new Promise<void>((resolve, reject) => {
    const w: Waiter = {
      resolve, reject, done: false,
      timer: setTimeout(() => {
        if (w.done) return;
        w.done = true;
        shed[lane] += 1;
        reject(new AuthOverloadedError(lane));
      }, WAIT_GRACE_MS),
    };
    st.waiters.push(w);
  });
}

/**
 * Run `fn` while holding a slot in `lane`.
 *
 * Throws AuthOverloadedError when the lane is saturated and the waiter queue or
 * the wait grace is exceeded. Always releases the slot, including when `fn`
 * throws. Callers map the error to 503 + Retry-After at their boundary.
 */
export async function withAuthSlot<T>(lane: AuthLane, fn: () => Promise<T>): Promise<T> {
  const wait = acquire(lane);          // may throw AuthOverloadedError
  if (wait) {
    // A queued waiter is handed an ALREADY-COUNTED slot by release(), so
    // inFlight is not incremented again here.
    await wait;                        // may reject with AuthOverloadedError
  }
  try {
    return await fn();
  } finally {
    release(lane);
  }
}
