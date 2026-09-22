/**
 * Process-local counters for the uptime sampler, for /metrics.
 *
 * WHY A SEPARATE MODULE. Several route suites `mock.module('./billing')` with a
 * partial stub, so anything server.ts imports from billing.ts has to exist in
 * every one of those stubs or the file fails to load with "Export named '…' not
 * found". The same argument that moved GATE_MAX_AGE_MS into spendGatePolicy.ts
 * and the usage builders into usageSource.ts applies to a counter the scrape
 * handler reads: it must be importable without dragging the sampler in.
 *
 * These are COUNTERS, never gauges reset per cycle. A cycle-scoped gauge answers
 * "is it happening right now", which a 30s scrape against a 60s cycle misses
 * half the time; a monotonic counter answers "has it happened", which is the
 * question an alert can be written against (`increase(...[1h]) > 0`).
 *
 * They are process-local and reset on restart, which is the normal contract for
 * a Prometheus counter — the scraper handles resets. They are NOT a substitute
 * for the database-side alert-cron checks: a control plane that is dead reports
 * nothing at all, so the condition has to be visible from the database too.
 */

/**
 * Keyset page size and the per-cycle page budget.
 *
 * They live here, not in billing.ts, because alert-cron.ts has to know the
 * product of the two to say whether the fleet has outgrown one cycle's scan —
 * and alert-cron is a standalone script that must not import the sampler (and
 * with it db/client, config, Stripe, the mailer …) to read two integers.
 */
export const SAMPLE_BATCH = 1000;
export const SAMPLE_MAX_BATCHES = 200;
/** Candidates one cycle can read at most. Beyond this the rest wait a cycle. */
export const SAMPLE_CEILING = SAMPLE_BATCH * SAMPLE_MAX_BATCHES;

export type BillingSamplerCounters = {
  /**
   * Cycles that stopped at SAMPLE_MAX_BATCHES with candidates still unread.
   *
   * Every one of these left an id-ordered tail of sandboxes unsampled. The
   * cursor now rotates across cycles, so a tail is sampled on a later cycle
   * rather than never — but a sustained non-zero rate still means the fleet has
   * outgrown one cycle's scan budget and every sandbox's settlement latency is
   * multiplied by however many cycles a full pass now takes.
   */
  batchStops: number;
  /** Cycles completed (a full pass or a batch stop). Denominator for the above. */
  cycles: number;
  /**
   * Intervals whose billable seconds hit MAX_SAMPLE_SECS. The watermark now
   * advances only to the instant billed, so these are DEFERRED, not lost — but
   * a climbing count still means settlement is running behind wall-clock.
   */
  cappedIntervals: number;
  /**
   * Seconds of arrears written off deliberately because a sandbox was further
   * behind than the configured maximum. This is the only place metered time is
   * intentionally destroyed, and it exists so catch-up after a long outage
   * cannot present a customer with an unbounded lump. Any non-zero value is a
   * money decision that somebody must see.
   */
  forgivenSecs: number;
  /** Sandboxes that carried a forgiven write-off. */
  forgivenSandboxes: number;
};

const counters: BillingSamplerCounters = {
  batchStops: 0,
  cycles: 0,
  cappedIntervals: 0,
  forgivenSecs: 0,
  forgivenSandboxes: 0,
};

export function billingSamplerCounters(): Readonly<BillingSamplerCounters> {
  return counters;
}

/**
 * A write-off from outside the sampler — the stop and delete flushes.
 *
 * They settle ONE interval that is ending, so an over-long interval cannot be
 * deferred the way the sampler defers one: compute stops accruing the moment the
 * sandbox leaves a compute state, and a terminal flush stamps finalized_at, after
 * which nothing is ever billed for that sandbox again. Their clamped excess is
 * therefore forgiven for real, and it lands on the same counter and the same
 * alert as the sampler's bounded write-off.
 */
export function noteForgiven(secs: number, sandboxes = 1): void {
  if (!(secs > 0)) return;
  counters.forgivenSecs += Math.max(0, Math.round(secs));
  counters.forgivenSandboxes += Math.max(0, Math.round(sandboxes));
}

export function noteSampleCycle(opts: { batchStop: boolean; capped: number; forgivenSecs: number; forgivenSandboxes: number }): void {
  counters.cycles++;
  if (opts.batchStop) counters.batchStops++;
  counters.cappedIntervals += Math.max(0, Math.round(opts.capped));
  counters.forgivenSecs += Math.max(0, Math.round(opts.forgivenSecs));
  counters.forgivenSandboxes += Math.max(0, Math.round(opts.forgivenSandboxes));
}

/** Test seam only — module state would otherwise leak between cases. */
export function __resetBillingSamplerCounters(): void {
  counters.batchStops = 0;
  counters.cycles = 0;
  counters.cappedIntervals = 0;
  counters.forgivenSecs = 0;
  counters.forgivenSandboxes = 0;
}
