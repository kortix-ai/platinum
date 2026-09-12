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
// So the shed is not free any more. Three things, in order of how much they do:
//
//   1. A DELAY before the refusal. This is the whole fix. It converts an
//      unbounded retry rate into a bounded one without needing the client to
//      cooperate: a client that retries instantly still cannot exceed
//      1/DELAY per connection. Jittered, because a fixed delay re-synchronises
//      every retrying client into one wavefront.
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

/** Base delay before a shed 503 is answered. Read per call — an incident dial. */
const DEFAULT_DELAY_MS = 250;

/**
 * Maximum number of shed responses that may be waiting on the brake at once.
 *
 * At the default 250 ms this bounds the brake's own footprint to roughly a
 * quarter-second of arrivals. Past it the brake stops braking rather than
 * growing, which is the direction that cannot make the failure worse.
 */
const DEFAULT_MAX_DELAYED = 512;

let delayed = 0;
let peakDelayed = 0;
let braked = 0;
let unbraked = 0;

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

/**
 * Retry-After for a shed response, in whole seconds, jittered over [1, 3].
 *
 * Whole seconds because that is all the header can carry. Jittered because the
 * failure mode of a correct client is worse than that of an incorrect one: every
 * client that honours a fixed `Retry-After: 1` returns in the same millisecond.
 */
export function shedRetryAfterSeconds(): number {
  return 1 + Math.floor(Math.random() * 3);
}

/**
 * Hold a shed response for a jittered interval, then resolve.
 *
 * Resolves immediately — never rejects, never throws — when the brake is
 * disabled or the delayed set is full. Safe to await on any refusal path.
 */
export async function brakeShed(): Promise<void> {
  const base = shedDelayMs();
  if (base === 0) { unbraked++; return; }
  if (delayed >= shedMaxDelayed()) { unbraked++; return; }
  delayed++;
  if (delayed > peakDelayed) peakDelayed = delayed;
  braked++;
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
} {
  return { delayed, peakDelayed, braked, unbraked, delayMs: shedDelayMs(), maxDelayed: shedMaxDelayed() };
}

export function __resetShedBrakeForTest(): void {
  delayed = 0; peakDelayed = 0; braked = 0; unbraked = 0;
}
