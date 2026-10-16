// /start of a box whose previous VMM is WEDGED on its own host.
//
// On prod 6.8.0-88 a cloud-hypervisor can survive SIGKILL forever: its UFFD
// release races KVM's async page-fault worker and every thread sits in exit_mm
// (research_notes/autoeng-loop/zombie-vms.md). The host keeps that VM's guest IP,
// tap and disk held (#1603), so the box can never start there again, and before
// this every /start of it was sent back to that host anyway: prod 2026-10-16, 38
// starts in 24 h hit the CP's 5-min timeout (~12.7k user-s), all on two such boxes.
//
// The host now reports those sandboxes on every heartbeat
// (hosts.metadata.wedgedSandboxes). This module decides what /start does with one:
// relocate it through its S3 stop-snap when that is lossless, otherwise refuse
// fast with a code that says why, instead of hanging.

/** Does the host's latest heartbeat list this sandbox as having a wedged VMM? */
export function hostReportsWedged(host: { metadata?: unknown } | null | undefined, sandboxId: string): boolean {
  const md = host?.metadata as { wedgedSandboxes?: unknown } | null | undefined;
  const list = md?.wedgedSandboxes;
  return Array.isArray(list) && list.includes(sandboxId);
}

export type WedgedStartFacts = {
  /** The source host lists this sandbox in metadata.wedgedSandboxes. */
  wedged: boolean;
  /** An S3 stop-snap exists for the box at all (snapRefsRootfsKey + snapRefsMemKey). */
  hasRefs: boolean;
  /** ...describing the CURRENT stop (snapRefsFreshForCurrentStop). */
  refsFresh: boolean;
  /** ...bound to an immutable generation (hasCompleteImmutableResumeRefs). */
  immutableRefs: boolean;
  /** Live volume mounts: an unflushed generation may exist only on the source. */
  volumeMounts: number;
  gpus: number;
};

export type WedgedStartDecision =
  | { action: 'none' }
  /** Must leave the source: join the relocation block (same path as an IP conflict). */
  | { action: 'relocate' }
  /** Cannot run here and cannot move losslessly: answer this instead of hanging. */
  | { action: 'refuse'; reason: string };

/**
 * A wedged box never starts on its source. It may move only the way every other
 * forced relocation moves: from a current, generation-bound S3 stop-snap, and
 * never with a volume mount or a GPU (their state does not travel). Anything else
 * is refused with host_wedged_for_sandbox: a clear, retryable answer, where
 * before the start was queued behind the wedged stop until the 5-min timeout.
 */
export function wedgedStartDecision(f: WedgedStartFacts): WedgedStartDecision {
  if (!f.wedged) return { action: 'none' };
  if (f.volumeMounts > 0) return { action: 'refuse', reason: 'a volume mount cannot leave its host' };
  if (f.gpus > 0) return { action: 'refuse', reason: 'GPU state cannot leave its host' };
  if (!f.hasRefs) return { action: 'refuse', reason: 'no off-host snapshot (disk-only stop)' };
  if (!f.refsFresh || !f.immutableRefs) {
    return { action: 'refuse', reason: 'the off-host snapshot is not the current stop\'s or not generation-bound' };
  }
  return { action: 'relocate' };
}

/** Retry-After for a refusal: the VMM only clears on a host reboot, so not 10 s. */
export const WEDGED_RETRY_AFTER_S = 300;

export const wedgedRefusalBody = (reason: string) => ({
  error: `this sandbox's previous VM is wedged on its host (the hypervisor survived SIGKILL) and it cannot start there; ${reason}`,
  code: 'host_wedged_for_sandbox',
  state: 'stopped',
  retry_after: WEDGED_RETRY_AFTER_S,
});
