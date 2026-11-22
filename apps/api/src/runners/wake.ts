// Runners: "a job was queued", in process, for whatever starts runner VMs.
//
// A latency hint layered on durable state, like commandWake.ts: the job is
// already a committed runner_jobs row (status 'queued') when this fires, and
// whatever starts runners finds it by reading that table on its own tick. A
// wake that reaches no one (nobody listening, or the delivery landed on
// another control-plane process) costs one tick of delay, never a job. No
// LISTEN/NOTIFY: the transaction pooler cannot carry it (db/client.ts).

import { runnersOn } from '../config';

/** A job that just entered the queue: what to start a runner for. */
export type QueuedJob = { orgId: string; repo: string; label: string; jobId: number };

const listeners = new Set<(j: QueuedJob) => void>();

/** Hear about every job this process records as newly queued. Returns the unsubscribe. */
export function onRunnerJobQueued(fn: (j: QueuedJob) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** Called after the transaction that queued the job commits. Never throws. Wakes no one while runners.enabled is off. */
export function wakeRunners(j: QueuedJob): void {
  if (!runnersOn()) return;
  for (const fn of [...listeners]) {
    try { fn(j); } catch { /* a listener's failure is its own; the row is the truth */ }
  }
}
