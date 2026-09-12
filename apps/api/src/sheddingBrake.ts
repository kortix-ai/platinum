// The brake on a shed response.
//
// THE MEASUREMENT THIS EXISTS FOR. The auth-lane shed answered
// `503 overloaded, retry` in about a millisecond. A client that is refused in a
// millisecond retries in a millisecond, so the refusal rate is set by how fast
// the control plane can refuse — which is very fast. Driven at concurrency 64
// the load generator reached 10,331 rps and collected 23,452 shed 503s, and the
// process's cgroup went 0.23 -> 0.98 -> 2.43 -> 3.96 -> 5.45 GB in four seconds
// and was OOM-killed at MemoryMax=6G. Concurrency 48 — a TOTAL wedge, zero
// successful requests — did not OOM, because nothing was churning. The control
// was inverted: the faster it shed, the faster it died.
//
// WHAT THE BRAKE IS AND IS NOT CREDITED WITH. A later paired experiment
// ablated it: with PT_SHED_DELAY_MS=0, and again with PT_SPAWN_TX_MAX=0 and
// platinum_shed_braked_total at 0 so the brake never fired, the control plane
// survived the same load anyway. What removed that collapse was the deferred
// capacity recompute unwedging the create pool — no wedge, no auth-lane
// saturation, no refusal storm. The brake is not what prevents an OOM, and at
// about 1,536 offered concurrency both arms are killed identically with it
// actively engaged. What it measurably delivers is roughly a third fewer shed
// 503s and a Retry-After a client can act on.
//
// So the shed is not free any more. Three things, in order of how much they do:
//
//   1. A DELAY before the refusal. This is the load-bearing part of the brake.
//      It converts an unbounded retry rate into a bounded one without needing
//      the client to cooperate: a client that retries instantly still cannot
//      exceed 1/DELAY per connection. Jittered, because a fixed delay
//      re-synchronises every retrying client into one wavefront.
//
//   2. A BOUND ON THE DELAYED SET. A delay holds the request object, its URL and
//      its socket alive for the duration, so an unbounded number of delayed
//      responses is its own memory problem — the one being fixed, arrived at
//      from the other side. Past the bound the brake degrades to answering
//      immediately: no worse than before, never worse than before.
//
//   3. A Retry-After the caller can act on, spread over a window so honouring it
//      de-synchronises rather than re-synchronises.
//
// WHAT THIS IS NOT. It is not a queue and it does not reserve anything. The
// request has already been refused when the brake runs; the brake only decides
// how quickly the caller is told. Nothing downstream is held: the semaphore slot,
// the pool connection and the transaction are all released before this is called.
//
// WHY IT IS NOT ONLY ABOUT THE SHED. The argument above is about the COST of a
// refusal, not about its status code, so it applies to every refusal decided
// from memory. The paired experiment that produced the numbers above was rerun
// with the shed braked, and the arm that survived still answered 148,245
// refusals in 60 s at up to 2,636 rps: 99.2% of them the per-org mutation 429,
// decided by an in-memory token bucket, answered in a p50 of 3 ms, every one
// carrying a constant `Retry-After: 1`. The brake had removed the amplifier
// from one lane and left it running in the lane beside it. So the brake takes a
// LANE, and every refusal a token bucket can produce without touching the
// database goes through it. A refusal must not be cheaper to produce than it is
// to provoke.
//
// WHAT DOES NOT BELONG HERE. A refusal that had to run a query to be decided
// (the per-org template quota, the create in-flight cap, `no capacity`) already
// paces itself at the cost of that query and is not in this class. Braking it
// would add latency without removing an amplifier.

/** Base delay before a refusal is answered. Read per call — an incident dial. */
const DEFAULT_DELAY_MS = 250;

/**
 * Maximum number of shed responses that may be waiting on the brake at once.
 *
 * At the default 250 ms this bounds the brake's own footprint to roughly a
 * quarter-second of arrivals. Past it the brake stops braking rather than
 * growing, which is the direction that cannot make the failure worse.
 *
 * MEASURED: THIS BOUND IS THE CEILING ON HOW MUCH THE BRAKE CAN HELP, and the
 * number is not abstract — the brake stops braking at exactly the offered
 * concurrency that equals it. On the paired rig at MemoryMax=2G, with every
 * refusal lane braked:
 *
 *   offered 512  → delayed_peak 512 (the bound, exactly), survives at 0.92 GB
 *   offered 768  → the bound truncates the brake, OOM-killed
 *   offered 768, PT_SHED_MAX_DELAYED=4096 → delayed_peak 768, survives at 1.28 GB
 *   offered 1280, PT_SHED_MAX_DELAYED=4096 → OOM-killed
 *
 * Holding MORE requests used LESS memory, because the alternative to holding
 * them is answering instantly and accepting far more. The same shift moved the
 * surviving concurrency from 512 to 1024 on the arm WITHOUT the 429 lane braked,
 * so this bound — not which lanes are covered — is what sets the OOM threshold.
 * The default is left where it is because one rig is not a fleet; what the
 * default now comes with is the instrument. Compare platinum_shed_delayed_peak
 * against platinum_shed_max_delayed: equal means the brake is truncated and
 * platinum_shed_unbraked_total is about to climb.
 */
const DEFAULT_MAX_DELAYED = 512;

/**
 * Which refusal is being braked.
 *
 * `shed`      — this process is overloaded and refused work it could not do:
 *               the auth-lane 503, the in-flight ceiling, the spawn-transaction
 *               cap. Nothing about the caller is wrong.
 * `ratelimit` — a limiter refused the caller specifically: the per-org mutation
 *               ceiling, the spawn buckets, the pre-auth gate, the per-sandbox
 *               exec flood guard, the per-host internal buckets.
 *
 * The label is for /metrics only; the brake treats both identically, because
 * what makes a refusal an amplifier is its cost, not its cause.
 */
export type RefusalLane = 'shed' | 'ratelimit';
const LANES: RefusalLane[] = ['shed', 'ratelimit'];

let delayed = 0;
let peakDelayed = 0;
let braked = 0;
let unbraked = 0;
const brakedByLane: Record<RefusalLane, number> = { shed: 0, ratelimit: 0 };
const unbrakedByLane: Record<RefusalLane, number> = { shed: 0, ratelimit: 0 };

function envInt(name: string, dflt: number): number {
  // Per call, never cached at module load: the same rule rateLimit.ts states,
  // for the same reason — this is a knob an operator reaches for DURING a flood.
  const raw = process.env[name];
  if (raw === undefined || raw === '') return dflt;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

/** Base delay in ms; `PT_SHED_DELAY_MS=0` disables the brake entirely. */
export const shedDelayMs = (): number => envInt('PT_SHED_DELAY_MS', DEFAULT_DELAY_MS);
export const shedMaxDelayed = (): number => envInt('PT_SHED_MAX_DELAYED', DEFAULT_MAX_DELAYED);

/** Window, in whole seconds, over which a Retry-After is spread. */
const RETRY_AFTER_SPREAD_S = 3;

/**
 * Retry-After for a refusal, in whole seconds, spread upward from `floorS`.
 *
 * Whole seconds because that is all the header can carry. Spread because the
 * failure mode of a correct client is worse than that of an incorrect one: every
 * client that honours a fixed `Retry-After: 1` returns in the same millisecond.
 *
 * UPWARD, never downward, and that is what makes this safe to put on a rate
 * limiter's refusal. A token bucket computes the moment it will have a token
 * again; answering EARLIER than that would hand back a number the caller can
 * honour exactly and still be refused, which trains clients to ignore the
 * header. So the limiter's own answer is the floor and the jitter is added on
 * top: a bucket that said 7 gets 7, 8 or 9, and its semantics are preserved.
 */
export function spreadRetryAfterSeconds(floorS: number): number {
  const floor = Number.isFinite(floorS) && floorS > 1 ? Math.ceil(floorS) : 1;
  return floor + Math.floor(Math.random() * RETRY_AFTER_SPREAD_S);
}

/** Retry-After for a shed, which has no limiter floor of its own: [1, 3]. */
export function shedRetryAfterSeconds(): number {
  return spreadRetryAfterSeconds(1);
}

/**
 * Hold a refusal for a jittered interval, then resolve.
 *
 * Resolves immediately — never rejects, never throws — when the brake is
 * disabled or the delayed set is full. Safe to await on any refusal path.
 *
 * The delayed-set bound is GLOBAL, deliberately not per lane: it exists to cap
 * the brake's own footprint, and a per-lane bound would multiply that footprint
 * by the number of lanes — reintroducing, in the brake, the memory problem the
 * brake exists to remove.
 */
export async function brakeShed(lane: RefusalLane = 'shed'): Promise<void> {
  const base = shedDelayMs();
  if (base === 0) { unbraked++; unbrakedByLane[lane]++; return; }
  if (delayed >= shedMaxDelayed()) { unbraked++; unbrakedByLane[lane]++; return; }
  delayed++;
  if (delayed > peakDelayed) peakDelayed = delayed;
  braked++; brakedByLane[lane]++;
  try {
    // ±50% jitter. A fixed delay would re-synchronise the retrying population
    // into one wavefront one delay later, which is the shape being damped.
    const ms = Math.round(base * (0.5 + Math.random()));
    await new Promise<void>((r) => setTimeout(r, ms));
  } finally {
    delayed = Math.max(0, delayed - 1);
  }
}

/** For /metrics and tests. */
export function shedBrakeCounters(): {
  delayed: number; peakDelayed: number; braked: number; unbraked: number; delayMs: number; maxDelayed: number;
  brakedByLane: Record<RefusalLane, number>; unbrakedByLane: Record<RefusalLane, number>;
} {
  return {
    delayed, peakDelayed, braked, unbraked, delayMs: shedDelayMs(), maxDelayed: shedMaxDelayed(),
    brakedByLane: { ...brakedByLane }, unbrakedByLane: { ...unbrakedByLane },
  };
}

export function __resetShedBrakeForTest(): void {
  delayed = 0; peakDelayed = 0; braked = 0; unbraked = 0;
  for (const l of LANES) { brakedByLane[l] = 0; unbrakedByLane[l] = 0; }
}
