// What each L2 cache node holds, as opposed to how it is used.
//
// The node ships a content profile on one heartbeat every few minutes: age,
// idle and hit distributions over a random sample, exact never-read and
// wasted-eviction counters, and 512 sampled object SHAs. Two questions only
// the control plane can answer are asked of that sample here:
//
//   dead — is the chunk still referenced by any live template or snapshot
//          manifest? Answered by the CAS sweep, against the very live set it
//          builds to decide what to delete (classifyCacheNodeSamples). No
//          second reference set exists to drift from it.
//   L1   — do compute hosts already hold it locally? Each regional host gets
//          the sample once on a heartbeat response, stats those paths in its
//          own chunk cache and answers on its next beat (l2Probe).
//
// Volume-block frames are keyed per org and salted, so they match neither the
// CAS live set nor a host's L1; they are counted as their own share instead.

import { z } from 'zod';
import { sql } from 'drizzle-orm';
import { db } from './db/client';

const Count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const Buckets = z.array(Count).max(16);
const SHA = z.string().regex(/^[0-9a-f]{64}$/);

export const INSIGHT_SAMPLE_MAX = 512;

const SampleEntry = z.object({
  sha: SHA,
  size: Count,
  age_s: z.number().int(),
  idle_s: z.number().int(),
  hits: z.number().int().min(-1),
  vol: z.boolean(),
  // The object's chunk class on the node; absent from older agents and for
  // objects whose class the node does not know.
  class: z.string().max(32).optional(),
});

/** One chunk class's exact holding on a node (bytes read/evicted are since
 *  the node process started). */
const ClassStat = z.object({
  class: z.string().max(32),
  entries: z.number().int(),
  bytes: z.number().int(),
  unread_bytes: z.number().int(),
  read_bytes: Count,
  evicted_bytes: Count,
});

const Profile = z.object({
  sampled_at: z.string().datetime({ offset: true }),
  entries: Count,
  used_bytes: Count,
  sample_entries: Count,
  age_edges_s: Buckets,
  age_bytes: Buckets,
  idle_bytes: Buckets,
  hit_bytes: Buckets,
  unknown_hit_bytes: Count,
  unread_entries: z.number().int(),
  unread_bytes: z.number().int(),
  lru_idle_s: z.number().int(),
  evictions: Count,
  evicted_bytes: Count,
  evicted_unread: Count,
  evicted_unread_bytes: Count,
  evicted_scanned: Count,
  evict_age_bytes: Buckets,
  first_read: Buckets,
  vol_sample_bytes: Count,
  classes: z.array(ClassStat).max(16).optional(),
  // Ranked eviction: what each rank holds and has lost, and whether the node
  // has had to evict live data recently (the add-a-node signal).
  eviction: z.object({
    evicting_live: z.boolean(),
    last_live_eviction: z.string().optional(),
    liveset_epoch: Count,
    liveset_built_at: z.string().optional(),
    liveset_age_s: z.number().int(),
    ranks: z.array(z.object({
      rank: z.string().max(32), entries: z.number().int(), bytes: z.number().int(),
      evictions: Count, evicted_bytes: Count,
    })).max(16),
  }).optional(),
  sample: z.array(SampleEntry).max(INSIGHT_SAMPLE_MAX),
});

export const CacheNodeInsightBody = z.object({
  profile: Profile,
  bytes_stored: Count,
  bytes_served: Count,
  puts: Count,
  gets: Count,
});
export type CacheNodeInsight = z.infer<typeof CacheNodeInsightBody>;

/** Store one profile. A malformed block is dropped; it never fails the beat. */
export async function ingestCacheNodeInsight(nodeId: string, raw: unknown): Promise<void> {
  const parsed = CacheNodeInsightBody.safeParse(raw);
  if (!parsed.success) {
    console.warn(`[cache-insight] node ${nodeId}: profile dropped: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    return;
  }
  const { profile, ...counters } = parsed.data;
  // Millisecond precision on purpose: the sample is named by this instant in
  // the L1 probe round trip (JSON dates), and a node sends nanoseconds.
  profile.sampled_at = new Date(profile.sampled_at).toISOString();
  const { sample, ...rest } = profile;
  const stored = { ...rest, ...counters };
  // prev_profile keeps the reading before this one, so rates are the node's
  // own two readings apart. l1 answers are about one sample: a new sample
  // starts with none.
  await db.execute(sql`
    INSERT INTO cache_node_insight (node_id, sampled_at, profile, sample, l1, updated_at)
    VALUES (${nodeId}, ${profile.sampled_at}::timestamptz, ${JSON.stringify(stored)}::jsonb, ${JSON.stringify(sample)}::jsonb, '{}'::jsonb, now())
    ON CONFLICT (node_id) DO UPDATE SET
      prev_profile = cache_node_insight.profile,
      profile = EXCLUDED.profile,
      sampled_at = EXCLUDED.sampled_at,
      sample = EXCLUDED.sample,
      l1 = '{}'::jsonb,
      updated_at = now()`);
}

// ── dead: classified by the CAS sweep ──────────────────────────────────────

/** A chunk written this close to (or after) the moment the sweep froze its
 *  live set may belong to an upload whose manifest is not published yet. */
export const DEAD_FRESH_GRACE_MS = 60 * 60 * 1000;

export type DeadSummary = {
  checked: number; checked_bytes: number;
  dead: number; dead_bytes: number;
  vol: number; vol_bytes: number;
  too_new: number;
  /** checked/dead bytes per chunk class, so dead share can be read per class. */
  by_class?: Record<string, { checked_bytes: number; dead_bytes: number }>;
  sampled_at: string; live_frozen_at: string;
};

export function classifySample(
  sample: Array<z.infer<typeof SampleEntry>>,
  sampledAtMs: number,
  live: { has(sha: string): boolean },
  liveFrozenAtMs: number,
): Omit<DeadSummary, 'sampled_at' | 'live_frozen_at'> {
  const out = {
    checked: 0, checked_bytes: 0, dead: 0, dead_bytes: 0, vol: 0, vol_bytes: 0, too_new: 0,
    by_class: {} as Record<string, { checked_bytes: number; dead_bytes: number }>,
  };
  for (const s of sample) {
    if (s.vol) { out.vol++; out.vol_bytes += s.size; continue; }
    const writtenAt = sampledAtMs - s.age_s * 1000;
    if (writtenAt > liveFrozenAtMs - DEAD_FRESH_GRACE_MS) { out.too_new++; continue; }
    out.checked++; out.checked_bytes += s.size;
    const c = (out.by_class[s.class || 'unknown'] ??= { checked_bytes: 0, dead_bytes: 0 });
    c.checked_bytes += s.size;
    if (!live.has(s.sha)) { out.dead++; out.dead_bytes += s.size; c.dead_bytes += s.size; }
  }
  return out;
}

/**
 * Called by the CAS sweep with its sealed live set, right after building it.
 * Telemetry only: it logs and returns on any failure and never touches what
 * the sweep decides.
 */
export async function classifyCacheNodeSamples(live: { has(sha: string): boolean }, liveFrozenAtMs: number): Promise<void> {
  try {
    const rows = await db.execute(sql`SELECT node_id, sampled_at, sample FROM cache_node_insight`) as any[];
    for (const r of rows) {
      const sample = z.array(SampleEntry).safeParse(r.sample);
      if (!sample.success) continue;
      const sampledAtMs = new Date(r.sampled_at).getTime();
      const summary: DeadSummary = {
        ...classifySample(sample.data, sampledAtMs, live, liveFrozenAtMs),
        sampled_at: new Date(sampledAtMs).toISOString(),
        live_frozen_at: new Date(liveFrozenAtMs).toISOString(),
      };
      await db.execute(sql`
        UPDATE cache_node_insight SET dead = ${JSON.stringify(summary)}::jsonb, dead_checked_at = now()
         WHERE node_id = ${r.node_id}`);
    }
  } catch (e: any) {
    console.warn(`[cache-insight] dead-chunk classification skipped: ${e?.message ?? e}`);
  }
}

// ── L1: answered by compute hosts ──────────────────────────────────────────

export const L2ProbeResultBody = z.object({
  node: z.string().min(1).max(120),
  at: z.string().datetime({ offset: true }),
  checked: z.number().int().nonnegative().max(INSIGHT_SAMPLE_MAX),
  present: z.array(z.number().int().nonnegative().max(INSIGHT_SAMPLE_MAX - 1)).max(INSIGHT_SAMPLE_MAX),
});
export type L2ProbeResult = z.infer<typeof L2ProbeResultBody>;

/** A host that was sent a probe and has not answered gets it again after this. */
export const L1_PROBE_RESEND_MS = 2 * 60 * 1000;

/**
 * The next sample this host has not answered for, among the ready nodes of
 * its region, or null. Marks it sent so the next beats do not repeat ~35 KB.
 */
export async function nextL1Probe(hostId: string, region: string): Promise<{ node: string; at: string; shas: string[] } | null> {
  const rows = await db.execute(sql`
    SELECT i.node_id, i.sampled_at, i.sample
      FROM cache_node_insight i JOIN cache_nodes n ON n.id = i.node_id
     WHERE n.region = ${region} AND n.state = 'ready'
       AND (NOT (i.l1 ? ${hostId})
            OR ((i.l1 -> ${hostId} ->> 'sent_at') IS NOT NULL
                AND (i.l1 -> ${hostId} ->> 'checked') IS NULL
                AND (i.l1 -> ${hostId} ->> 'sent_at')::timestamptz < now() - make_interval(secs => ${L1_PROBE_RESEND_MS / 1000})))
     ORDER BY i.sampled_at
     LIMIT 1`) as any[];
  const r = rows[0];
  if (!r) return null;
  const at = new Date(r.sampled_at).toISOString();
  const marked = await db.execute(sql`
    UPDATE cache_node_insight
       SET l1 = l1 || jsonb_build_object(${hostId}::text, jsonb_build_object('sent_at', now()))
     WHERE node_id = ${r.node_id} AND sampled_at = ${at}::timestamptz
     RETURNING 1`) as any[];
  if (!marked.length) return null; // replaced by a newer sample meanwhile
  const shas = Array.isArray(r.sample) ? r.sample.map((s: any) => (s?.vol ? '' : String(s?.sha ?? ''))) : [];
  return { node: r.node_id, at, shas };
}

/** Record one host's answer, only if it is about the sample still stored. */
export async function ingestL1ProbeResult(hostId: string, result: L2ProbeResult): Promise<void> {
  const answer = { checked: result.checked, present: result.present, at: new Date().toISOString() };
  await db.execute(sql`
    UPDATE cache_node_insight
       SET l1 = l1 || jsonb_build_object(${hostId}::text, ${JSON.stringify(answer)}::jsonb)
     WHERE node_id = ${result.node} AND sampled_at = ${result.at}::timestamptz`);
}

// ── admin view ─────────────────────────────────────────────────────────────

export type L1Summary = {
  /** Hosts that answered, of the `expected` hosts the probe goes to. */
  hosts: number;
  expected: number;
  /** Every expected host answered: only then is in_all "in every L1". */
  full: boolean;
  checked: number; checked_bytes: number;
  in_any: number; in_any_bytes: number;
  in_all: number; in_all_bytes: number;
};

/**
 * For each CAS object in the sample, how many answering hosts hold it. Only
 * answers from `expected` (the region's L2-enabled hosts) count, so a host
 * that left cannot stand in for one that has not answered yet.
 */
export function summariseL1(sample: Array<{ size: number; vol: boolean }>, l1: Record<string, any>, expected: string[]): L1Summary {
  const want = new Set(expected);
  const answers = Object.entries(l1 ?? {})
    .filter(([id, a]: [string, any]) => want.has(id) && Array.isArray(a?.present) && typeof a?.checked === 'number')
    .map(([, a]) => a);
  const out: L1Summary = {
    hosts: answers.length, expected: want.size, full: want.size > 0 && answers.length === want.size,
    checked: 0, checked_bytes: 0, in_any: 0, in_any_bytes: 0, in_all: 0, in_all_bytes: 0,
  };
  if (!answers.length) return out;
  const holders = new Array<number>(sample.length).fill(0);
  for (const a of answers) for (const i of a.present as number[]) if (i >= 0 && i < holders.length) holders[i]!++;
  sample.forEach((s, i) => {
    if (s.vol) return;
    out.checked++; out.checked_bytes += s.size;
    if (holders[i]! > 0) { out.in_any++; out.in_any_bytes += s.size; }
    if (holders[i] === answers.length) { out.in_all++; out.in_all_bytes += s.size; }
  });
  return out;
}

export async function readCacheNodeInsight() {
  const rows = await db.execute(sql`
    SELECT n.id, n.label, n.region, n.state, n.capacity_bytes, n.used_bytes,
           i.sampled_at, i.profile, i.prev_profile, i.sample, i.l1, i.dead, i.dead_checked_at
      FROM cache_nodes n LEFT JOIN cache_node_insight i ON i.node_id = n.id
     WHERE n.state <> 'disabled'
     ORDER BY n.region, n.label`) as any[];
  // The hosts nextL1Probe sends samples to, per region.
  const hostRows = await db.execute(sql`
    SELECT region, array_agg(id) AS ids FROM hosts
     WHERE regional_cache_enabled AND state IN ('ready', 'draining')
     GROUP BY region`) as any[];
  const expectedByRegion = new Map<string, string[]>(hostRows.map((h) => [String(h.region), (h.ids ?? []) as string[]]));
  return {
    nodes: rows.map((r) => {
      const p = r.profile as Record<string, any> | null;
      const prev = r.prev_profile as Record<string, any> | null;
      const sample = Array.isArray(r.sample) ? r.sample : [];
      let rates: Record<string, number> | null = null;
      if (p && prev) {
        const dt = (new Date(p.sampled_at).getTime() - new Date(prev.sampled_at).getTime()) / 3_600_000;
        const d = (k: string) => Number(p[k] ?? 0) - Number(prev[k] ?? 0);
        // A counter that went down is a node restart: no honest rate.
        if (dt > 0 && ['evictions', 'bytes_stored', 'bytes_served', 'evicted_bytes'].every((k) => d(k) >= 0)) {
          rates = {
            hours: dt,
            evictions_per_h: d('evictions') / dt,
            evicted_bytes_per_h: d('evicted_bytes') / dt,
            evicted_unread_bytes_per_h: d('evicted_unread_bytes') / dt,
            written_bytes_per_h: d('bytes_stored') / dt,
            served_bytes_per_h: d('bytes_served') / dt,
          };
        }
      }
      const sampleBytes = sample.reduce((a: number, s: any) => a + Number(s?.size ?? 0), 0);
      return {
        id: r.id, label: r.label, region: r.region, state: r.state,
        capacity_bytes: Number(r.capacity_bytes), used_bytes: Number(r.used_bytes),
        sampled_at: r.sampled_at ? new Date(r.sampled_at).toISOString() : null,
        profile: p,
        rates,
        sample_size: sample.length,
        sample_bytes: sampleBytes,
        vol_bytes_share: sampleBytes > 0 ? Number(p?.vol_sample_bytes ?? 0) / sampleBytes : null,
        l1: summariseL1(sample, r.l1 ?? {}, expectedByRegion.get(String(r.region)) ?? []),
        dead: r.dead ?? null,
        dead_checked_at: r.dead_checked_at ? new Date(r.dead_checked_at).toISOString() : null,
      };
    }),
  };
}
