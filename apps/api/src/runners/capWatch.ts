// Which orgs' queued jobs wait on the org's own runner cap, and since when.
//
// The controller notes each org's state at the end of the org's pass (noteCap)
// and publishes it with its heartbeat (capState), in region_state
// 'runners.controller':
//
//   capped    { orgId: { live, cap, waiting, since, seen_at } }
//             Orgs the last pass that visited them saw at their cap: as many live
//             runner VMs (creating, booting, idle, busy or reaping; LIVE_STATES)
//             as the cap allows, once this pass's spawns are counted, and jobs
//             still without a runner. `since` is when a pass first saw this
//             stretch at cap, `seen_at` when a pass last did. Each org has its
//             own timestamps: an org no pass revisits (a failed per-org pass, an
//             org dropped from the pass) keeps its old seen_at, so alert-cron
//             reads it as stale rather than as current.
//   cap_spans [{ org, since, until, open? }]
//             Every stretch at cap of the last CAP_SPAN_KEEP_MS: the ended ones
//             (until = the pass that saw it end) and the current ones (open, until
//             = seen_at). alert-cron leaves out of runner_queue_p90 and
//             runner_queue_stuck only the part of a job's wait that began inside
//             one of these stretches: a job already waiting when the org reached
//             its cap still counts.
//
// In-process state of the region leader. A new leader takes over the last
// published state (seedCapState), so a failover does not forget a stretch.

/** Ended stretches older than this are dropped: past the oldest job alert-cron judges (a day). */
export const CAP_SPAN_KEEP_MS = 24 * 3600_000;
/** At most this many stretches are published, the newest kept. */
export const CAP_SPANS_MAX = 200;
/**
 * An org back at its cap this soon after a stretch ended continues that
 * stretch: a runner freed and its replacement not yet counted in one pass is
 * not the end of the wait.
 */
export const CAP_REJOIN_MS = 60_000;
/** A sighting this old is not current (alert-cron's own bound, in its SQL). */
export const CAP_FRESH_MS = 5 * 60_000;

export type CapSeen = { live: number; cap: number; waiting: number; since: string; seen_at: string };
export type CapSpan = { org: string; since: string; until: string; open?: true };

const capped = new Map<string, CapSeen>();
let ended: CapSpan[] = [];

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * One org's pass saw it with `live` runner VMs (after this pass's spawns),
 * `waiting` jobs still without one (after them too), under `cap`. At its cap
 * with jobs waiting starts or continues a stretch; anything else ends one.
 */
export function noteCap(orgId: string, live: number, cap: number, waiting: number, now = Date.now()): void {
  let prev = capped.get(orgId);
  if (waiting > 0 && live >= cap) {
    // A stretch no pass has seen for a while (the org's passes failed, or it
    // was not visited) ended at its last sighting: what happened since is not
    // known to be the cap, so a new sighting starts a new stretch rather than
    // stretching the old one over the gap.
    if (prev && now - Date.parse(prev.seen_at) > CAP_REJOIN_MS) {
      capped.delete(orgId);
      ended.push({ org: orgId, since: prev.since, until: prev.seen_at });
      prev = undefined;
    }
    let since = prev?.since;
    if (!since) {
      // Rejoin the stretch that just ended, if it did just now.
      const i = ended.findLastIndex((s) => s.org === orgId);
      if (i >= 0 && now - Date.parse(ended[i]!.until) <= CAP_REJOIN_MS) { since = ended[i]!.since; ended.splice(i, 1); }
    }
    capped.set(orgId, { live, cap, waiting, since: since ?? iso(now), seen_at: iso(now) });
    return;
  }
  endCap(orgId, now);
}

/** The org is no longer waiting on its cap (not at it, suspended): its stretch, if any, ends now. */
export function endCap(orgId: string, now = Date.now()): void {
  const prev = capped.get(orgId);
  if (!prev) return;
  capped.delete(orgId);
  ended.push({ org: orgId, since: prev.since, until: iso(now) });
}

/** What the heartbeat publishes; drops what is past CAP_SPAN_KEEP_MS first. */
export function capState(now = Date.now()): { capped: Record<string, CapSeen>; cap_spans: CapSpan[] } {
  const cut = now - CAP_SPAN_KEEP_MS;
  for (const [org, c] of capped) if (Date.parse(c.seen_at) < cut) capped.delete(org);
  ended = ended.filter((s) => Date.parse(s.until) >= cut).slice(-CAP_SPANS_MAX);
  const open: CapSpan[] = [...capped].map(([org, c]) => ({ org, since: c.since, until: c.seen_at, open: true }));
  // Current stretches first: they are the ones a cut must never drop.
  const spans = [...open, ...ended.slice(-Math.max(0, CAP_SPANS_MAX - open.length))];
  return { capped: Object.fromEntries(capped), cap_spans: spans };
}

/**
 * A new leader takes over the published state. A stretch whose last sighting
 * is no longer fresh ended then; a fresh one stays current until this leader's
 * own pass of the org says otherwise.
 */
export function seedCapState(value: unknown, now = Date.now()): void {
  const v = (value ?? {}) as { capped?: unknown; cap_spans?: unknown };
  capped.clear();
  ended = [];
  const ok = (s: unknown): s is string => typeof s === 'string' && Number.isFinite(Date.parse(s));
  if (Array.isArray(v.cap_spans)) {
    for (const s of v.cap_spans as any[]) {
      if (s && !s.open && typeof s.org === 'string' && ok(s.since) && ok(s.until)) ended.push({ org: s.org, since: s.since, until: s.until });
    }
  }
  if (v.capped && typeof v.capped === 'object') {
    for (const [org, c] of Object.entries(v.capped as Record<string, any>)) {
      if (!c || !ok(c.since) || !ok(c.seen_at)) continue;
      if (now - Date.parse(c.seen_at) > CAP_FRESH_MS) ended.push({ org, since: c.since, until: c.seen_at });
      else capped.set(org, { live: Number(c.live) || 0, cap: Number(c.cap) || 0, waiting: Number(c.waiting) || 0, since: c.since, seen_at: c.seen_at });
    }
  }
  ended.sort((a, b) => Date.parse(a.until) - Date.parse(b.until));
}

/** Forget everything, as a fresh process would. */
export function resetCapState(): void {
  capped.clear();
  ended = [];
}
