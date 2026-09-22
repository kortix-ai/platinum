// Bounded re-drive for a JuiceFS lifecycle operation that a host failed cleanly.
//
// THE HOLE THIS CLOSES
// --------------------
// `reconcileJuicefsVolumeOperations` selects `o.state = 'dispatched'`,
// `replayUncertainJuicefsOperations` selects `o.state = 'uncertain'`, and
// nothing anywhere selected `o.state = 'failed'`. Every JuiceFS host command
// carries `maxAttempts = 1` (hostCommandPolicy.ts) -- deliberately, because a
// blind queue-level redelivery of a destructive command is exactly what must
// never happen -- so one clean host failure put the operation in an absorbing
// state with no path back and no alert. Measured on the two-host rig: deleting
// 200 volumes concurrently stranded 13 of them (6.5%); at 1/s, 3 of 61 (4.9%).
// The shape was always identical -- volume `available` with `deletion_error`,
// operation `state=failed attempt=1`, command `status=failed attempts=1`.
//
// The bitter part is that the re-drive machinery already worked: 122 of 178
// commands in that run returned `retryable`, became `uncertain`, were replayed
// and converged. A clean, unambiguous host failure -- the case where re-driving
// is SAFEST, because the host asserts nothing crossed an unproven side-effect
// boundary -- was the one case with no path back.
//
// WHAT "RETRY" MEANS HERE
// ----------------------
// Never a second destructive command. A retry-admitted operation goes to
// `uncertain` with every resource fence held, and the existing uncertain
// replayer re-drives it with `volume.juicefs_status` under the SAME host
// `operationId`. On the host that lands in `juicefsRecoverReceiptReplay` /
// `juicefsOperationStatus`, which finds the durable `started` receipt the first
// attempt left behind and either resumes it through its own progress journal
// (`juicefsReconstructVolumeDelete` -> `juicefsRunVolumeDelete(p,
// juicefsDeleteReplay)`, lease-fenced) or refuses without proving absence. So
// the re-drive reuses the same durable idempotency, cannot fork durable work,
// and cannot fabricate a completion.
//
// TRANSIENT vs DETERMINISTIC -- WHAT THE RECORD ACTUALLY SAYS
// ----------------------------------------------------------
// It mostly does not say. `juicefsCompletionError()` on the host is a redaction
// boundary: a JuiceFS error can carry a mount path, metadata URL, bucket or
// credential, so every failure that is not one of three named classes is
// flattened to the single constant "JuiceFS command failed". All 20 `failed`
// rows on the rig carry exactly that string and the CP's own fixed taxonomy
// `juicefs_host_command_failed`. A transiently-unhealthy host and a permanent
// semantic refusal are therefore INDISTINGUISHABLE in the durable record.
//
// What survives the boundary, and is a stable contract we may act on:
//   * post-effect uncertainty      -> command status `retryable` -> `uncertain`
//   * `errJuiceFSHostMountUnhealthy` -> `retryable` -> `uncertain`   (transient)
//   * a host receipt in `manual_required`                          (terminal)
//   * "invalid JuiceFS command payload"      <- DETERMINISTIC refusal
//   * "JuiceFS operation status is unavailable"
//   * everything else -> "JuiceFS command failed"  <- UNCLASSIFIED
//
// What that forces:
//   1. The CP must not guess. Parsing redacted host prose to make a control
//      decision would make the retry policy depend on a string the host is free
//      to change, in a layer whose whole job is to reveal nothing.
//   2. `unclassified` is therefore treated as "retry, but on a short leash":
//      a small bound, growing backoff, and a loud terminal. That leash is the
//      price of not being able to classify, not a design preference.
//   3. The one deterministic class the record DOES name is excluded outright --
//      a payload the host cannot parse, or whose identity conflicts with a
//      durable receipt, fails identically on every attempt for ever.
//   4. The real fix for (1) is host-side: widen `juicefsTransientHostRefusal`'s
//      sibling classification so a deterministic semantic refusal (namespace
//      mismatch, non-empty, missing export) gets its own public-safe constant.
//      That is a host-agent change needing a fleet roll to verify, so it is
//      named as follow-up rather than shipped blind underneath this one.

/**
 * Total dispatches allowed for one operation identity, original included.
 * 6 => 5 re-drives.
 *
 * Sized against the measured numbers rather than a round figure:
 *   * The stranding is load-correlated, not permanent: in the same run 122 of
 *     178 commands hit the same underlying condition, were labelled `retryable`
 *     and converged through one or two replays. A bound that covers a blip is
 *     therefore the whole job.
 *   * 6 attempts on the schedule below spans ~7m45s of backoff (plus up to
 *     ~2m35s of jitter). That comfortably covers a host-agent restart and a
 *     JuiceFS remount, and it is shorter than the 15-minute usage sampling
 *     interval, so a retry cannot meaningfully outlive the teardown that
 *     spawned it. Deletes through the API ran at 6.0/min, so a 190-volume
 *     teardown is ~30 min: the retry window sits inside it.
 *   * 2 or 3 attempts would span 15-45s -- shorter than a host-agent restart --
 *     so the commonest transient would still strand.
 *   * 20 attempts would poll a permanently broken operation for ~55 minutes,
 *     long past the point where a human should have been paged, which is the
 *     failure mode the host's own comment on `juicefsTransientHostRefusal`
 *     warns about ("replaying it forever would hide a real misconfiguration
 *     behind an infinite retry").
 *   * Cost ceiling: 6.5% of 200 = 13 operations x 5 re-drives = 65 extra
 *     `volume.juicefs_status` commands spread over ~10 minutes -- ~6.5/min,
 *     the same order as the measured delete rate and far under the 43/min the
 *     usage sampler already puts on the same per-host queue.
 */
export const JUICEFS_OPERATION_MAX_ATTEMPTS = 6;

/** First re-drive interval. Deliberately equal to the fixed interval the
 * uncertain replayer used before this change, so an operation that is
 * genuinely uncertain (the 122 that already converged) sees no regression on
 * its first replay -- only later attempts back off. */
export const JUICEFS_RETRY_BASE_SECONDS = 15;

/** Ceiling for one interval. 240s x the tail of the schedule keeps the whole
 * budget inside ten minutes. */
export const JUICEFS_RETRY_MAX_SECONDS = 240;

/**
 * Per-operation deterministic jitter span, in seconds.
 *
 * 13 operations stranded by one host blip would otherwise wake in lockstep the
 * instant the host recovers -- their `updated_at` values are within
 * milliseconds of each other because they failed in the same burst. The
 * replayer spreads them with `(hashtext(o.id) & 31)`, giving each operation a
 * stable 0-31s offset derived from its own id. Stable matters: a random offset
 * recomputed per cycle would let an operation jump the queue or starve.
 *
 * This is belt-and-braces on top of the existing `LIMIT 25` per cycle and
 * `ORDER BY o.updated_at`, which already cap the herd; the jitter stops the
 * cap from simply re-forming the same burst one cycle later.
 */
export const JUICEFS_RETRY_JITTER_SECONDS = 32;

/** The first re-drive carries no jitter. It is the one that converged 122 of
 * 178 commands in the measured run, so adding up to half a minute to it costs
 * real convergence latency for no herd benefit: a burst smaller than the
 * replayer's per-cycle LIMIT of 25 goes out in a single cycle whether it is
 * jittered or not, and a burst larger than 25 is already spread by that limit.
 * (A neighbouring suite caught this directly -- an existing replay test ages
 * its operation by exactly 20s, which a flat 0-31s jitter turned into a
 * coin-flip.) */
export const JUICEFS_RETRY_JITTER_FROM_ATTEMPT = 2;

/**
 * An operation that stops making progress entirely. The replayer refuses any
 * operation whose resource fence no longer matches (wrong attachment state,
 * detached-ness, checkpoint lease) and simply returns -- which meant such an
 * operation sat `uncertain` for ever, invisible, with `attempt` frozen so no
 * attempt bound could ever fire. That hole predates this change; widening the
 * population that enters `uncertain` makes closing it mandatory.
 */
export const JUICEFS_UNCERTAIN_STUCK_AFTER_MS = 30 * 60_000;

/**
 * Kinds whose clean failure is re-driven.
 *
 * The rule is narrow and deliberate: re-drive only an operation whose failure
 * leaves durable garbage on a shared filesystem that nothing else will ever
 * reclaim, and on which no caller is synchronously waiting.
 *
 *   delete, snapshot_delete  -- the API answered 202 and the client polls; a
 *     failure leaks bytes and inodes inside the tenant's quota for ever.
 *
 * Explicitly NOT included, with reasons:
 *   attach, quiesce, checkpoint, restore, create, resize -- a caller (a sandbox
 *     boot, a checkpoint barrier) is blocked on these. Holding the fence for up
 *     to ten minutes turns a fast, honest failure into a hung start. A clean
 *     failure there should stay fast.
 *   detach -- on the stop path, same argument; a failed detach also has other
 *     machinery aimed at it (absence collector, relocation safety, the deleted
 *     -sandbox detach dispatcher).
 *   usage -- self-healing. The sampler mints a fresh operation every interval,
 *     so a failed sample is skipped, not stranded.
 *   git_workspace_delete, git_project_delete -- the same *shape* of leak, but
 *     their fences live in the workspace/project state machines rather than in
 *     `volumes`/`volume_snapshots`. Getting a fence wrong there is worse than
 *     the strand; they are named as follow-up, not guessed at here.
 */
export const JUICEFS_RETRYABLE_FAILURE_KINDS: ReadonlySet<string> = new Set([
  'delete',
  'snapshot_delete',
]);

/**
 * Host completion strings that are DETERMINISTIC by contract, not by guess.
 *
 * `juicefsCompletionError()` maps any message beginning `invalid JuiceFS` or
 * `JuiceFS operation has no durable` onto this single constant. Both mean the
 * host could not parse the payload, or the payload's identity conflicts with a
 * durable receipt. Neither can change between attempts, so retrying is pure
 * cost. This is the ONE failure class the CP may act on from the message,
 * because it is a fixed constant the host emits on purpose -- not prose.
 */
export const JUICEFS_DETERMINISTIC_HOST_REFUSALS: ReadonlySet<string> = new Set([
  'invalid JuiceFS command payload',
]);

/**
 * The host's fixed constant for "I refused on a precondition and changed
 * nothing", emitted when its root mount was momentarily unhealthy. Like the
 * deterministic set above this is a constant the host sends on purpose, never
 * prose, so the CP may act on it.
 *
 * It is the exact inverse of that set: deterministic refusals must NOT be
 * retried because the answer cannot change, while this one must be retried for
 * EVERY kind because the operation provably never began. The host retires the
 * started intent it had just written before reporting this, so redelivering the
 * original op runs the handler from scratch under the same operation identity.
 *
 * Without this class such a refusal went down the status path instead: status
 * reconstruction finds nothing (there is nothing to find), holds `started` for
 * the manual-resolution grace, and then fences the operation `manual_required`
 * -- an operator ticket for a create that never touched the filesystem.
 */
export const JUICEFS_PRECONDITION_REFUSAL = 'JuiceFS host storage was momentarily unavailable; replay the same operation';

/**
 * `manual_resolution` written when the bound is reached on an operation that
 * cannot be terminalized against its own resource.
 *
 * Deliberately an EXISTING taxonomy value, not a new one. `manual_resolution`
 * carries a database CHECK constraint
 * (`juicefs_volume_operations_manual_resolution_ck`) that is hand-written
 * inside a drizzle migration rather than modelled in `schema.ts`, so widening
 * it means a hand-numbered migration -- and four fix branches are cutting
 * migrations off the same base right now, which is exactly how two of them
 * collide on one number and one silently lands below the other's watermark.
 * `namespace_mutation` is also the value the HOST's own
 * `juicefsManualResolution()` returns for a delete-class command, so a
 * CP-retired operation and a host-retired one read identically to an operator
 * -- which is the correct outcome, because they mean the same thing.
 *
 * The fact that the RETRY LOOP is what gave up is carried by the error
 * constant below, by the alert, and by the admin counter that keys on it.
 */
export const JUICEFS_RETRY_EXHAUSTED_RESOLUTION = 'namespace_mutation';

/** CP-owned, stable, and the key the admin surface counts on. Never host text. */
export const JUICEFS_RETRY_EXHAUSTED_ERROR =
  'JuiceFS operation exhausted its bounded retries and requires manual recovery';

/** The message a retry-admitted operation carries while it is being re-driven.
 * It is distinct from the ambiguity message so an operator reading the row can
 * tell "the host failed cleanly and we are re-driving" from "we never learned
 * what happened". */
export const JUICEFS_RETRY_PENDING_ERROR =
  'host reported a clean failure; re-driving the same operation identity';

/** Marks an operation re-admitted from a precondition refusal. The replayer
 * reads it to redeliver the ORIGINAL op instead of a status lookup: the host
 * retired its started intent, so there is no receipt for status to reconstruct
 * and asking would only fence the operation `manual_required` after the grace. */
export const JUICEFS_PRECONDITION_RETRY_PENDING_ERROR =
  'host refused on a precondition and changed nothing; redelivering the original operation';

/** Alert keys. One key per CLASS, never per operation id: 13 operations
 * stranded by one host blip must be 13 events on one issue, not 13 issues.
 * A per-operation key is how an alert gets muted. */
export const JUICEFS_RETRY_EXHAUSTED_ALERT_KEY = 'juicefs.operation.retry_exhausted';
export const JUICEFS_RETRY_STUCK_ALERT_KEY = 'juicefs.operation.retry_stuck';

/**
 * Backoff before the Nth re-drive, where `attempt` is the number of dispatches
 * already made (so the first re-drive of a once-dispatched operation asks for
 * `attempt = 1`).
 *
 *   attempt 1 ->  15s      attempt 4 -> 120s
 *   attempt 2 ->  30s      attempt 5 -> 240s
 *   attempt 3 ->  60s      attempt >=6 -> bound reached, no re-drive
 *
 * Exported for the replayer's SQL to be checked against, and so the schedule is
 * a testable fact rather than an incantation buried in a query.
 */
export function juicefsRetryBackoffSeconds(attempt: number): number {
  const steps = Math.max(0, Math.floor(attempt) - 1);
  return Math.min(JUICEFS_RETRY_BASE_SECONDS * 2 ** steps, JUICEFS_RETRY_MAX_SECONDS);
}

/** Total backoff, ignoring jitter, spent before the bound is reached. */
export function juicefsRetryBudgetSeconds(maxAttempts = JUICEFS_OPERATION_MAX_ATTEMPTS): number {
  let total = 0;
  for (let attempt = 1; attempt < maxAttempts; attempt += 1) total += juicefsRetryBackoffSeconds(attempt);
  return total;
}

export type JuicefsRetryDecision =
  /** `precondition` marks the class the host asserts never began. It changes
   * HOW the retry is driven: the original op is redelivered rather than a
   * status lookup, because there is no receipt for status to find. */
  | { retry: true; precondition: boolean }
  | { retry: false; reason: 'kind_not_retryable' | 'deterministic_refusal' | 'attempts_exhausted' | 'no_host' };

/**
 * Should this clean host failure be re-driven?
 *
 * Call it ONLY for a completion that is neither ambiguous nor manual-required:
 * those two already have correct, non-absorbing paths and must not be
 * re-classified here.
 */
export function juicefsFailureRetryDecision(input: {
  kind: string;
  /** Host command op that failed. A `volume.juicefs_status` failure is already
   * ambiguous by construction and never reaches here. */
  commandOp: string;
  /** `host_commands.error_message` -- redacted host output, read only for the
   * fixed deterministic constants above. */
  errorMessage: string | null | undefined;
  /** Dispatches already made for this operation identity. */
  attempt: number;
  hostId: string | null | undefined;
}): JuicefsRetryDecision {
  // A BATCH IS NEVER RE-DRIVEN, whatever it failed with.
  //
  // Its command carries N operation rows, and the re-drive path redelivers the
  // command's whole payload once per row -- so admitting a batch here would
  // mint N duplicate batch commands and orphan N-1 of them. The completion
  // path terminalises every batch row instead, and the cost of that is one
  // sampling interval on an observe-only reading that is retaken on a schedule.
  // Unreachable in practice because that branch runs first; stated here because
  // this function is the documented contract for what may be replayed.
  if (input.commandOp === 'volume.juicefs_usage_batch') {
    return { retry: false, reason: 'kind_not_retryable' };
  }
  // A precondition refusal is admitted for every kind, not just the two above.
  // The kind allowlist exists because a clean failure leaves a side effect that
  // may or may not have landed, and only delete/snapshot_delete have a fence
  // safe to re-drive blindly. This class carries the opposite assertion from
  // the host -- nothing happened, and the intent has been retired -- so the
  // usual reason for narrowing does not apply.
  const preconditionRefusal = input.errorMessage?.trim() === JUICEFS_PRECONDITION_REFUSAL;
  if (!preconditionRefusal && !JUICEFS_RETRYABLE_FAILURE_KINDS.has(input.kind)) return { retry: false, reason: 'kind_not_retryable' };
  // The re-drive is dispatched at a host. Without one, admitting the retry
  // would park the operation `uncertain` where the replayer skips it for ever.
  if (!input.hostId) return { retry: false, reason: 'no_host' };
  if (!preconditionRefusal && input.errorMessage && JUICEFS_DETERMINISTIC_HOST_REFUSALS.has(input.errorMessage.trim())) {
    return { retry: false, reason: 'deterministic_refusal' };
  }
  if (!Number.isFinite(input.attempt) || input.attempt >= JUICEFS_OPERATION_MAX_ATTEMPTS) {
    return { retry: false, reason: 'attempts_exhausted' };
  }
  return { retry: true, precondition: preconditionRefusal };
}
