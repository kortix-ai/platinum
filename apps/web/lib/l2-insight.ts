// Pure maths for the admin "L2 contents" view, over one node of
// GET /v1/admin/cache-nodes/insight. Kept out of admin-app.tsx so it can be
// read (and tested) without rendering.

export type L2Profile = {
  sampled_at: string;
  entries: number;
  used_bytes: number;
  sample_entries: number;
  age_edges_s: number[];
  age_bytes: number[];
  idle_bytes: number[];
  hit_bytes: number[];
  unknown_hit_bytes: number;
  unread_entries: number;
  unread_bytes: number;
  lru_idle_s: number;
  evictions: number;
  evicted_bytes: number;
  evicted_unread_bytes: number;
  evict_age_bytes: number[];
  first_read: number[];
  classes?: Array<{ class: string; entries: number; bytes: number; unread_bytes: number; read_bytes: number; evicted_bytes: number }>;
  eviction?: {
    evicting_live: boolean;
    last_live_eviction?: string;
    liveset_epoch: number;
    liveset_built_at?: string;
    liveset_age_s: number;
    ranks: Array<{ rank: string; entries: number; bytes: number; evictions: number; evicted_bytes: number }>;
  };
};

export type L2Node = {
  id: string;
  label: string;
  region: string;
  state: string;
  capacity_bytes: number;
  used_bytes: number;
  sampled_at: string | null;
  profile: L2Profile | null;
  rates: null | {
    hours: number;
    evictions_per_h: number;
    evicted_bytes_per_h: number;
    evicted_unread_bytes_per_h: number;
    written_bytes_per_h: number;
    served_bytes_per_h: number;
  };
  vol_bytes_share: number | null;
  l1: { hosts: number; expected: number; full: boolean; checked: number; checked_bytes: number; in_any_bytes: number; in_all_bytes: number };
  dead: null | {
    checked: number; checked_bytes: number; dead: number; dead_bytes: number; too_new: number; live_frozen_at: string;
    by_class?: Record<string, { checked_bytes: number; dead_bytes: number }>;
  };
  dead_checked_at: string | null;
};

export const fmtDuration = (s: number): string => {
  if (!Number.isFinite(s) || s < 0) return '—';
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m`;
  if (s < 2 * 86400) return `${Math.round(s / 3600)}h`;
  return `${(s / 86400).toFixed(1)}d`;
};

const unitOf = (s: number): [number, string] =>
  s < 3600 ? [Math.round(s / 60), 'm'] : s < 86400 || s % 86400 !== 0 ? [Math.round(s / 3600), 'h'] : [s / 86400, 'd'];

/** Compact bucket labels from the node's own edges: "<15m", "1-6h", "1-2d", "7d+". */
export function bucketLabels(edges: number[]): string[] {
  const out: string[] = [];
  let lo = 0;
  for (const e of edges) {
    const [b, bu] = unitOf(e);
    if (lo === 0) out.push(`<${b}${bu}`);
    else {
      const [a, au] = unitOf(lo);
      out.push(au === bu ? `${a}-${b}${bu}` : `${a}${au}-${b}${bu}`);
    }
    lo = e;
  }
  const [a, au] = unitOf(lo);
  out.push(`${a}${au}+`);
  return out;
}

export const HIT_LABELS = ['never', '1', '2-3', '4-15', '16+'];

const pos = (v: unknown) => {
  const x = Number(v);
  return Number.isFinite(x) && x > 0 ? x : 0;
};

/** Shares of a histogram, 0-100, with their bytes. */
export function histogram(bytes: number[], labels: string[]) {
  const total = bytes.reduce((a, b) => a + pos(b), 0);
  return labels.map((label, i) => ({ label, bytes: pos(bytes[i]), pct: total > 0 ? (pos(bytes[i]) / total) * 100 : 0 }));
}

/**
 * The median of a bucketed distribution, as the upper edge of the bucket that
 * crosses half the weight. Null for an empty one; Infinity when it lands in
 * the open-ended last bucket.
 */
export function medianEdge(weights: number[], edges: number[]): number | null {
  const total = weights.reduce((a, b) => a + pos(b), 0);
  if (total <= 0) return null;
  let acc = 0;
  for (let i = 0; i < weights.length; i++) {
    acc += pos(weights[i]);
    if (acc >= total / 2) return i < edges.length ? edges[i]! : Infinity;
  }
  return Infinity;
}

const pct = (part: number, whole: number) => (whole > 0 ? (part / whole) * 100 : null);

export function nodeHeadline(n: L2Node) {
  const p = n.profile;
  const used = p?.used_bytes ?? n.used_bytes;
  // Never-read is exact for everything written since the node started; the
  // rest (indexed at boot) has an unknown history and is left out of both
  // sides rather than counted as unread.
  const knownBytes = p ? Math.max(0, used - pos(p.unknown_hit_bytes)) : 0;
  return {
    fillPct: pct(n.used_bytes, n.capacity_bytes),
    neverReadPct: p ? pct(pos(p.unread_bytes), knownBytes) : null,
    unknownHistoryPct: p ? pct(pos(p.unknown_hit_bytes), used) : null,
    deadPct: n.dead ? pct(n.dead.dead_bytes, n.dead.checked_bytes) : null,
    inAllL1Pct: n.l1.hosts > 0 ? pct(n.l1.in_all_bytes, n.l1.checked_bytes) : null,
    inAnyL1Pct: n.l1.hosts > 0 ? pct(n.l1.in_any_bytes, n.l1.checked_bytes) : null,
    // Retention: the median age at eviction since the node started; before
    // the first eviction, how long the next victim has sat unread.
    retentionS: p ? medianEdge(p.evict_age_bytes, p.age_edges_s) : null,
    lruIdleS: p ? p.lru_idle_s : null,
    evictedUnreadPct: p ? pct(pos(p.evicted_unread_bytes), pos(p.evicted_bytes)) : null,
    writtenPerH: n.rates?.written_bytes_per_h ?? null,
    servedPerH: n.rates?.served_bytes_per_h ?? null,
    evictionsPerH: n.rates?.evictions_per_h ?? null,
    // How many times over the node rewrites its whole capacity per day.
    turnoverPerDay: n.rates && n.capacity_bytes > 0 ? (n.rates.written_bytes_per_h * 24) / n.capacity_bytes : null,
  };
}

export const fmtPct = (v: number | null): string => {
  if (v === null || !Number.isFinite(v)) return '—';
  if (v > 0 && v < 0.1) return '<0.1%';
  return `${v < 10 ? v.toFixed(1) : Math.round(v)}%`;
};

/** One row per chunk class the node holds: share of the node's bytes, how
 *  much of it was never served, the sampled dead share, and what eviction
 *  took. Empty for an agent that predates classes. */
export function classRows(n: L2Node) {
  const p = n.profile;
  if (!p?.classes?.length) return [];
  const used = p.classes.reduce((a, c) => a + pos(c.bytes), 0);
  return p.classes
    .filter((c) => pos(c.bytes) > 0 || pos(c.evicted_bytes) > 0)
    .sort((a, b) => pos(b.bytes) - pos(a.bytes))
    .map((c) => {
      const d = n.dead?.by_class?.[c.class];
      return {
        class: c.class,
        bytes: pos(c.bytes),
        sharePct: pct(pos(c.bytes), used),
        neverReadPct: pct(pos(c.unread_bytes), pos(c.bytes)),
        deadPct: d ? pct(d.dead_bytes, d.checked_bytes) : null,
        evictedBytes: pos(c.evicted_bytes),
      };
    });
}
