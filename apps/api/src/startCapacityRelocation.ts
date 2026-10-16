// /start of a stopped box whose OWN host is full.
//
// reserveCapacity() on the source refusing for capacity used to be the end of the
// road: /start answered 503 "host saturated" and the box stayed pinned to the
// one host that cannot take it. Prod 2026-10-16: 89% of the remaining /start 503s
// were one host at 239/240 vCPU allocated (measured CPU 46%) holding ~1,261
// stopped boxes; clients ignored Retry-After, retried every ~4.5 s, and ~3,400
// resumes a day gave up while two other hosts sat at 60-70% allocated.
//
// The way out already exists: a box with a pushed, generation-bound S3 stop-snap
// can be re-placed and resumed STATEFULLY on another host (the guest-IP-conflict
// and dead-host relocation in /start). This module decides when a capacity
// refusal may take that path. Everything here is a refusal to relocate; anything
// not explicitly safe keeps today's 503.
import { cfgBool, K } from './config';

export const startRelocateOnCapacity = (): boolean => cfgBool(K.START_RELOCATE_ON_CAPACITY);

export type CapacityRelocationFacts = {
  enabled: boolean;
  /** The source host is ready, heartbeating, and meets the box's policy/vol needs. */
  origAlive: boolean;
  /** A guest-IP conflict already forces relocation; this module is not that path. */
  ipConflict: boolean;
  /** The S3 stop-snap describes the CURRENT stop (snapRefsFreshForCurrentStop). */
  refsFresh: boolean;
  /** ...and is bound to an immutable generation (hasCompleteImmutableResumeRefs). */
  immutableRefs: boolean;
  /** Live volume mounts (sandboxMountPlacement().minVolV > 0). */
  volumeMounts: number;
  gpus: number;
};

/**
 * May a capacity refusal on the source be answered by relocating?
 *
 * Only when relocation is OPTIONAL and provably lossless:
 * - the source is alive (a dead source or an IP conflict relocates anyway, through
 *   the paths that already own those cases);
 * - the memory image in S3 is the current stop's, generation-bound;
 * - nothing the snapshot does not carry lives on the source: a volume mount can
 *   hold an unflushed generation that only that host's vold can reattach
 *   (vol/mounts.ts VolMount.reopen), and a GPU box's device state is host-bound;
 * - the operator has not switched it off (placement.start_relocate_on_capacity).
 * The anti-flap cap is checked by the caller after the refusal (it costs a query).
 */
export function capacityRelocationEligible(f: CapacityRelocationFacts): boolean {
  return f.enabled
    && f.origAlive
    && !f.ipConflict
    && f.refsFresh
    && f.immutableRefs
    && f.volumeMounts === 0
    && f.gpus === 0;
}
