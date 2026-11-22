// Runners: "a job moved", in process, for whatever starts and removes runner VMs.
//
// A latency hint layered on durable state, like commandWake.ts: the job is
// already a committed runner_jobs row when this fires, and the controller
// finds it by reading that table on its own tick. A job entering the queue
// asks for a runner; one starting or finishing binds or frees one. A wake
// that reaches no one (nobody listening, or the delivery landed on another
// control-plane process) costs one tick of delay, never a job. No
// LISTEN/NOTIFY: the transaction pooler cannot carry it (db/client.ts).

import { runnersOn } from '../config';

/** A job whose status just moved forward to `status` (queued, in_progress or completed). */
export type RunnerWake = { orgId: string; repo: string; label: string; jobId: number; status: string };

const listeners = new Set<(w: RunnerWake) => void>();

/** Hear about every job this process records moving forward. Returns the unsubscribe. */
export function onRunnerWake(fn: (w: RunnerWake) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/**
 * Called after the transaction that moved the job commits. Never throws. While
 * runners.enabled is off a queued job wakes no one; a job starting or finishing
 * still does, so its VM is bound or freed without waiting for a tick.
 */
export function wakeRunners(w: RunnerWake): void {
  if (w.status === 'queued' && !runnersOn()) return;
  for (const fn of [...listeners]) {
    try { fn(w); } catch { /* a listener's failure is its own; the row is the truth */ }
  }
}
