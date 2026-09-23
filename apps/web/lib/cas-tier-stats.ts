// Pure maths for the admin Cache nodes tab's "where chunks come from" panel,
// over one row of GET /v1/admin/cache-nodes/tier-stats (fleet totals or one
// host). Kept out of admin-app.tsx so it can be tested without rendering.
//
// Two different denominators on purpose:
//   - tier shares are over chunk SLOTS served (l1 + l2 + s3 + trash). Zeroed
//     chunks never touch a tier, so they are reported beside the bar, not in it.
//   - L2 outcomes are over L2 REQUESTS (l2_attempts). A coalesced follower
//     shares a leader's request, so slots and requests are not the same count.

export type CasTierCounts = {
  materializes?: number;
  l1?: number;
  l2?: number;
  s3?: number;
  trash?: number;
  zeroed?: number;
  l2_attempts?: number;
  l2_hits?: number;
  l2_misses?: number;
  l2_timeouts?: number;
  l2_errors?: number;
  bytes_l2?: number;
  bytes_s3?: number;
  bytes_trash?: number;
};

export type CasTierKey = 'l1' | 'l2' | 's3' | 'trash';

export const CAS_TIER_LABELS: Record<CasTierKey, string> = {
  l1: 'L1 local',
  l2: 'L2 regional',
  s3: 'S3 origin',
  trash: 'trash',
};

const n = (v: unknown) => {
  const x = Number(v);
  return Number.isFinite(x) && x > 0 ? x : 0;
};

/** Percent of `part` in `whole`, or null when there is nothing to divide. */
export function casTierPct(part: unknown, whole: unknown): number | null {
  const w = n(whole);
  return w > 0 ? (n(part) / w) * 100 : null;
}

/** "84.9%", "<0.1%" for a real but tiny share, "0%" for none, "—" for no data. */
export function formatCasTierPct(pct: number | null): string {
  if (pct === null) return '—';
  if (pct === 0) return '0%';
  if (pct < 0.1) return '<0.1%';
  return `${pct.toFixed(1)}%`;
}

export function casTierShares(c: CasTierCounts) {
  const keys: CasTierKey[] = ['l1', 'l2', 's3', 'trash'];
  const served = keys.reduce((s, k) => s + n(c[k]), 0);
  const tiers = keys.map((key) => ({
    key,
    label: CAS_TIER_LABELS[key],
    count: n(c[key]),
    pct: casTierPct(c[key], served),
  }));

  const attempts = n(c.l2_attempts);
  const fallthrough = n(c.l2_timeouts) + n(c.l2_errors);
  const fallthroughPct = casTierPct(fallthrough, attempts);
  // Timeouts + errors are L2 reads that fell through to S3. A steady couple of
  // percent is the tight foreground budget doing its job; past 5% L2 is
  // failing more than it is being impatient.
  const fallthroughTone = fallthroughPct === null || fallthroughPct < 1 ? 'ok' : fallthroughPct < 5 ? 'warn' : 'bad';

  return {
    served,
    zeroed: n(c.zeroed),
    tiers,
    l2: {
      attempts,
      hits: { count: n(c.l2_hits), pct: casTierPct(c.l2_hits, attempts) },
      misses: { count: n(c.l2_misses), pct: casTierPct(c.l2_misses, attempts) },
      timeouts: { count: n(c.l2_timeouts), pct: casTierPct(c.l2_timeouts, attempts) },
      errors: { count: n(c.l2_errors), pct: casTierPct(c.l2_errors, attempts) },
      fallthroughPct,
      fallthroughTone,
    },
  };
}
