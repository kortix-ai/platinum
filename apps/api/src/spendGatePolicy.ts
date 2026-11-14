/**
 * How long a cached spend-limit verdict may be trusted, shared by the org gate
 * (spendLimits.ts) and the per-member gate (userSpendLimits.ts).
 *
 * Every process refreshes both caches once a minute — the leader as part of the
 * sampler sweep, everyone else through startSpendLimitRefresher. Ten missed
 * refreshes is not a blip, it is the evaluator being down, and at that point the
 * cache is not answering "is this org over its limit" but "was it, at some
 * unknown time in the past". Fail-open is these caches' documented contract, so
 * an answer that old stops being served.
 *
 * IT LIVES IN ITS OWN MODULE for the same reason usageSource.ts does. Several
 * route suites mock.module `./spendLimits` wholesale with a partial stub;
 * userSpendLimits.ts imports from it, so every new export there breaks those
 * files at load with "Export named '…' not found". A constant both gates need is
 * exactly the shape that keeps happening, so it is importable without dragging
 * spendLimits in.
 */
export const GATE_MAX_AGE_MS = 10 * 60_000;

/**
 * WHAT AN EXPIRED VERDICT MEANS — and it is a money decision, so it is a knob.
 *
 * Past GATE_MAX_AGE_MS both gates discard the cached verdict and answer "not
 * over limit". That is a deliberate choice everywhere else in this system, and
 * it was the right default while the evaluator was cheap. It stopped being
 * cheap: the per-org month-to-date read measured 4 ms at a thousand rows and
 * 436 ms at five hundred thousand, so a sweep that comfortably fitted the
 * 60-second cycle early in the month does not fit it late in the month. When the
 * sweep stops completing, every verdict ages out together and the platform
 * quietly stops enforcing spend limits — for the orgs that are furthest over
 * them, at the end of the month, which is exactly when it matters.
 *
 *   'open'        discard the verdict; nobody is blocked. The shipped default
 *                 and the behaviour every caller has always had.
 *   'last_known'  keep serving the last computed verdict however old it is: an
 *                 org that WAS over its limit stays blocked until the evaluator
 *                 produces a fresher answer.
 *
 * 'last_known' is not "fail closed". An org the evaluator never found to be over
 * is still never blocked, so a dead evaluator cannot invent a block — it can
 * only refuse to forget one it already made.
 *
 * A verdict from a DIFFERENT PERIOD always falls open, under either policy: the
 * org's spend really did reset at the month boundary, so the old answer is not
 * stale, it is about a different question.
 *
 * Held here as process state, pushed in by the evaluator every sweep, so this
 * module keeps the property that made it exist: it imports nothing, and a route
 * suite that mock.module's ./spendLimits cannot break by loading it.
 */
export type StaleGatePolicy = 'open' | 'last_known';

let stalePolicy: StaleGatePolicy = 'open';

export function setStaleGatePolicy(p: unknown): void {
  stalePolicy = p === 'last_known' ? 'last_known' : 'open';
}

export function staleGatePolicy(): StaleGatePolicy {
  return stalePolicy;
}

/**
 * Rate-limited, per scope, so a stale gate names itself in the log ONCE a
 * minute instead of once per request. Silence was the actual defect: the
 * counters behind platinum_spend_gate_failopen_total have always existed, and
 * nothing anybody reads said a word.
 */
const lastWarnAt = new Map<string, number>();
export function warnStaleGate(scope: string, key: string, ageMs: number, policy: StaleGatePolicy, now = Date.now()): boolean {
  const k = `${scope}:${key}`;
  const prev = lastWarnAt.get(k) ?? 0;
  if (now - prev < 60_000) return false;
  lastWarnAt.set(k, now);
  console.warn(`[spend-limits] ${scope} verdict for ${key} is ${Math.round(ageMs / 1000)}s old ` +
    `(max ${GATE_MAX_AGE_MS / 1000}s) — the evaluator is not keeping up. ` +
    (policy === 'open'
      ? 'Serving NOT-OVER-LIMIT: this org is no longer being enforced. Set billing.spend_limit_stale_policy=last_known to keep the last verdict instead.'
      : 'Serving the LAST KNOWN verdict (billing.spend_limit_stale_policy=last_known).'));
  return true;
}

/** Test seam. */
export function __resetStaleGateWarnings(): void { lastWarnAt.clear(); }

/**
 * Writes an over-limit org may still make, because they can only LOWER spend
 * (or never raise it). The gate treats every POST/PUT/PATCH as spend-increasing,
 * which 402'd stop and archive: an org at its cap could delete a sandbox but
 * not stop it, so the only way to stop paying for compute was to destroy the
 * work. Same reasoning as leaving DELETE open.
 *
 * An explicit allowlist, not a heuristic: anything not named here stays gated,
 * so start/resume/create/exec/fork/restore can never slip through. Matched on
 * the RAW pathname; a percent-encoded segment never matches, so a path the
 * router could decode into a different route stays gated.
 *
 *   sandboxes/:id/stop, /pause         VM stops; compute billing ends
 *   sandboxes/:id/archive              stopped disk moves to the cheaper tier
 *   sandboxes/:id/processes/:h/signal  kill a runaway process
 *   sandboxes/:id/expose/revoke        revoke a leaked preview token
 *   sandboxes/sweep-failed             bulk delete of failed sandboxes
 *   apps/:id/stop                      stops the app's VM (native /stop)
 *   browsers/:id/pause                 pauses the browser's sandbox; compute billing ends
 *   templates/:id/cancel               kills an in-flight build
 */
const SPEND_REDUCING_WRITE_RE = new RegExp('^/v1/(?:' + [
  'sandboxes/[^/%]+/(?:stop|pause|archive|expose/revoke|processes/[^/%]+/signal)',
  'sandboxes/sweep-failed',
  'apps/[^/%]+/stop',
  'browsers/[^/%]+/pause',
  'templates/[^/%]+/cancel',
].join('|') + ')$');

export function spendReducingWrite(method: string, path: string): boolean {
  return method === 'POST' && SPEND_REDUCING_WRITE_RE.test(path);
}

/**
 * A cached verdict: over or not, the period it was computed FOR, when, and the
 * hard limit and spend it was computed from (absent on entries written before
 * they were kept).
 */
export type GateVerdict = {
  over: boolean;
  periodStart: number;
  at: number;
  limit?: number;
  spend?: number;
};

/**
 * THE VERDICT WHEN THE SPEND COULD NOT BE READ — never "spend = 0".
 *
 * A timeout used to be caught as 0, which wrote a fresh `over: false` for the
 * heaviest orgs (the ones whose month-to-date read times out) — the cap failing
 * OPEN exactly where it matters. Spend never falls within a period, so what was
 * known stays true: a verdict of over for this period under a limit no lower
 * than this one stays over, and so does a known spend (the last one, or the
 * cheap global row + pending) that reaches the limit. Anything else is unknown:
 * the previous entry is left as it is (its age and the stale policy decide),
 * and nothing new is invented.
 */
export function verdictWithoutRead(
  prev: GateVerdict | undefined, limit: number, periodStartMs: number, lowerBound: number | null, now = Date.now(),
): GateVerdict | undefined {
  const same = prev && prev.periodStart === periodStartMs ? prev : undefined;
  const known = Math.max(same?.spend ?? 0, lowerBound ?? 0);
  const stillOver = !!same?.over && (same.limit == null || limit <= same.limit);
  if (stillOver || (known > 0 && known >= limit)) return { over: true, periodStart: periodStartMs, at: now, limit, spend: known || same?.spend };
  return prev;
}

