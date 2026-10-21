// Circuit breaker per (upstream, model) for named-model inference.
//
// An upstream that keeps failing is skipped instead of being tried first on
// every request: each request would otherwise pay its failure (often a header
// timeout or a 429) before reaching a healthy step.
//
//   closed     — tried normally; outcomes are counted.
//   open       — skipped until the cooldown ends ("skipped_open" in the trail).
//   half_open  — the cooldown ended: exactly one request probes it. Success
//                closes the breaker; failure re-opens it with a doubled
//                cooldown (30 s → 5 min).
//
// Opens after OPEN_CONSECUTIVE consecutive failures while at least a quarter
// of the window failed, or when at least half of at least WINDOW_MIN requests
// in the last WINDOW_MS failed. (Consecutive alone opened at 1% under a burst:
// 5 of 481 concurrent requests met a 429, the whole chain moved to the next
// step and overloaded it — stress test 2026-10-22.) Only the half-open probe
// closes a breaker: requests already in flight when it opened that succeed
// afterwards say nothing about the next minute. A failure is a
// network error, a header timeout, a first-frame error, an unreadable body or a
// failover status (429, 5xx, 401/402/403/404/408/409/425). A request error
// (400/413/422) is the caller's, so it counts as a healthy answer.
//
// The breaker only reorders work: when every step of a chain is open, the
// request still tries them in order (the router never refuses because of it).
// State lives in this control-plane process: each node learns on its own
// traffic, which is enough to stop the bleeding within a few requests.

export type BreakerState = 'closed' | 'open' | 'half_open';

const OPEN_CONSECUTIVE = 5;
const WINDOW_MS = 30_000;
const WINDOW_MIN = 10;
// PT_INFERENCE_BREAKER_COOLDOWN_MS overrides the first cooldown (tests).
const cooldownMin = () => Number(process.env.PT_INFERENCE_BREAKER_COOLDOWN_MS) || 30_000;
const COOLDOWN_MAX_MS = 5 * 60_000;
const TRANSITIONS_KEPT = 50;

type Breaker = {
  state: BreakerState;
  consecutive: number;
  outcomes: Array<{ t: number; ok: boolean }>;
  until: number;
  cooldownMs: number;
  since: number;
  probing: boolean;
  lastFailure: string | null;
  lastFailureAt: number | null;
};

const breakers = new Map<string, Breaker>();
const transitions: Array<{ key: string; from: BreakerState; to: BreakerState; at: string; reason: string }> = [];

const keyOf = (upstream: string, model: string) => `${upstream}|${model}`;

function get(key: string, now: number): Breaker {
  let b = breakers.get(key);
  if (!b) {
    b = { state: 'closed', consecutive: 0, outcomes: [], until: 0, cooldownMs: cooldownMin(), since: now, probing: false,
      lastFailure: null, lastFailureAt: null };
    breakers.set(key, b);
  }
  return b;
}

function move(key: string, b: Breaker, to: BreakerState, now: number, reason: string): void {
  if (b.state === to) return;
  transitions.push({ key, from: b.state, to, at: new Date(now).toISOString(), reason });
  if (transitions.length > TRANSITIONS_KEPT) transitions.shift();
  console.warn(`[inference] breaker ${key}: ${b.state} → ${to} (${reason})`);
  b.state = to;
  b.since = now;
}

/** The state a request would see now, without claiming anything. */
export function breakerState(upstream: string, model: string, now = Date.now()): BreakerState {
  const b = breakers.get(keyOf(upstream, model));
  if (!b) return 'closed';
  if (b.state === 'open' && now >= b.until) return b.probing ? 'open' : 'half_open';
  if (b.state === 'half_open' && b.probing) return 'open';
  return b.state;
}

/**
 * May this request use the step? Closed: yes. Open: no. Half-open: yes for
 * exactly one request at a time (the probe); everyone else is told no until
 * the probe reports.
 */
export function breakerAllows(upstream: string, model: string, now = Date.now()): boolean {
  const key = keyOf(upstream, model);
  const b = get(key, now);
  if (b.state === 'closed') return true;
  if (b.state === 'open') {
    if (now < b.until) return false;
    move(key, b, 'half_open', now, 'cooldown over');
  }
  if (b.probing) return false;
  b.probing = true;
  return true;
}

/** What one attempt on the step came to. */
export function breakerRecord(upstream: string, model: string, ok: boolean, reason = 'failure', now = Date.now()): void {
  const key = keyOf(upstream, model);
  const b = get(key, now);
  b.outcomes.push({ t: now, ok });
  while (b.outcomes.length && b.outcomes[0]!.t < now - WINDOW_MS) b.outcomes.shift();
  if (ok) {
    b.consecutive = 0;
    if (b.state === 'half_open') {
      b.probing = false;
      b.cooldownMs = cooldownMin();
      b.outcomes = [{ t: now, ok: true }];
      move(key, b, 'closed', now, 'probe succeeded');
    }
    return;
  }
  b.consecutive += 1;
  b.lastFailure = reason;
  b.lastFailureAt = now;
  if (b.state === 'half_open') {
    b.probing = false;
    b.cooldownMs = Math.min(COOLDOWN_MAX_MS, b.cooldownMs * 2);
    b.until = now + b.cooldownMs;
    move(key, b, 'open', now, `probe failed: ${reason}`);
    return;
  }
  if (b.state === 'open') return;
  const failed = b.outcomes.filter((o) => !o.ok).length;
  const rate = failed / b.outcomes.length;
  const tripped = (b.consecutive >= OPEN_CONSECUTIVE && rate >= 0.25)
    || (b.outcomes.length >= WINDOW_MIN && rate >= 0.5);
  if (tripped) {
    b.until = now + b.cooldownMs;
    move(key, b, 'open', now, `${b.consecutive} consecutive / ${failed} of ${b.outcomes.length} in 30 s failed (${reason})`);
  }
}

/** An attempt that ended without telling us anything (the client left): frees a held probe. */
export function breakerRelease(upstream: string, model: string): void {
  const b = breakers.get(keyOf(upstream, model));
  if (b) b.probing = false;
}

/** Every breaker that has seen traffic on this node, and the recent transitions. */
export function breakerSnapshot(now = Date.now()) {
  return {
    breakers: [...breakers.entries()].map(([key, b]) => {
      const [upstream, model] = key.split('|') as [string, string];
      const window = b.outcomes.filter((o) => o.t >= now - WINDOW_MS);
      return {
        upstream, model, state: breakerState(upstream, model, now), since: new Date(b.since).toISOString(),
        reopens_at: b.state === 'open' ? new Date(b.until).toISOString() : null, cooldown_ms: b.cooldownMs,
        consecutive_failures: b.consecutive, window_requests: window.length, window_failures: window.filter((o) => !o.ok).length,
        last_failure: b.lastFailure, last_failure_at: b.lastFailureAt ? new Date(b.lastFailureAt).toISOString() : null,
      };
    }),
    transitions: [...transitions].reverse(),
  };
}

export function __resetBreakersForTest(): void {
  breakers.clear();
  transitions.length = 0;
}
