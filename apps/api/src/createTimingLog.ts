// The [create-timing] lines this process logged most recently, for
// GET /internal/admin/create-timing.
//
// WHY. The line goes to the control plane's journal, and nothing ships that
// journal off the box (DEPLOY.md: "Set up log shipping" is still open), so
// reading a create's phases took SSH to the CP node. Prod 2026-10-30: the
// Kortix create tail (before-row p90 2.7 s, pickup p90 3.7 s) could only be
// attributed from database timestamps, which say how long a create waited
// but not on what. The same lines, kept here, are one admin GET away.
//
// In memory and per process: a deploy's colour swap starts it empty, and the
// two colours of a blue-green swap each hold their own.

export type CreateTiming = { at: string; sandboxId: string; orgId: string; hostId: string; line: string };

export const CREATE_TIMING_KEEP = 5000;

const kept: CreateTiming[] = [];

export function recordCreateTiming(t: Omit<CreateTiming, 'at'>): void {
  kept.push({ at: new Date().toISOString(), ...t });
  if (kept.length > CREATE_TIMING_KEEP) kept.splice(0, kept.length - CREATE_TIMING_KEEP);
}

/** Newest first; `orgId` and `since` (ISO time) narrow it. */
export function recentCreateTimings(opts: { orgId?: string; since?: string; limit?: number } = {}): CreateTiming[] {
  const limit = Math.min(Math.max(opts.limit ?? 500, 1), CREATE_TIMING_KEEP);
  const out: CreateTiming[] = [];
  for (let i = kept.length - 1; i >= 0 && out.length < limit; i--) {
    const t = kept[i]!;
    if (opts.since && t.at < opts.since) break;
    if (opts.orgId && t.orgId !== opts.orgId) continue;
    out.push(t);
  }
  return out;
}
