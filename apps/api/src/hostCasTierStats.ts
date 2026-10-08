// Where each host's CAS chunks are served from: L1 (host-local disk), L2
// (regional cache node), S3 origin, or trash — plus the L2 request outcomes.
//
// The host-agent sends `casTierTotals` on its 30 s heartbeat branch as
// CUMULATIVE counters since the agent started. This module turns consecutive
// beats into increases and adds them to one row per host per hour
// (host_cas_tier_hourly), keeping the last cumulative values in
// host_cas_tier_cursor. A dropped beat loses nothing: the next one still
// carries the whole total.
//
// Restart detection: a different agentInstanceId, or any counter lower than
// the cursor, means the agent's totals started again from zero, so the value
// reported is itself the increase.
//
// The node's own counters cannot show this split. Chunk-source columns count
// chunk slots; l2_*/s3_* attempt columns count real requests, and L2 hits are
// derived as attempts - misses - timeouts - errors.

import { z } from 'zod';
import { sql } from 'drizzle-orm';
import { db } from './db/client';

const Counter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const CasTierTotalsBody = z.object({
  materializes: Counter,
  l1: Counter,
  l2: Counter,
  s3: Counter,
  trash: Counter,
  zeroed: Counter,
  l2Attempts: Counter,
  l2Misses: Counter,
  l2Timeouts: Counter,
  l2Errors: Counter,
  s3Attempts: Counter,
  s3Errors: Counter,
  bytesL2: Counter,
  bytesS3: Counter,
  bytesTrash: Counter,
  // Per chunk class, cause and snapshot age. Optional: an agent that predates
  // them sends none, and its rows carry zeros there.
  l2Template: Counter.default(0),
  s3Template: Counter.default(0),
  l2SnapMem: Counter.default(0),
  s3SnapMem: Counter.default(0),
  l2SnapRootfs: Counter.default(0),
  s3SnapRootfs: Counter.default(0),
  s3Create: Counter.default(0),
  s3Resume: Counter.default(0),
  s3Fetch: Counter.default(0),
  s3Prewarm: Counter.default(0),
  s3Warm: Counter.default(0),
  s3Other: Counter.default(0),
  s3SnapUnder1d: Counter.default(0),
  s3Snap1To3d: Counter.default(0),
  s3SnapOver3d: Counter.default(0),
});

export type CasTierTotals = z.infer<typeof CasTierTotalsBody>;

/** Wire field → column, in one place so the cursor, the hourly upsert and the
 * admin read cannot disagree on a name. */
export const CAS_TIER_COLUMNS = {
  materializes: 'materializes',
  l1: 'l1',
  l2: 'l2',
  s3: 's3',
  trash: 'trash',
  zeroed: 'zeroed',
  l2Attempts: 'l2_attempts',
  l2Misses: 'l2_misses',
  l2Timeouts: 'l2_timeouts',
  l2Errors: 'l2_errors',
  s3Attempts: 's3_attempts',
  s3Errors: 's3_errors',
  bytesL2: 'bytes_l2',
  bytesS3: 'bytes_s3',
  bytesTrash: 'bytes_trash',
  l2Template: 'l2_template',
  s3Template: 's3_template',
  l2SnapMem: 'l2_snap_mem',
  s3SnapMem: 's3_snap_mem',
  l2SnapRootfs: 'l2_snap_rootfs',
  s3SnapRootfs: 's3_snap_rootfs',
  s3Create: 's3_create',
  s3Resume: 's3_resume',
  s3Fetch: 's3_fetch',
  s3Prewarm: 's3_prewarm',
  s3Warm: 's3_warm',
  s3Other: 's3_other',
  s3SnapUnder1d: 's3_snap_under_1d',
  s3Snap1To3d: 's3_snap_1_to_3d',
  s3SnapOver3d: 's3_snap_over_3d',
} as const satisfies Record<keyof CasTierTotals, string>;

const FIELDS = Object.keys(CAS_TIER_COLUMNS) as (keyof CasTierTotals)[];

/** The increase since the cursor, or the whole value after a restart. */
export function casTierDelta(
  cursor: { agentInstanceId: string; totals: CasTierTotals } | null,
  agentInstanceId: string,
  totals: CasTierTotals,
): { delta: CasTierTotals; reset: boolean } {
  // A field a caller did not carry (an older agent's shape) reads as zero.
  const v = (t: Partial<CasTierTotals>, f: keyof CasTierTotals) => t[f] ?? 0;
  const reset = !cursor
    || cursor.agentInstanceId !== agentInstanceId
    || FIELDS.some((f) => v(totals, f) < v(cursor.totals, f));
  const delta = {} as CasTierTotals;
  for (const f of FIELDS) delta[f] = reset ? v(totals, f) : v(totals, f) - v(cursor!.totals, f);
  return { delta, reset };
}

const cols = (prefix = '') => sql.raw(FIELDS.map((f) => prefix + CAS_TIER_COLUMNS[f]).join(', '));
const vals = (t: CasTierTotals) => sql.join(FIELDS.map((f) => sql`${t[f]}`), sql`, `);

export async function ingestHostCasTierTotals(hostId: string, agentInstanceId: string, totals: CasTierTotals): Promise<void> {
  await db.transaction(async (tx) => {
    // Seed-or-lock the cursor so two overlapping beats from one host apply in
    // order instead of both diffing against the same old values.
    const rows = await tx.execute(sql`
      SELECT agent_instance_id, ${cols()} FROM host_cas_tier_cursor WHERE host_id = ${hostId} FOR UPDATE`) as any[];
    const row = rows[0];
    const cursor = row
      ? {
          agentInstanceId: String(row.agent_instance_id),
          totals: Object.fromEntries(FIELDS.map((f) => [f, Number(row[CAS_TIER_COLUMNS[f]])])) as CasTierTotals,
        }
      : null;
    const { delta } = casTierDelta(cursor, agentInstanceId, totals);

    if (FIELDS.some((f) => delta[f] > 0)) {
      const add = sql.raw(FIELDS.map((f) => `${CAS_TIER_COLUMNS[f]} = host_cas_tier_hourly.${CAS_TIER_COLUMNS[f]} + EXCLUDED.${CAS_TIER_COLUMNS[f]}`).join(', '));
      await tx.execute(sql`
        INSERT INTO host_cas_tier_hourly (host_id, hour, ${cols()})
        VALUES (${hostId}, date_trunc('hour', now()), ${vals(delta)})
        ON CONFLICT (host_id, hour) DO UPDATE SET ${add}, updated_at = now()`);
    }

    const set = sql.raw(FIELDS.map((f) => `${CAS_TIER_COLUMNS[f]} = EXCLUDED.${CAS_TIER_COLUMNS[f]}`).join(', '));
    await tx.execute(sql`
      INSERT INTO host_cas_tier_cursor (host_id, agent_instance_id, ${cols()})
      VALUES (${hostId}, ${agentInstanceId}, ${vals(totals)})
      ON CONFLICT (host_id) DO UPDATE SET agent_instance_id = EXCLUDED.agent_instance_id, ${set}, updated_at = now()`);
  });
}

export const CAS_TIER_WINDOWS = { '24h': 24, '7d': 24 * 7 } as const;
export type CasTierWindow = keyof typeof CAS_TIER_WINDOWS;

type TierCounts = { [K in keyof typeof CAS_TIER_COLUMNS as (typeof CAS_TIER_COLUMNS)[K]]: number } & { l2_hits: number };

const withHits = (r: Record<string, unknown>): TierCounts => {
  const out = Object.fromEntries(FIELDS.map((f) => [CAS_TIER_COLUMNS[f], Number(r[CAS_TIER_COLUMNS[f]] ?? 0)])) as TierCounts;
  out.l2_hits = Math.max(0, out.l2_attempts - out.l2_misses - out.l2_timeouts - out.l2_errors);
  return out;
};

/** Fleet totals and per-host rows for the admin Cache nodes panel. Every
 * non-gone host is listed, plus a gone one that still has rows in the window.
 * `reporting` is false for a host that has never sent the block (an agent
 * that predates it, or S3 off). */
export async function readCasTierStats(window: CasTierWindow) {
  const hours = CAS_TIER_WINDOWS[window];
  const sums = sql.raw(FIELDS.map((f) => `COALESCE(SUM(t.${CAS_TIER_COLUMNS[f]}), 0)::bigint AS ${CAS_TIER_COLUMNS[f]}`).join(', '));
  const rows = await db.execute(sql`
    SELECT h.id, h.region, h.zone, h.public_ip, h.state,
           (c.host_id IS NOT NULL) AS reporting,
           MAX(t.updated_at) AS last_sample_at,
           ${sums}
      FROM hosts h
      LEFT JOIN host_cas_tier_cursor c ON c.host_id = h.id
      LEFT JOIN host_cas_tier_hourly t ON t.host_id = h.id AND t.hour >= date_trunc('hour', now()) - make_interval(hours => ${hours})
     WHERE h.state <> 'gone' OR t.host_id IS NOT NULL
     GROUP BY h.id, c.host_id
     ORDER BY h.region, h.zone, h.id`) as any[];

  const hosts = rows.map((r) => ({
    id: String(r.id),
    region: r.region ?? null,
    zone: r.zone ?? null,
    public_ip: r.public_ip ?? null,
    state: r.state ?? null,
    reporting: !!r.reporting,
    last_sample_at: r.last_sample_at ? new Date(r.last_sample_at).toISOString() : null,
    ...withHits(r),
  }));
  const totals = withHits(Object.fromEntries(FIELDS.map((f) => {
    const col = CAS_TIER_COLUMNS[f];
    return [col, hosts.reduce((s, h) => s + h[col], 0)];
  })));
  return {
    window,
    // Whole hourly buckets: the current partial hour plus `hours` before it.
    since: new Date(Math.floor(Date.now() / 3600_000) * 3600_000 - hours * 3600_000).toISOString(),
    totals,
    hosts,
  };
}

/** Reconciler retention for the hourly rows. Cursor rows live as long as the
 * host (FK cascade). */
export async function purgeCasTierStats(retentionDays: number): Promise<number> {
  const rows = await db.execute(sql`
    DELETE FROM host_cas_tier_hourly WHERE hour < now() - make_interval(days => ${retentionDays}) RETURNING 1`) as any[];
  return rows.length;
}
