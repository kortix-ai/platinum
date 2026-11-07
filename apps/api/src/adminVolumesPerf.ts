// Volume performance for the admin Metrics tab (Metrics > volumes). Three
// reads, each its own statement with its own statement_timeout and its own
// failure: one slow read blanks its section, never the page.
//
//   saves  - format 2 save time per day, p50/p90, by how many blocks the save
//            wrote (volume_commits.stats duration_ms / dirty_blocks), plus the
//            saves over 60 s per day. Saves are the 'fast' and 'side' commits:
//            what a mount's writer produces. A merge, restore, fork or import
//            is the control plane's own work, not a save.
//   stops  - sandbox.stop p50/p90 per day for the busiest orgs (host_commands,
//            picked -> finished), so a shift in who stops shows as a shift.
//   dedupe - per org, the live file bytes over what is stored and over what is
//            billed, from the block sweep's census (region_state
//            vol.gc.dedup.org.<org>, written by vol/gc.ts).
//
// The commits read is bounded by volume_commits_saves_created_idx (migrations/
// 2026-11-07-volume-commits-saves-created-index.sql): a 7-day range of saves,
// never a scan of the table. Days are UTC.
import { sql } from 'drizzle-orm';
import { adminReadDb } from './adminReadDb';
import { cachedAnalytics } from './analyticsCache';

export const VOLUMES_PERF_DAYS = 7;
const STATEMENT_TIMEOUT_MS = 20_000;
const TOP_STOP_ORGS = 5;
const TOP_DEDUPE_ORGS = 10;
const SLOW_SAVE_MS = 60_000;

export const SAVE_BUCKETS = [
  { key: 'le8', label: '8 blocks or fewer' },
  { key: 'le64', label: '9 to 64 blocks' },
  { key: 'le512', label: '65 to 512 blocks' },
  { key: 'gt512', label: 'over 512 blocks' },
] as const;

export type LatencyPoint = { day: string; n: number; p50Ms: number | null; p90Ms: number | null };
export type VolumesPerf = {
  days: string[];
  saves: { buckets: { key: string; label: string; points: LatencyPoint[] }[]; over60s: { day: string; n: number }[] } | null;
  stops: { orgs: { orgId: string; name: string | null; n: number; points: LatencyPoint[] }[] } | null;
  dedupe: { orgs: { orgId: string; name: string | null; logicalBytes: number; storedBytes: number | null; billedBytes: number | null;
    storedRatio: number | null; billedRatio: number | null }[] } | null;
};

const ms = (v: unknown) => (v == null ? null : Math.round(Number(v)));
const ratio = (a: number | null, b: number | null) => (a != null && b != null && b > 0 ? Math.round((a / b) * 100) / 100 : null);

/** The last `n` UTC days, oldest first. */
export function utcDays(n: number, now = Date.now()): string[] {
  const t = new Date(now);
  const out: string[] = [];
  for (let i = n - 1; i >= 0; i--) out.push(new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() - i)).toISOString().slice(0, 10));
  return out;
}

async function bounded<T>(fn: (tx: any) => Promise<T>): Promise<T> {
  return adminReadDb().transaction(async (tx: any) => {
    await tx.execute(sql.raw(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`));
    return fn(tx);
  });
}

async function section<T>(name: string, fn: () => Promise<T>): Promise<T | null> {
  try { return await fn(); } catch (e: any) { console.warn(`[admin] volumes-perf ${name} failed: ${e?.message ?? e}`); return null; }
}

const dayStart = sql`date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - make_interval(days => ${VOLUMES_PERF_DAYS - 1})`;

async function loadSaves(days: string[]): Promise<NonNullable<VolumesPerf['saves']>> {
  const rows = (await bounded((tx) => tx.execute(sql`
    WITH s AS (
      SELECT to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
             CASE WHEN jsonb_typeof(COALESCE(c.stats->'duration_ms', c.stats->'durationMs')) = 'number'
                  THEN COALESCE(c.stats->>'duration_ms', c.stats->>'durationMs')::float8 END AS dur,
             CASE WHEN jsonb_typeof(COALESCE(c.stats->'dirty_blocks', c.stats->'dirtyBlocks')) = 'number'
                  THEN COALESCE(c.stats->>'dirty_blocks', c.stats->>'dirtyBlocks')::float8 ELSE 0 END AS dirty
        FROM volume_commits c
        JOIN volumes v ON v.id = c.volume_id
       WHERE c.kind IN ('fast', 'side')
         AND c.created_at >= ${dayStart}
         AND v.vol_format = 2
    )
    SELECT day,
           CASE WHEN dirty <= 8 THEN 'le8' WHEN dirty <= 64 THEN 'le64' WHEN dirty <= 512 THEN 'le512' ELSE 'gt512' END AS bucket,
           count(*)::int AS n,
           count(*) FILTER (WHERE dur > ${SLOW_SAVE_MS})::int AS slow,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY dur) AS p50,
           percentile_cont(0.9) WITHIN GROUP (ORDER BY dur) AS p90
      FROM s
     WHERE dur > 0
     GROUP BY 1, 2
  `))) as any[];
  const by = new Map<string, any>(rows.map((r) => [`${r.bucket}|${r.day}`, r]));
  const slow = new Map<string, number>();
  for (const r of rows) slow.set(r.day, (slow.get(r.day) ?? 0) + Number(r.slow));
  return {
    buckets: SAVE_BUCKETS.map((b) => ({
      key: b.key, label: b.label,
      points: days.map((day) => { const r = by.get(`${b.key}|${day}`); return { day, n: r ? Number(r.n) : 0, p50Ms: ms(r?.p50), p90Ms: ms(r?.p90) }; }),
    })),
    over60s: days.map((day) => ({ day, n: slow.get(day) ?? 0 })),
  };
}

async function loadStops(days: string[]): Promise<NonNullable<VolumesPerf['stops']>> {
  const rows = (await bounded((tx) => tx.execute(sql`
    WITH st AS (
      SELECT s.org_id,
             to_char(hc.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
             extract(epoch FROM hc.finished_at - hc.picked_at) * 1000 AS run_ms
        FROM host_commands hc
        JOIN sandboxes s ON s.id = hc.sandbox_id
       WHERE hc.op = 'sandbox.stop' AND hc.status = 'done'
         AND hc.created_at >= ${dayStart}
         AND hc.picked_at IS NOT NULL AND hc.finished_at IS NOT NULL
    ), top AS (
      SELECT org_id FROM st GROUP BY org_id ORDER BY count(*) DESC, org_id LIMIT ${TOP_STOP_ORGS}
    )
    SELECT st.org_id, o.name, st.day, count(*)::int AS n,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY run_ms) AS p50,
           percentile_cont(0.9) WITHIN GROUP (ORDER BY run_ms) AS p90
      FROM st
      JOIN top USING (org_id)
      LEFT JOIN bauth_organization o ON o.id = st.org_id
     GROUP BY st.org_id, o.name, st.day
  `))) as any[];
  const orgs = new Map<string, { orgId: string; name: string | null; n: number; byDay: Map<string, any> }>();
  for (const r of rows) {
    const o = orgs.get(r.org_id) ?? { orgId: r.org_id, name: r.name ?? null, n: 0, byDay: new Map() };
    o.n += Number(r.n);
    o.byDay.set(r.day, r);
    orgs.set(r.org_id, o);
  }
  return {
    orgs: [...orgs.values()].sort((a, b) => b.n - a.n).map((o) => ({
      orgId: o.orgId, name: o.name, n: o.n,
      points: days.map((day) => { const r = o.byDay.get(day); return { day, n: r ? Number(r.n) : 0, p50Ms: ms(r?.p50), p90Ms: ms(r?.p90) }; }),
    })),
  };
}

async function loadDedupe(): Promise<NonNullable<VolumesPerf['dedupe']>> {
  // region_state holds one row per swept org; a figure older than two weeks is
  // an org no longer swept.
  const rows = (await bounded((tx) => tx.execute(sql`
    SELECT substr(r.key, length('vol.gc.dedup.org.') + 1) AS org_id, o.name,
           (r.value->'census'->>'logical')::float8 AS census_logical,
           (r.value->'census'->>'billed')::float8 AS billed,
           (r.value->'all'->>'logical')::float8 AS logical,
           (r.value->'all'->>'stored')::float8 AS stored
      FROM region_state r
      LEFT JOIN bauth_organization o ON o.id = substr(r.key, length('vol.gc.dedup.org.') + 1)
     WHERE r.key LIKE 'vol.gc.dedup.org.%' AND r.updated_at > now() - interval '14 days'
  `))) as any[];
  const orgs = rows.map((r) => {
    // Each ratio reads its own record's logical bytes: the heads figure for
    // stored, the census for billed.
    const logical = r.logical == null ? null : Number(r.logical);
    const stored = r.stored == null ? null : Number(r.stored);
    const billed = r.billed == null || Number(r.billed) <= 0 ? null : Number(r.billed);
    const cLogical = r.census_logical == null ? null : Number(r.census_logical);
    return { orgId: r.org_id as string, name: (r.name ?? null) as string | null, logicalBytes: cLogical ?? logical ?? 0,
      storedBytes: stored, billedBytes: billed, storedRatio: ratio(logical, stored), billedRatio: ratio(cLogical, billed) };
  }).filter((o) => o.storedRatio != null || o.billedRatio != null);
  orgs.sort((a, b) => b.logicalBytes - a.logicalBytes);
  return { orgs: orgs.slice(0, TOP_DEDUPE_ORGS) };
}

export async function volumesPerf(now = Date.now()): Promise<VolumesPerf> {
  const days = utcDays(VOLUMES_PERF_DAYS, now);
  const [saves, stops, dedupe] = await Promise.all([
    section('saves', () => loadSaves(days)),
    section('stops', () => loadStops(days)),
    section('dedupe', () => loadDedupe()),
  ]);
  return { days, saves, stops, dedupe };
}

/** Five minutes of staleness is invisible on a daily chart; a refresh runs behind the poll. */
export const cachedVolumesPerf = () => cachedAnalytics('admin:volumes-perf', 5 * 60_000, () => volumesPerf(), { staleMs: 60 * 60_000 });
