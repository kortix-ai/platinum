// The merge FIFO's retry policy, as pure functions (the DB side is in
// commits.ts). A batch folds up to 64 side commits; when it fails, only the
// job the gateway blamed is charged an attempt, the rest go back untouched,
// and nothing is retried before its backoff. A batch that fails without a
// culprit is halved on every retry until the job at fault runs alone, so one
// poisoned side commit can never take its 63 neighbours down with it, and an
// outage (S3, the gateway host, the hand-off) never parks anything.

export const MERGE_BATCH_MAX = 64;
/** A job the gateway blamed this many times is parked as failed (kept pinned, alerted on, retryable). */
export const MERGE_MAX_ATTEMPTS = 5;
/** Retry delays in ms, by the number of failures so far (the last one repeats). */
export const MERGE_BACKOFF_MS = [1_000, 5_000, 30_000, 120_000, 300_000] as const;

export function mergeBackoffMs(failures: number): number {
  if (failures <= 0) return 0;
  return MERGE_BACKOFF_MS[Math.min(failures, MERGE_BACKOFF_MS.length) - 1]!;
}

export type QueuedJob = { id: string; seq: number; attempts: number; failures: number; notBefore: number | null };

/**
 * The next batch, FIFO by seq. Nothing is sent while the oldest job is
 * backing off (a later job must never overtake an earlier one: the later
 * commit wins). A job that was blamed before runs alone; the batch stops
 * short of the next such job; and it shrinks by half per unattributed
 * failure of its head.
 */
export function selectMergeBatch(pending: QueuedJob[], now: number): { batch: QueuedJob[]; retryAt: number | null } {
  const q = [...pending].sort((a, b) => a.seq - b.seq);
  const head = q[0];
  if (!head) return { batch: [], retryAt: null };
  if (head.notBefore !== null && head.notBefore > now) return { batch: [], retryAt: head.notBefore };
  if (head.attempts > 0) return { batch: [head], retryAt: null };
  const size = Math.max(1, MERGE_BATCH_MAX >> Math.min(6, head.failures));
  const batch: QueuedJob[] = [head];
  for (const j of q.slice(1)) {
    if (batch.length >= size) break;
    if (j.attempts > 0 || (j.notBefore !== null && j.notBefore > now)) break;
    batch.push(j);
  }
  return { batch, retryAt: null };
}

const JOB_IN_ERROR = /merge job (vj_[0-9A-HJKMNP-TV-Z]{26})/;
// Failures the control plane itself reports for a merge command that never
// ran to the end: the gateway host went away, its agent restarted under it, the
// reaper timed it out, the CP was shutting down. None says anything about a job's bytes, so none is ever
// charged, however long it lasts.
const OUTAGE = new RegExp([
  'serves no volume gateway', 'not the volume gateway', 'gateway host (lost|went away)', 'visibility', 'host lost',
  'shutting down', 'without a hand-off', 'host agent restarted',
].join('|'), 'i');
// Error text that usually means the store or the network. Only a guess: a
// deterministic fault can read the same ('unexpected EOF' from a truncated
// side object, a helper that times out on one crafted image, a panic turned
// into 'internal error'). It is trusted only when the gateway gave no
// classification of its own, and only for a while (MERGE_MAX_UNATTRIBUTED).
const TRANSIENT = new RegExp([
  'timeout', 'timed out', 'deadline exceeded', 'connection (refused|reset|closed)', 'broken pipe', '\\bEOF\\b',
  'no such host', 'server misbehaving', 'dial tcp', 'i/o timeout', 'network is unreachable', 'no route to host', 'tls handshake', 'temporar', 'throttl', 'slow ?down', 'service ?unavailable', 'internal ?error',
  'request ?timeout', '\\b50[0234]\\b', 'unavailable', 'merge complete', 'context canceled',
].join('|'), 'i');

/**
 * Unattributed failures a job may take while running alone before the text
 * guess stops protecting it: 16 is a little under an hour of backoff. From
 * then on each such failure is charged to it like a blamed one, so a
 * deterministic fault that only reads like an outage still parks (and pages)
 * instead of holding the FIFO forever. An outage the gateway or the CP
 * names as one is never charged.
 */
export const MERGE_MAX_UNATTRIBUTED = 16;

/**
 * A run past the deadline is nobody's fault until the deadline stops growing
 * (mergeVisibilityTimeoutS doubles it per failure): at this many failures it is
 * at its 4 h cap and the batch is down to one job. A lone job that runs past
 * that one is parked and alerted on, never retried at 4 h a try forever while
 * it holds the volume's FIFO and its gateway lock.
 */
export const MERGE_MAX_DEADLINE_FAILURES = 6;
const DEADLINE = /past visibility_timeout|past the control plane's \d+s deadline/i;

/**
 * failedJobId: the job at fault, when known. transient: nobody is charged for
 * this failure now. guessed: `transient` rests only on the error text (no
 * structured classification), so it is bounded by MERGE_MAX_UNATTRIBUTED.
 */
export type MergeFailure = { failedJobId: string | null; transient: boolean; guessed?: boolean; deadline?: boolean;
  /** The failed try already ran at MERGE_VISIBILITY_MAX_S (doubled or extended there). */
  atCap?: boolean };

/**
 * What a failed merge command says. The gateway's own classification wins:
 * `retryable:true` or code `unavailable` is an outage, and `retryable:false`
 * (with the job it blames) is that job's fault whatever its message says.
 * Only an unclassified failure falls back to reading the text.
 */
export function classifyMergeFailure(error: string | null | undefined, result: unknown): MergeFailure {
  const r = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;
  const named = typeof r.failedJobId === 'string' ? r.failedJobId : typeof r.jobId === 'string' ? r.jobId : null;
  const msg = `${error ?? ''} ${typeof r.error === 'string' ? r.error : ''}`;
  const failedJobId = named ?? msg.match(JOB_IN_ERROR)?.[1] ?? null;
  if (r.reason === 'deadline' || DEADLINE.test(msg)) return { failedJobId, transient: true, deadline: true };
  // The head carries an ext4 feature the gateway cannot write (it names no
  // job): the volume's condition, not a job's. No job is charged or parked
  // one after another; the queue backs off whole, and the volume's health
  // names the feature (vol/ext4Features.ts).
  if (r.code === 'ext4_feature_unsupported' && !named) return { failedJobId: null, transient: true };
  if (r.retryable === true || r.code === 'unavailable') return { failedJobId, transient: true };
  if (r.retryable === false || r.code === 'merge_job_failed') return { failedJobId, transient: false };
  if (OUTAGE.test(msg)) return { failedJobId, transient: true };
  if (TRANSIENT.test(msg)) return { failedJobId, transient: true, guessed: true };
  return { failedJobId, transient: false };
}

/**
 * The failures count at which selectMergeBatch's next batch is at most half
 * of a batch of n that ran past its deadline. The batch size halves from
 * MERGE_BATCH_MAX per failure, so a batch of 16 that timed out came back as
 * 16 (64 >> 2) and timed out again, its deadline doubling each time while
 * the volume's FIFO stood still. A lone job is not split further.
 */
export function halvingFailures(n: number): number {
  if (n <= 1) return 0;
  const target = Math.max(1, Math.floor(n / 2));
  let f = 0;
  while ((MERGE_BATCH_MAX >> f) > target) f++;
  return f;
}

export type JobUpdate =
  | { id: string; state: 'pending'; attempts: number; failures: number; notBefore: number | null; error: string | null }
  | { id: string; state: 'failed'; attempts: number; failures: number; error: string };

/**
 * How each running job of a failed command comes back. The blamed job (named
 * by the gateway, or the only job in the batch, and never for an outage) is
 * charged one attempt and parked at MERGE_MAX_ATTEMPTS; the others are not
 * charged. With a culprit the others go straight back (the batch stops short
 * of it); without one every job backs off and the next batch is smaller.
 */
export function planMergeFailure(jobs: Array<Omit<QueuedJob, 'notBefore'>>, f: MergeFailure, error: string, now: number): JobUpdate[] {
  const ids = new Set(jobs.map((j) => j.id));
  const lone = jobs.length === 1 ? jobs[0]! : null;
  // A job that keeps failing alone on errors that only read like an outage
  // has had its hour: from now on those failures are its own.
  const exhausted = f.transient && f.guessed === true && lone !== null && lone.failures + 1 >= MERGE_MAX_UNATTRIBUTED;
  // A lone job whose try already had the whole 4 h cap (doubled there, or
  // extended there while it made progress) gets no more time from another:
  // parked now, not after more 4 h tries holding the volume's lock and FIFO.
  if (f.deadline && lone !== null && (f.atCap || lone.failures >= MERGE_MAX_DEADLINE_FAILURES)) {
    return [{ id: lone.id, state: 'failed', attempts: lone.attempts + 1, failures: lone.failures + 1, error }];
  }
  const culprit = exhausted ? lone!.id
    : f.transient ? null
      : f.failedJobId && ids.has(f.failedJobId) ? f.failedJobId
        : lone ? lone.id : null;
  return jobs.map((j): JobUpdate => {
    if (j.id === culprit) {
      const attempts = j.attempts + 1;
      if (attempts >= MERGE_MAX_ATTEMPTS) return { id: j.id, state: 'failed', attempts, failures: j.failures, error };
      return { id: j.id, state: 'pending', attempts, failures: j.failures, notBefore: now + mergeBackoffMs(attempts), error };
    }
    if (culprit) return { id: j.id, state: 'pending', attempts: j.attempts, failures: 0, notBefore: null, error: null };
    const failures = f.deadline ? Math.max(j.failures + 1, halvingFailures(jobs.length)) : j.failures + 1;
    return { id: j.id, state: 'pending', attempts: j.attempts, failures, notBefore: now + mergeBackoffMs(failures), error };
  });
}
