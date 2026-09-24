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
// Errors that say nothing about the job's own bytes: the store, the network,
// the gateway host coming or going, the hand-off to this control plane.
const TRANSIENT = new RegExp([
  'timeout', 'timed out', 'deadline exceeded', 'connection (refused|reset|closed)', 'broken pipe', '\\bEOF\\b',
  'no such host', 'tls handshake', 'temporar', 'throttl', 'slow ?down', 'service ?unavailable', 'internal ?error',
  'request ?timeout', '\\b50[0234]\\b', 'unavailable', 'serves no volume gateway', 'merge complete', 'not the volume gateway',
  'gateway host (lost|went away)', 'visibility', 'host lost', 'shutting down', 'context canceled', 'without a hand-off',
].join('|'), 'i');

export type MergeFailure = { failedJobId: string | null; transient: boolean };

/** What a failed merge command says: which job (if the gateway named one), and whether the cause is infrastructure. */
export function classifyMergeFailure(error: string | null | undefined, result: unknown): MergeFailure {
  const r = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;
  const named = typeof r.failedJobId === 'string' ? r.failedJobId : typeof r.jobId === 'string' ? r.jobId : null;
  const msg = `${error ?? ''} ${typeof r.error === 'string' ? r.error : ''}`;
  const failedJobId = named ?? msg.match(JOB_IN_ERROR)?.[1] ?? null;
  const transient = r.retryable === true || r.code === 'unavailable' || TRANSIENT.test(msg);
  return { failedJobId, transient };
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
  const culprit = f.transient ? null
    : f.failedJobId && ids.has(f.failedJobId) ? f.failedJobId
      : jobs.length === 1 ? jobs[0]!.id : null;
  return jobs.map((j): JobUpdate => {
    if (j.id === culprit) {
      const attempts = j.attempts + 1;
      if (attempts >= MERGE_MAX_ATTEMPTS) return { id: j.id, state: 'failed', attempts, failures: j.failures, error };
      return { id: j.id, state: 'pending', attempts, failures: j.failures, notBefore: now + mergeBackoffMs(attempts), error };
    }
    if (culprit) return { id: j.id, state: 'pending', attempts: j.attempts, failures: 0, notBefore: null, error: null };
    const failures = j.failures + 1;
    return { id: j.id, state: 'pending', attempts: j.attempts, failures, notBefore: now + mergeBackoffMs(failures), error };
  });
}
