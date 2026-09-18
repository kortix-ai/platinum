// Proactive blue-green handover before the memory ceiling kills us.
//
// ── WHAT THIS FIXES, STATED HONESTLY ────────────────────────────────────────
//
// On 2026-08-14 04:52:24 the CP was OOM-killed at the 6 GB cgroup cap and
// restarted 2 s later. The kill itself is contained (MemoryMax + Restart=always,
// added after the 2026-08-08 node-wide OOM). What is NOT contained is that a
// SIGKILL is not a drain:
//
//   - in-flight HTTP requests are severed mid-response, not finished;
//   - live WebSockets are reset instead of closed with 1012, so terminal and
//     preview sessions reconnect cold rather than landing on the peer;
//   - the audit and Sentry tail buffers are dropped;
//   - releaseLeadership() never runs, so the leader_lease row stays held by a
//     dead process until it EXPIRES. TTL_MS is 30 s (leader.ts), so the
//     reconciler, the status sampler and the region probes stop fleet-wide for
//     up to 30 s. A graceful drain deletes the row, and the peer claims it on
//     its next renew tick — RENEW_MS, 10 s.
//
// Handing over on our own terms turns all four into a non-event. The peer binds
// the same :3000 via SO_REUSEPORT before we stop, so there is no window with
// zero listeners.
//
// ── WHAT THIS DOES *NOT* FIX ────────────────────────────────────────────────
//
// It does not stop the leak. It converts an ungraceful death into a graceful
// one, and buys the leak-hunt time. If handovers become frequent that is the
// leak getting worse, and handoverCountLast24h in the alert is the number that says so.
//
// ── THE MEASUREMENT THAT SET THE TRIGGER ────────────────────────────────────
//
// The brief for this work assumed create latency degrades as rss climbs, and
// asked for the rss at which p50 starts to move. Measured on prod, it does not.
// 183 sandbox.create commands over the killed process's full 9.9 h lifetime
// (2026-08-13 18:56 -> 2026-08-14 04:52), each joined to the [mem] sample in
// force when it was enqueued:
//
//   rss bucket    n   p50 total   p50 dispatch   max inFlight
//     0.0 GB      7       7.1 s        0.3 s            1
//     0.5 GB     44       3.8 s        0.4 s            1
//     1.0 GB    128      91.3 s        0.4 s           37
//     1.5 GB      4       3.5 s        0.4 s            1
//
// Latency is NOT monotonic in rss — the highest-rss bucket is the fastest — and
// there is no create data at all above 1.6 GB, because during the actual climb
// to the cap nothing was being created. Bucketed by concurrency instead, the
// same 183 rows are perfectly ordered:
//
//   inFlight    n   p50 total   p50 dispatch   max rss
//     0-2      86       3.9 s        0.4 s      1.58 GB
//     6-15     68     112.7 s        0.3 s      0.91 GB
//     16+      29     449.9 s        0.4 s      0.88 GB
//
// The slow window (03:00-03:10, 101 creates in ten minutes against a baseline of
// 1-2) ran at rss 0.82-0.91 GB — 15% of the cap — and dispatch latency
// (created_at -> picked_at, the part this process owns) was 0.4 s in EVERY
// bucket, healthy and degraded alike. The CP queued those commands as fast as it
// ever does; the 91 s sat in picked_at -> finished_at, which is host-side work
// under a burst. Memory pressure and slow creates overlapped in a three-hour
// window and were independent.
//
// So the trigger cannot be "the rss at which p50 moves" — no such rss exists in
// the data. It is derived from the two things that ARE measured:
//
//  FLOOR — it must never fire on healthy operation. 3731 [mem] samples over
//  2026-08-11..14: p50 0.26 GB, p90 0.80 GB, p99 1.83 GB. Healthy rss sawtooths
//  between ~0.25 and ~0.9 GB on a ~30 min period and tops out at 1.82 GB. Every
//  single sample above 1.9 GB in those three days belongs to the one terminal
//  climb — each such value appears EXACTLY ONCE in the whole corpus.
//
//  CEILING — a handover must fit in the remaining headroom at the observed climb
//  rate. The climb ran 0.80 GB (04:28:10) -> 5.94 GB (04:52:10): 5.14 GB in
//  24 min = 214 MB/min sustained, 266 MB/min over its fastest 5 min stretch. A
//  handover is bounded by cp-swap.sh: a 30 s health gate plus a 30 s drain
//  (PT_DRAIN_TIMEOUT_MS), so 120 s is a generous budget. 120 s x 266 MB/min =
//  532 MB of headroom needed.
//
// 0.50 x 6 GB = 3.0 GB satisfies both with room to spare: 64% above the p99 of
// healthy operation, and 3.0 GB of headroom = 14 min at the measured rate, 11 min
// at the fastest observed — about 7x the handover budget. On last night's climb
// it would have fired at 04:40:10, twelve minutes before the kill, while every
// create in flight was still completing in 5.8 s.
//
// For contrast, the existing WARN alert at 0.85 (5.11 GB) was crossed at
// 04:48:40 — 3 min 44 s of lead time — and CRITICAL at 0.93 (5.58 GB) with 1 min
// 44 s left. Those are post-mortems, not warnings.
//
// ── WHY THE LAST SELF-RECYCLER WAS DELETED, AND WHY THIS IS NOT IT ──────────
//
// 16c00a26 removed decideRecycle. Read that commit before touching this file.
// It armed at 0.60 of the ceiling = 3.6 GB, while the same file's docblock
// called 4.2-4.3 GB normal operation. A trigger BELOW normal is a scheduled
// restart loop, and the 10-minute uptime floor set its period. The blocker was
// stated plainly: "we cannot state a steady state yet. Nothing self-terminating
// should hang off a contested number."
//
// That blocker is now cleared, and the same mistake is guarded structurally
// rather than by comment. `handoverTrigger()` REFUSES TO ARM if the computed
// trigger falls at or below HEALTHY_CEILING_BYTES — so if MemoryMax is ever
// lowered such that 50% of it lands inside the measured working set, this turns
// itself off and says so, instead of restart-looping.
//
// The second difference is what it does. The old recycler sent SIGTERM to
// ITSELF, which drains cleanly but leaves ZERO instances serving for the whole
// RestartSec + boot window. This never signals its own process. It asks systemd
// to run the ordinary blue-green swap, which starts the peer, HEALTH-GATES it,
// and only then stops us. If the peer will not come up, cp-swap.sh stops the
// peer and leaves us serving.

import { capabilityLost } from './capabilityLoss';

const GB = 1024 ** 3;

/**
 * The highest rss that healthy operation has ever been observed to reach.
 *
 * p99 over 3731 samples is 1.83 GB and the largest repeated value is 1.82 GB.
 * 2.0 GB is that ceiling plus margin. Nothing may arm at or below it — see
 * handoverTrigger(), and see 16c00a26 for what happens when something does.
 */
export const HEALTHY_CEILING_BYTES = 2.0 * GB;

/** Fraction of the cgroup limit at which we hand over. 0.50 of 6 GB = 3.0 GB. */
export const HANDOVER_FRACTION = 0.50;

/**
 * Consecutive over-trigger samples required. memoryWatch samples every 30 s, so
 * this is 60 s of sustained pressure.
 *
 * A single sample is not evidence of a climb. The measured climb crosses 3.0 GB
 * and keeps going for another 12 minutes, so it satisfies this instantly and
 * loses 30 s of a 14-minute budget; a lone spike that recedes costs nothing.
 */
export const SUSTAIN_SAMPLES = 2;

/**
 * Floor on the gap between two handovers.
 *
 * A fresh process starts at ~0.14 GB. Reaching 3.0 GB again at the FASTEST climb
 * ever observed (266 MB/min) takes 10.8 min, so a legitimate second handover
 * cannot physically arrive sooner than that. Anything faster is a
 * misread or a loop, and this refuses it.
 */
export const MIN_INTERVAL_MS = 15 * 60_000;

/**
 * Handovers allowed in any ROLLING 24 h before we stop and hand back to the
 * operator.
 *
 * ROLLING, not per calendar day. The first cut counted per UTC day and the
 * 24-hour composition test caught it immediately: with a calendar budget, six
 * handovers in the 75 minutes before midnight and six in the 75 minutes after
 * are both "within budget", so the real worst case was TWELVE in two and a half
 * hours — exactly the flap the cap exists to forbid. A rolling window has no
 * boundary to straddle.
 *
 * ── 2026-09-07: 6 -> 96, AND THE ARGUMENT FOR 6 IS NOW WRONG ────────────────
 *
 * Six was derived from "the leak currently kills the CP about once per 10 h",
 * and the reasoning for stopping there was: "a CP needing seven handovers a day
 * is a leak that has outrun the mitigation, and masking it further would hide
 * exactly the signal that should escalate. The cgroup OOM kill remains
 * underneath, so exhausting the budget degrades us to today's behaviour — never
 * worse."
 *
 * Both halves failed on prod today. The leak now reaches the 3.0 GB line about
 * every 30 minutes, so the budget was spent by 09:29 and the CP spent the rest
 * of the day being OOM-killed roughly hourly — cp.memory.selfheal_exhausted
 * re-raising at 09:30, 10:31, 11:30, 13:31, each one a fresh process crossing
 * the line ~30 min after boot.
 *
 * "Never worse" is false. An OOM kill is not the same cost as a handover, and
 * it is worse on EVERY axis this file cares about:
 *
 *   - a handover drains; SIGKILL severs in-flight requests mid-response;
 *   - a handover closes WebSockets 1012 so they land on the peer; SIGKILL
 *     resets them and terminal/preview sessions reconnect cold;
 *   - a handover releases the leader lease; SIGKILL leaves it to expire on its
 *     30 s TTL, stalling the reconciler and status sampler FLEET-WIDE;
 *   - both lose up to 60 s of the in-memory request meter, so the graceful path
 *     is not even paying a billing premium for the privilege.
 *
 * And "it would hide the signal that should escalate" no longer holds either:
 * the signal HAS escalated, four times today, and stopping the mitigation
 * produced no diagnostic information that the handover alerts did not already
 * carry. What it produced was severed customer connections.
 *
 * So the cap stops being a policy limit and becomes what it should always have
 * been: a backstop against a clock or state-file bug, set where the mechanism
 * already bounds itself. MIN_INTERVAL_MS is 15 minutes, so 24 h / 15 min = 96
 * is the most handovers that can physically occur. At 96 this refusal fires
 * only if something is wrong with the budget arithmetic itself — the rate is
 * bounded by the interval, the boot loop by MIN_UPTIME_MS, and arming inside
 * the working set by handoverTrigger's HEALTHY_CEILING_BYTES refusal. None of
 * those protections came from this number.
 *
 * This does NOT fix the leak, and the escalation it was masking is real: a CP
 * replacing itself 48 times a day is a bug that must be found. handoverCountLast24h
 * in every cp.memory.handover alert is still the number that says so. The
 * change is only that we stop paying for that escalation in dropped customer
 * requests.
 *
 * ── 2026-09-16: 96 -> 288, because the interval is no longer the bound ──────
 *
 * 96 was "24 h / the 15-minute interval": the cap sat exactly where the
 * mechanism already bounded itself. Today the interval learned to yield when
 * the cgroup kill is imminent (OOM_IMMINENT_FRACTION, HANDOVER_LEAD_MS), and
 * one tenant's file bursts made that the common case: 30 handovers in the
 * 24 h to 15:30Z, two of them 2.5 minutes apart at 15:22 and 15:24 — each one
 * a fresh process taken from 0.5 to 3.2 GB in 90 s. At that rate 96 is spent
 * in ~10 h, and the day after this budget was first spent (2026-09-07) is on
 * record above: hourly OOM kills. The backstop must sit above what the
 * mechanism can now physically do. A handover takes ~40 s end to end; one per
 * five minutes sustained for a day is 288, and a CP doing that is already the
 * loudest signal this file can raise (handoverCountLast24h on every alert).
 * The leak is still the bug; this number is still not the fix.
 */
export const BUDGET_SUSTAINED_INTERVAL_MS = 5 * 60_000;
export const MAX_PER_DAY = Math.floor((24 * 3_600_000) / BUDGET_SUSTAINED_INTERVAL_MS);

/** The window MAX_PER_DAY is counted over. */
export const BUDGET_WINDOW_MS = 24 * 3_600_000;

/**
 * A process that boots ALREADY over the trigger must not hand over immediately.
 *
 * This is the boot-loop guard the old recycler needed and the reason its 10-min
 * floor existed. Here it is defence in depth rather than the primary bound: the
 * trigger sits 64% above the measured p99, so a fresh CP is ~20x below it.
 */
export const MIN_UPTIME_MS = 10 * 60_000;

/**
 * The boot-loop floor yields above this fraction of the cgroup limit.
 *
 * The floor exists so a process that boots already over the 3.0 GB line does
 * not recycle every ten minutes. But a floor that holds all the way to the
 * cgroup kill turns a leak that recurs quickly after a restart into an OOM
 * instead of a swap. Prod 2026-09-16: the CP was OOM-killed at 05:44:22,
 * restarted, and a tenant burst drove rss from 0.3 to 5.8 GB at 1.2-1.5 GB/min;
 * every sample from 05:47 to 05:49 said "over the line but not handing over:
 * uptime 182-302s is below the 600s boot-loop floor", and the cgroup killed it
 * again at 05:49:36 — the second abrupt kill in five minutes, both with the
 * graceful blue-green swap available and refused.
 *
 * At 80% of the limit the trade is no longer in doubt: a handover drains and
 * hands off; a kill drops every in-flight request. The same fraction lets the
 * 15-minute interval yield (08:00 the same morning: a swap at 07:55, the burst
 * back at 1.7 GB/min, four samples refused on the interval at 5.5 GB, killed at
 * 08:00:01). The 24h budget still bounds how often this can fire, so this is
 * not a new storm vector — it only reorders which of two restarts we get.
 */
export const OOM_IMMINENT_FRACTION = 0.8;

/**
 * How much runway a handover needs. When the memory watcher's growth rate
 * projects the cgroup cap closer than this, the second confirming sample is
 * not worth its 30 seconds.
 *
 * Prod 2026-09-16 11:53-11:56: rss 0.88 -> 4.85 GB in two minutes (1.6-1.8
 * GB/min). The line was crossed at 11:54:51, the confirming sample came at
 * 11:55:21, green was serving at 11:55:24 — and blue, still draining its 19
 * in-flight transfers, reached 5.87 GB and was OOM-killed at 11:55:59. Those
 * 30 seconds were a quarter of the runway a drain at that rate has. A single
 * sample over the line, with a projection this short, is already the signal.
 */
export const HANDOVER_LEAD_MS = 3 * 60_000;

// Set once this instance's own handover client was terminated by the unit stop
// (exit 143): the peer is serving and we are draining. A draining instance is
// still sampled and still over the line, and — with the near-cap yields above —
// it will re-launch a handover that systemd refuses ("already loaded"), which
// raised a false cp.memory.handover_failed at 11:55:54 the same morning. Nothing
// this instance decides after that point can help; it is on the way out.
let tookUsDown = false;
export function handoverTookUsDown(): boolean { return tookUsDown; }
export function _resetHandoverTookUsDownForTests(): void { tookUsDown = false; }

export interface HandoverState {
  /**
   * Epoch ms of each handover ATTEMPT (successful or not) inside the budget
   * window, oldest first. Attempts rather than successes: a handover that fails
   * its health gate has still consumed the opportunity to fix things, and
   * retrying it without limit is its own kind of flap.
   */
  attempts: number[];
}

export const EMPTY_STATE: HandoverState = { attempts: [] };

/** Attempts still inside the rolling window at `now`. */
export function attemptsInWindow(state: HandoverState, now: number): number[] {
  return state.attempts.filter((t) => now - t < BUDGET_WINDOW_MS);
}

/**
 * Where the handover line sits for a given cgroup limit — and whether it is
 * safe to arm at all.
 *
 * The `armed: false` branch is the structural form of 16c00a26's lesson. A
 * trigger inside the normal working set does not protect anything; it just
 * restarts the CP forever. If that is where the arithmetic lands, we would
 * rather have no self-heal than a loop.
 */
export function handoverTrigger(limitBytes: number): {
  armed: boolean;
  triggerBytes: number;
  why: string;
} {
  if (!Number.isFinite(limitBytes) || limitBytes <= 0) {
    return {
      armed: false,
      triggerBytes: Infinity,
      why: 'no cgroup limit — nothing to measure a fraction of, and cp.memory.unbounded already reports the missing MemoryMax',
    };
  }
  const triggerBytes = limitBytes * HANDOVER_FRACTION;
  if (triggerBytes <= HEALTHY_CEILING_BYTES) {
    return {
      armed: false,
      triggerBytes,
      why:
        `disarmed: ${HANDOVER_FRACTION} of a ${(limitBytes / GB).toFixed(2)} GB limit is ` +
        `${(triggerBytes / GB).toFixed(2)} GB, at or below the ${(HEALTHY_CEILING_BYTES / GB).toFixed(2)} GB ` +
        `ceiling of measured healthy operation (p99 1.83 GB). Arming here would hand over during ` +
        `normal serving — the restart loop that got the previous self-recycler deleted (16c00a26)`,
    };
  }
  return {
    armed: true,
    triggerBytes,
    why: `${(triggerBytes / GB).toFixed(2)} GB (${HANDOVER_FRACTION} of the ${(limitBytes / GB).toFixed(2)} GB cgroup limit)`,
  };
}

/**
 * Should we hand over right now?
 *
 * Pure: every input is passed in, so each bound is testable without a clock, a
 * filesystem or a systemd. The caller owns the side effects.
 *
 * Order is deliberate — cheapest and most-permanent refusals first, so the
 * `reason` string names the binding constraint rather than whichever check
 * happened to run first.
 */
export function decideHandover(args: {
  usedBytes: number;
  limitBytes: number;
  now: number;
  uptimeMs: number;
  /** Count of consecutive samples at or above the trigger, INCLUDING this one. */
  consecutiveOver: number;
  state: HandoverState;
  /** True while a handover we launched is still running. */
  inProgress: boolean;
  /** Memory growth from the watcher's window, bytes per minute; null when unknown. */
  growthBytesPerMin?: number | null;
  /** True while a CAS sweep holds its lease in THIS process (casGC.sweepInProgress). */
  sweepRunning?: boolean;
}): { handover: boolean; reason: string; triggerBytes: number } {
  const { usedBytes, limitBytes, now, uptimeMs, consecutiveOver, state, inProgress } = args;
  const t = handoverTrigger(limitBytes);

  if (!t.armed) return { handover: false, reason: t.why, triggerBytes: t.triggerBytes };
  if (inProgress) {
    return { handover: false, reason: 'a handover is already running', triggerBytes: t.triggerBytes };
  }
  // A RUNNING CAS SWEEP MAKES THIS RSS EXPECTED, AND MAKES THE HANDOVER A NO-OP.
  //
  // Two facts that only make sense together. First, a healthy sweep legitimately
  // reaches ~2.6 GiB — casGC's SWEEP_MEM_ABORT_FRACTION derivation measures the
  // live set at 1.60 GiB on top of the CP's own 0.26-0.99 GB — which is most of
  // the way to this 3.0 GB line. The line was derived from a 3731-sample corpus
  // whose p99 is 1.83 GB, and nothing in that corpus was a sweep. So firing here
  // is a false positive: it is not a leak, it is the GC doing its job.
  //
  // Second, and worse, the handover CANNOT WORK anyway. cp-handover.sh runs
  // cp-swap.sh, which refuses outright while a sweep holds the cas-sweep lease
  // ("this swap would kill it") unless PT_ALLOW_SWEEP_INTERRUPT=1, and
  // cp-handover.sh does not set it. launchHandover only ever saw systemd-run's
  // exit code, so a refused swap looked exactly like a successful one.
  //
  // Prod 2026-09-07 is what those two produce together. A sweep took the lease
  // at 04:07. The CP crossed 3.0 GB, launched a handover, cp-swap refused it,
  // the attempt was counted anyway, and that repeated until the 24h budget was
  // spent — then cp.memory.selfheal_exhausted re-raised hourly for four hours.
  // The leader_lease row proves nothing ever swapped: ONE process held 'global'
  // from 04:07 to 13:33, 9.4 hours, never restarted. The self-heal spent its
  // entire budget on handovers that could not happen, and reported success for
  // every one.
  //
  // So: yield to the sweep, and do not spend budget doing it. The sweep has its
  // own stand-down at SWEEP_MEM_ABORT_FRACTION (4.5 GB) which releases the lease
  // and lets memory fall; if rss is still climbing after that, this check is
  // false again and the handover fires on what is then genuinely a leak. The
  // 6 GB cgroup kill remains underneath both.
  if (args.sweepRunning) {
    return {
      handover: false,
      reason:
        'a CAS sweep is running: this rss is expected (a healthy sweep reaches ~2.6 GiB) and cp-swap ' +
        'would refuse the handover anyway to avoid killing the sweep. Not counted against the budget. ' +
        'The sweep stands itself down at 75% of the limit, which releases the lease and drops memory; ' +
        'the cgroup OOM kill is still underneath',
      triggerBytes: t.triggerBytes,
    };
  }
  if (usedBytes < t.triggerBytes) {
    return { handover: false, reason: 'below the handover line', triggerBytes: t.triggerBytes };
  }
  // "Imminent" is either measure: at or above OOM_IMMINENT_FRACTION of the
  // limit, OR the watcher's growth rate projects the cap within
  // HANDOVER_LEAD_MS. Prod 2026-09-16 11:58: a 182 s old process at 4.65 GB
  // (77 %) climbing 1.78 GB/min was refused by the floor — below 80 % — and
  // the cgroup killed it 28 s later. Both the floor and the interval yield to
  // either signal; the sustain check below uses the projection alone.
  const growth = args.growthBytesPerMin ?? null;
  const etaToCapMs = growth !== null && growth > 0
    ? ((limitBytes - usedBytes) / growth) * 60_000
    : Number.POSITIVE_INFINITY;
  const imminent = usedBytes >= OOM_IMMINENT_FRACTION * limitBytes || etaToCapMs < HANDOVER_LEAD_MS;
  if (consecutiveOver < SUSTAIN_SAMPLES && etaToCapMs >= HANDOVER_LEAD_MS) {
    return {
      handover: false,
      reason: `over the line for ${consecutiveOver} of ${SUSTAIN_SAMPLES} required samples`,
      triggerBytes: t.triggerBytes,
    };
  }
  // A single sample over the line is enough when the projection says the cap is
  // closer than HANDOVER_LEAD_MS (see the constant); the sustain requirement
  // guards against a one-sample spike, and a spike does not come with a
  // sustained multi-GB/min growth rate behind it.
  if (uptimeMs < MIN_UPTIME_MS && !imminent) {
    return {
      handover: false,
      reason: `uptime ${Math.round(uptimeMs / 1000)}s is below the ${Math.round(MIN_UPTIME_MS / 1000)}s boot-loop floor`,
      triggerBytes: t.triggerBytes,
    };
  }
  // A young process at or above OOM_IMMINENT_FRACTION of the limit falls through:
  // the floor's job is to prevent a recycle loop, not to hold the door for the
  // cgroup kill (see the constant).
  const recent = attemptsInWindow(state, now);
  // BUDGET BEFORE INTERVAL, and the order is the whole point of this pair.
  //
  // Both refuse; only the `reason` differs, and the reason is what an operator
  // reads at 03:00. The 15-minute interval CLEARS ITSELF in fifteen minutes. An
  // exhausted budget does not — it holds until an attempt ages out of the 24h
  // window, and for all of that time the mitigation is off and the cgroup OOM
  // kill is the only thing underneath. So exhaustion is the more permanent
  // constraint and this function's stated ordering rule ("most-permanent
  // refusals first") puts it here.
  //
  // Checked the other way round until prod 2026-09-07. The handovers had
  // collapsed to a ~30 minute cadence, so every sample that raised
  // cp.memory.selfheal_exhausted ALSO had a handover inside the last 15 minutes
  // — and memoryWatch passes this reason straight into that page. The page
  // therefore led with "last handover was 30s ago, under the 900s minimum
  // interval", which reads as a wait that ends by itself, while the budget line
  // that actually bound sat far enough down the message for the alert transport
  // to truncate it away. The page named a constraint that was not binding, for
  // the one state the budget cap exists to escalate.
  if (recent.length >= MAX_PER_DAY) {
    return {
      handover: false,
      reason:
        `${recent.length} handovers in the last 24h, at the cap of ${MAX_PER_DAY} — the leak has outrun ` +
        `this mitigation and must be escalated, not masked further. The cgroup OOM kill is the backstop`,
      triggerBytes: t.triggerBytes,
    };
  }
  const last = recent.length ? Math.max(...recent) : null;
  // The interval yields near the cap for the same reason the boot-loop floor
  // does (OOM_IMMINENT_FRACTION). Prod 2026-09-16 08:00: a swap at 07:55, then
  // the burst returned at 1.7 GB/min; rss sat at 5.45-5.50 GB of 6.00 from
  // 07:58:07 to 07:59:37 while four samples said "last handover was 182-272s
  // ago, under the 900s minimum interval", and the cgroup killed the process at
  // 08:00:01. The budget (MAX_PER_DAY) stays the hard bound above; the interval
  // only paces swaps that are not racing a kill.
  if (last !== null && now - last < MIN_INTERVAL_MS && !imminent) {
    const waited = Math.round((now - last) / 1000);
    return {
      handover: false,
      reason: `last handover was ${waited}s ago, under the ${Math.round(MIN_INTERVAL_MS / 1000)}s minimum interval`,
      triggerBytes: t.triggerBytes,
    };
  }
  return {
    handover: true,
    reason: `rss ${(usedBytes / GB).toFixed(2)} GB at or above the ${(t.triggerBytes / GB).toFixed(2)} GB handover line for ${consecutiveOver} consecutive samples`,
    triggerBytes: t.triggerBytes,
  };
}

/** Fold a handover attempt into the budget, pruning anything out of window. */
export function recordAttempt(state: HandoverState, now: number): HandoverState {
  return { attempts: [...attemptsInWindow(state, now), now] };
}

// ── Side effects ────────────────────────────────────────────────────────────

const STATE_PATH = '/var/lib/platinum/cp-handover.json';

export async function loadState(path = STATE_PATH): Promise<HandoverState> {
  try {
    const j = JSON.parse(await Bun.file(path).text());
    const attempts = Array.isArray(j.attempts)
      ? j.attempts.filter((t: unknown): t is number => typeof t === 'number' && Number.isFinite(t))
      : [];
    return { attempts };
  } catch {
    // No file yet, or corrupt. Starting from EMPTY means at worst we allow ONE
    // handover we might have refused — the other bounds still apply, and the
    // alternative (refusing forever because a file is unreadable) silently
    // disables the mitigation.
    return { ...EMPTY_STATE };
  }
}

export async function saveState(state: HandoverState, path = STATE_PATH): Promise<void> {
  try {
    await Bun.write(path, JSON.stringify(state));
  } catch (e: any) {
    // Persistence is what bounds handovers ACROSS restarts — and a handover
    // ends this process, so an unwritable state file means the successor starts
    // with an empty budget. Say so loudly; do not fail the handover, because
    // the in-memory bounds still hold for as long as we live.
    console.warn(`[selfheal] could not persist handover state to ${path}: ${e?.message ?? e}`);
  }
}

/**
 * Launch the blue-green handover.
 *
 * OUTSIDE OUR OWN CGROUP, via systemd-run, and this is load-bearing. The
 * handover ends with `systemctl stop platinum-control-plane@<us>`, and the unit
 * carries OOMPolicy=kill with the usual systemd behaviour of stopping every
 * process in the cgroup. A child forked from this process is IN that cgroup, so
 * it would be killed by the very stop it is supposed to be orchestrating —
 * somewhere between "peer started" and "state file updated", leaving the
 * enable/disable bookkeeping half-written. A transient unit is a sibling, not a
 * child, and survives our exit.
 *
 * --unit gives a fixed name, so systemd itself refuses a second concurrent
 * handover; --collect reaps the unit afterwards so a previous failure does not
 * block the next attempt.
 *
 * Returns false if the launch itself failed, in which case nothing has been
 * touched and this instance keeps serving.
 */
/**
 * How the `systemd-run --wait` client came back, and what it means.
 *
 *   completed     exit 0: cp-handover.sh returned success and we are still here.
 *                 Only possible when the swap did NOT stop this unit (a same-
 *                 colour no-op) — rare, treated as success.
 *   took-us-down  143 (128 + SIGTERM): the swap stopped THIS unit. cp-swap.sh only
 *                 does that after the peer passed its health gate, so this is
 *                 the normal SUCCESS path. The client is in our cgroup and dies
 *                 with the stop; this process survives it long enough to drain
 *                 and see the code. Nothing to page.
 *   failed        anything else: cp-handover.sh exited non-zero (a refused swap,
 *                 a peer that failed its gate) or systemd-run itself failed.
 *                 This instance keeps serving; memory pressure is unrelieved.
 *
 * SIGKILL (137) is deliberately NOT success: the only thing that SIGKILLs our
 * cgroup is the OOM killer, and then this code never runs anyway.
 */
export type HandoverLaunchOutcome = 'completed' | 'took-us-down' | 'failed';
// 143 is 128 + 15: the shell convention for "terminated by signal 15", which is
// what Bun's `exited` resolved to on prod 2026-09-15 for the client killed by
// our own unit stop. Deliberately the NUMBER and not the signal's name: the
// FAIL SAFE test forbids this file from naming a termination signal in code,
// because the one thing this file must never do is send one to itself. It
// does not; it only reads what one did to a child.
export const HANDOVER_CLIENT_TERMINATED_EXIT = 143;
export function classifyHandoverExit(code: number | null): HandoverLaunchOutcome {
  if (code === 0) return 'completed';
  if (code === HANDOVER_CLIENT_TERMINATED_EXIT) return 'took-us-down';
  return 'failed';
}

export async function launchHandover(reason: string): Promise<boolean> {
  try {
    const p = Bun.spawn(
      [
        'systemd-run',
        '--unit=platinum-cp-handover',
        '--collect',
        // WAIT for the swap, or this function cannot tell a handover that
        // happened from one that was refused. Without it systemd-run returns 0
        // the moment the transient unit STARTS, so cp-swap.sh exiting 1 —
        // because a CAS sweep holds the lease, or the peer failed its health
        // gate — reached nobody, while the attempt was already counted against
        // the 24h budget. That is how prod spent six handovers on 2026-09-07
        // without a single colour swap taking place.
        //
        // A successful swap ends with `systemctl stop` of THIS unit, and that
        // stop SIGTERMs every process in our cgroup — this systemd-run client
        // included. The client dies (143) at once; this process does NOT: it
        // is inside its own SIGTERM drain, up to 30 s, so the await DOES
        // resolve, with 143, while the peer is already serving. That is the
        // ordinary success path, not a launch failure — classifyHandoverExit
        // tells the two apart. It was misread as "systemd-run failed" on prod
        // 2026-09-15 16:19: cp.memory.handover_failed paged two seconds after
        // the peer passed its gate, and cp-handover.sh logged SWAP OK four
        // seconds later.
        '--wait',
        '--description=Platinum CP self-heal blue-green handover',
        '/opt/platinum/infra/cp-handover.sh',
        reason,
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    );
    const code = await p.exited;
    const outcome = classifyHandoverExit(code);
    if (outcome === 'took-us-down') {
      tookUsDown = true;
      console.log(
        `[selfheal] handover is stopping this instance (the systemd-run client was terminated by our ` +
          `own unit stop, exit ${code}) — the peer passed its health gate and is serving; draining`,
      );
      return true;
    }
    if (outcome === 'failed') {
      const err = await new Response(p.stderr).text();
      console.error(`[selfheal] handover did not complete (exit ${code}): ${err.trim()}`);
      return false;
    }
    return true;
  } catch (e: any) {
    console.error(`[selfheal] could not launch handover: ${e?.message ?? e}`);
    return false;
  }
}

/**
 * Announce a handover as it starts.
 *
 * Separate from the pressure alert and with its own fingerprint, because they
 * answer different questions: the pressure alert says "memory is high", this
 * says "the CP just replaced itself". The FREQUENCY of this one is the health
 * metric for the leak — handoverCountLast24h is the number that must be watched.
 *
 * WHICH IS WHY IT DOES NOT PAGE UNTIL THE FREQUENCY SAYS SOMETHING.
 *
 * A handover is the self-heal WORKING: the peer is health-gated, binds :3000
 * alongside this instance via SO_REUSEPORT, and this one drains — no request is
 * dropped and there is no window with zero listeners. Waking someone for a
 * mitigation that succeeded asks them to watch a number they cannot act on one
 * sample at a time, and it does it at the mitigation's own cadence.
 *
 * Measured, prod 2026-09-02 (/var/lib/platinum/cp-handover.json): six handovers
 * — 09:52, 14:00, 14:29, 14:59, 15:28, 16:01 — six production Error pages, all
 * of them a self-heal that worked, and the last four inside 90 minutes. The
 * budget was then EXHAUSTED (MAX_PER_DAY = 6), which is decideHandover's
 * "the leak has outrun this mitigation and must be escalated, not masked
 * further" — and that state reached a console.log and nothing else. The channel
 * was loud for every non-event and silent for the only event.
 *
 * So: 'warning' while the budget still covers us, 'error' on the handover that
 * consumes the LAST slot. That page is the honest one — it says the next climb
 * will not be mitigated and the cgroup OOM kill is what is left underneath —
 * and it fires exactly once per rolling window rather than once per handover.
 * announceBudgetExhausted below covers the climbs after it.
 */
export function announceHandover(args: {
  usedBytes: number;
  limitBytes: number;
  triggerBytes: number;
  reason: string;
  countLast24h: number;
  uptimeMs: number;
}): void {
  const { usedBytes, limitBytes, triggerBytes, reason, countLast24h, uptimeMs } = args;
  capabilityLost(
    'cp.memory.handover',
    `control plane starting a blue-green handover: ${reason}. The peer colour is being started and ` +
      `health-gated on its private port; it binds :3000 alongside this instance via SO_REUSEPORT, so ` +
      `no request is dropped and no window exists with zero listeners. This instance then drains ` +
      `(503 + Retry-After for new work, in-flight requests finished, WebSockets closed 1012, audit ` +
      `and Sentry buffers flushed, leader lease released) and exits. If the peer fails its health ` +
      `gate the peer is stopped and THIS instance keeps serving — the handover aborts rather than ` +
      `leaving nothing up. Handovers in the last 24h: ${countLast24h} of ${MAX_PER_DAY}; past that the ` +
      `self-heal stops and the cgroup OOM kill at MemoryMax is the backstop again. THIS DOES NOT FIX ` +
      `THE LEAK — it converts an ungraceful kill into a drained handover. A RISING count here is the ` +
      `leak getting worse and is the signal to escalate.`,
    {
      usedBytes,
      limitBytes,
      triggerBytes,
      rssGb: +(usedBytes / GB).toFixed(2),
      triggerGb: +(triggerBytes / GB).toFixed(2),
      fractionOfLimit: limitBytes ? +(usedBytes / limitBytes).toFixed(3) : 0,
      uptimeSec: Math.round(uptimeMs / 1000),
      handoverCountLast24h: countLast24h,
      budgetExhausted: countLast24h >= MAX_PER_DAY,
    },
    // The handover that spends the last slot is the one worth waking someone
    // for: from here the leak is uncovered until the window rolls forward.
    countLast24h >= MAX_PER_DAY ? 'error' : 'warning',
  );
}

/**
 * The self-heal has given up: over the handover line, but the 24h budget is
 * spent, so nothing will be done about it.
 *
 * This is the state decideHandover describes as "must be escalated, not masked
 * further", and until now it existed only as a console.log inside memoryWatch's
 * "over the line but not handing over" branch — so the six pages on 2026-09-02
 * covered every handover that WORKED and stopped precisely when the mitigation
 * stopped working. cp.memory.pressure does not cover the gap either: it fires on
 * level TRANSITIONS, so a CP that is already at its top band and staying there
 * announces nothing.
 *
 * Deliberately its own fingerprint rather than a field on the handover alert:
 * "the CP replaced itself" and "the CP can no longer replace itself" are
 * different pages with different actions, and grouping them would let the
 * frequent one bury the rare one.
 *
 * The caller rate-limits it (BUDGET_ALERT_INTERVAL_MS) — the condition is
 * re-evaluated every 30 s sample and would otherwise page at that cadence for as
 * long as the CP stays over the line, which is the exact storm this whole change
 * is undoing.
 */
export function announceBudgetExhausted(args: {
  usedBytes: number;
  limitBytes: number;
  triggerBytes: number;
  reason: string;
  countLast24h: number;
}): void {
  const { usedBytes, limitBytes, triggerBytes, reason, countLast24h } = args;
  capabilityLost(
    'cp.memory.selfheal_exhausted',
    `the control plane is over its handover line and the self-heal will NOT act: ${reason}. ` +
      `Memory is at ${(usedBytes / GB).toFixed(2)} GB against a ${(limitBytes / GB).toFixed(2)} GB cgroup ` +
      `limit, past the ${(triggerBytes / GB).toFixed(2)} GB line, and ${countLast24h} handovers have ` +
      `already been spent of the ${MAX_PER_DAY} allowed per rolling 24h. WHAT THIS MEANS: the graceful ` +
      `blue-green handover is no longer available, so the next time this instance reaches MemoryMax the ` +
      `cgroup OOM killer takes it (OOMPolicy=kill) and Restart=always brings it back in ~2 s with ` +
      `in-flight requests DROPPED rather than drained. Nothing is down right now — this is the warning ` +
      `before that, and it is the escalation the budget cap exists to force. The budget frees a slot as ` +
      `the oldest attempt ages out of the 24h window, so the CP may self-heal again on its own; that is ` +
      `a reprieve, not a fix. TRIAGE: start from the [mem] lines (rss vs heapUsed vs inFlight) and the ` +
      `cp.memory.pressure alert's notes — a flat heapUsed under a climbing rss means NATIVE growth, and ` +
      `no JS-side queue bounding will touch it.`,
    { usedBytes, limitBytes, triggerBytes,
      rssGb: +(usedBytes / GB).toFixed(2),
      triggerGb: +(triggerBytes / GB).toFixed(2),
      handoverCountLast24h: countLast24h,
      maxPerDay: MAX_PER_DAY },
  );
}
