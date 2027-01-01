/** Read side of volume metering.
 *
 * Reports what was metered and what was actually debited as separate numbers
 * (and, apart from both, what was charged but is still being collected). They differ whenever the meter is on but enforcement is off, which
 * is the normal state while a price is being trialled — collapsing them into
 * one "cost" would make a dry run indistinguishable from a real charge.
 */
import { sql, type SQL } from 'drizzle-orm';
import { db } from './db/client';

type VolumeUsageRow = {
  resource_kind: 'volume' | 'volume_snapshot' | 'scratch' | 'worker_storage' | 'browser_recording';
  resource_id: string;
  gib_hours: number;
  /** What the meter computed, whether or not anyone was charged. */
  metered_micros: number;
  /** What was charged: 0 while enforcement is off. Includes any share of the
   *  summary's total_pending_micros, which is per org, not per resource. */
  debited_micros: number;
  /** False if the day was not one contiguous run at one size and one price. */
  uniform: boolean;
  days: number;
  /** A volume's derived sub_path images and the history they keep retained
   *  and billed (vol/gc.ts mountImagePins). null: none used in 7 days. */
  mount_image_pins?: import('./vol/gc').MountImagePins | null;
};

type VolumeUsageSummary = {
  from_day: string | null;
  to_day: string | null;
  total_gib_hours: number;
  total_metered_micros: number;
  /** Taken from the wallet: charged on the receipts, less total_pending_micros. */
  total_debited_micros: number;
  /** Charged on the receipts but still in the settlement outbox, not yet taken from the wallet. */
  total_pending_micros: number;
  by_kind: { resource_kind: string; gib_hours: number; metered_micros: number; debited_micros: number }[];
  resources: VolumeUsageRow[];
};

/** UTC day strings, because usage_day is stored in UTC. Using the session
 *  timezone here would silently shift every boundary by the server's offset. */
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export async function getVolumeUsage(
  orgId: string,
  opts: { sinceMs?: number; untilMs?: number; limit?: number } = {},
): Promise<VolumeUsageSummary> {
  const limit = Math.max(1, Math.min(1000, Math.trunc(opts.limit ?? 200)));
  const from = utcDay(opts.sinceMs ?? Date.now() - 30 * 86_400_000);
  const to = utcDay(opts.untilMs ?? Date.now());
  const rows = await db.execute(sql`
    SELECT resource_kind, resource_id,
           SUM(gib_hours)::float8      AS gib_hours,
           SUM(amount_micros)::bigint  AS metered_micros,
           SUM(debited_micros)::bigint AS debited_micros,
           bool_and(uniform)           AS uniform,
           COUNT(*)::int               AS days
      FROM volume_billing_usage
     WHERE org_id = ${orgId} AND usage_day >= ${from} AND usage_day <= ${to}
     GROUP BY resource_kind, resource_id
     ORDER BY metered_micros DESC, resource_id
     LIMIT ${limit}
  `) as any[];

  const resources: VolumeUsageRow[] = rows.map((r) => ({
    resource_kind: r.resource_kind,
    resource_id: r.resource_id,
    gib_hours: Number(r.gib_hours ?? 0),
    metered_micros: Number(r.metered_micros ?? 0),
    debited_micros: Number(r.debited_micros ?? 0),
    uniform: r.uniform !== false,
    days: Number(r.days ?? 0),
  }));
  await attachMountImagePins(resources);

  // Totals are over EVERY row in the window, not the LIMITed page above: a
  // truncated `resources` list must never shrink the org's total.
  const kinds = await db.execute(sql`
    SELECT resource_kind,
           SUM(gib_hours)::float8      AS gib_hours,
           SUM(amount_micros)::bigint  AS metered_micros,
           SUM(debited_micros)::bigint AS debited_micros
      FROM volume_billing_usage
     WHERE org_id = ${orgId} AND usage_day >= ${from} AND usage_day <= ${to}
     GROUP BY resource_kind
  `) as any[];
  const byKind = kinds.map((k) => ({
    resource_kind: k.resource_kind,
    gib_hours: Number(k.gib_hours ?? 0),
    metered_micros: Number(k.metered_micros ?? 0),
    debited_micros: Number(k.debited_micros ?? 0),
  }));
  // A receipt's debited_micros is written when the interval settles; the
  // wallet is debited when its outbox row ships, normally right after, but a
  // held wallet row or an unreachable home database leaves it owed. The
  // debit rows still waiting for the months this window touches are pending,
  // not debited. One whose ledger row exists already shipped and only lost
  // its acknowledgement (its key IS the ledger idempotency key).
  const [owed] = await db.execute(sql`
    SELECT COALESCE(SUM(ob.micros), 0)::bigint AS micros
      FROM billing_settlement_outbox ob
     WHERE ob.org_id = ${orgId} AND ob.kind = 'volume' AND ob.target = 'debit' AND ob.shipped_at IS NULL
       AND ob.period_start >= ${from.slice(0, 7) + '-01T00:00:00.000Z'}::timestamptz
       AND ob.period_start <= ${to + 'T00:00:00.000Z'}::timestamptz
       AND NOT EXISTS (SELECT 1 FROM credit_ledger cl WHERE cl.idempotency_key = ob.key)
  `) as any[];
  const charged = byKind.reduce((a, k) => a + k.debited_micros, 0);
  const pending = Math.min(charged, Number(owed?.micros ?? 0));
  return {
    from_day: resources.length ? from : null,
    to_day: resources.length ? to : null,
    total_gib_hours: byKind.reduce((a, k) => a + k.gib_hours, 0),
    total_metered_micros: byKind.reduce((a, k) => a + k.metered_micros, 0),
    total_debited_micros: charged - pending,
    total_pending_micros: pending,
    by_kind: byKind.sort((a, b) => b.metered_micros - a.metered_micros),
    resources,
  };
}

// ── volume spend for the org-wide usage readers ──────────────────────────
// billing.ts's getOrgUsage / getOrgPeriodUsage / getOrgUsageSeries add these to
// what the sandbox meters report, so "spent", the usage chart, cost by resource
// and the org spend limit all see volumes. METERED, like the sandbox rows those
// readers sum: what was debited is the ledger's business, not the report's.
// Per-member caps see a volume through the member who created it
// (volumes.created_by); see volumeUserPeriodSpend.

type Ex = { execute: (q: any) => Promise<any> };

/** The by_event key a volume kind reports under, beside "sandbox.uptime/cpu". */
export const volumeUsageKey = (kind: string) => `volume.storage/${kind}`;

export type VolumeSpend = { resource_kind: string; gib_hours: number; micros: number; days: number };

const spendRows = (rows: any[]): VolumeSpend[] => rows.map((r) => ({
  resource_kind: r.resource_kind,
  gib_hours: Number(r.gib_hours ?? 0),
  micros: Number(r.micros ?? 0),
  days: Number(r.days ?? 0),
}));

/**
 * One UTC month, EXACT: a receipt is one UTC day, so a month is a whole set of
 * them and the sum needs no apportioning. The spend-limit read.
 */
export async function volumePeriodSpend(orgId: string, periodStartMs: number, ex: Ex = db): Promise<VolumeSpend[]> {
  const d = new Date(periodStartMs);
  const from = utcDay(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
  const to = utcDay(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
  return spendRows(await ex.execute(sql`
    SELECT resource_kind, SUM(gib_hours)::float8 AS gib_hours, SUM(amount_micros)::float8 AS micros, COUNT(*)::int AS days
      FROM volume_billing_usage
     WHERE org_id = ${orgId} AND usage_day >= ${from} AND usage_day < ${to}
     GROUP BY resource_kind
  `) as any[]);
}

/**
 * volumePeriodSpend per member: each receipt attributed to the member who
 * created its volume, over the same exact UTC month. One row per member with
 * attributed spend; `userId` narrows it to one. Unattributed volumes (NULL
 * created_by) count toward the org cap only.
 */
export async function volumeUserPeriodSpend(
  orgId: string, periodStartMs: number, ex: Ex = db, userId?: string,
): Promise<Map<string, number>> {
  const rows = await ex.execute(volumeUserPeriodSql(orgId, periodStartMs, userId)) as any[];
  return new Map(rows.map((r) => [r.user_id as string, Number(r.micros ?? 0)]));
}

/** The (user_id, micros) aggregate behind volumeUserPeriodSpend, for a caller that folds it into its own query. */
export function volumeUserPeriodSql(orgId: string, periodStartMs: number, userId?: string): SQL {
  const d = new Date(periodStartMs);
  const from = utcDay(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
  const to = utcDay(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
  // Volumes and scratch disks (sandbox_scratch_disks, migration 0159), each by
  // the member who created it.
  return sql`
    SELECT o.created_by AS user_id, SUM(u.amount_micros)::float8 AS micros
      FROM volume_billing_usage u
      JOIN (SELECT id, org_id, created_by, 'volume'::text AS kind FROM volumes
            UNION ALL
            SELECT id, org_id, created_by, 'scratch'::text AS kind FROM sandbox_scratch_disks) o
        ON o.id = u.resource_id AND o.org_id = u.org_id AND o.kind = u.resource_kind
     WHERE u.org_id = ${orgId} AND u.resource_kind IN ('volume', 'scratch')
       AND u.usage_day >= ${from} AND u.usage_day < ${to}
       AND ${userId === undefined ? sql`o.created_by IS NOT NULL` : sql`o.created_by = ${userId}`}
     GROUP BY o.created_by`;
}

/** Share of a receipt's settled span that lies at or after `from`. */
const tail = (from: SQL) => sql`CASE WHEN u.started_at >= ${from} THEN 1
       ELSE EXTRACT(EPOCH FROM (u.settled_through - ${from}))::numeric
            / NULLIF(EXTRACT(EPOCH FROM (u.settled_through - u.started_at))::numeric, 0) END`;

/** Since `sinceMs` up to now, the day the window opens on apportioned by its settled span. */
export async function volumeWindowSpend(orgId: string, sinceMs: number, ex: Ex = db): Promise<VolumeSpend[]> {
  const from = sql`${new Date(sinceMs).toISOString()}::timestamptz`;
  return spendRows(await ex.execute(sql`
    SELECT resource_kind,
           SUM(u.gib_hours * ${tail(from)})::float8     AS gib_hours,
           SUM(u.amount_micros * ${tail(from)})::float8 AS micros,
           COUNT(*)::int                                AS days
      FROM volume_billing_usage u
     WHERE u.org_id = ${orgId} AND u.usage_day >= ${utcDay(sinceMs)} AND u.settled_through > ${from}
     GROUP BY resource_kind
  `) as any[]);
}

/**
 * Metered volume µ$ per UTC bucket from `sinceMs`, each receipt spread evenly
 * over its settled span. Keyed by the bucket's ISO start, the series reader's
 * own key.
 */
export async function volumeSeriesSpend(orgId: string, sinceMs: number, step: 'hour' | 'day', ex: Ex = db): Promise<Map<string, number>> {
  const from = sql`${new Date(sinceMs).toISOString()}::timestamptz`;
  const iv = sql.raw(step === 'hour' ? `interval '1 hour'` : `interval '1 day'`);
  // The walk is in plain UTC timestamps (see usageSeries): a timestamptz plus
  // an interval is DST-aware in the session zone.
  const bstart = sql`(b.bucket_utc AT TIME ZONE 'UTC')`;
  const bend = sql`((b.bucket_utc + ${iv}) AT TIME ZONE 'UTC')`;
  const rows = await ex.execute(sql`
    SELECT to_char(b.bucket_utc, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS bucket,
           SUM(u.amount_micros
               * EXTRACT(EPOCH FROM (LEAST(u.settled_through, ${bend}) - GREATEST(u.started_at, ${bstart}, ${from})))::numeric
               / EXTRACT(EPOCH FROM (u.settled_through - u.started_at))::numeric)::float8 AS micros
      FROM volume_billing_usage u
      CROSS JOIN LATERAL generate_series(
             date_trunc(${step}, GREATEST(u.started_at, ${from}) AT TIME ZONE 'UTC'),
             u.settled_through AT TIME ZONE 'UTC', ${iv}) AS b(bucket_utc)
     WHERE u.org_id = ${orgId} AND u.usage_day >= ${utcDay(sinceMs)}
       AND u.settled_through > ${from} AND u.settled_through > u.started_at
       AND ${bstart} < u.settled_through
     GROUP BY 1
  `) as any[];
  return new Map(rows.map((r) => [new Date(r.bucket).toISOString(), Number(r.micros ?? 0)]));
}

/** Volumes on this page that a mount image pins, at most this many measured per call. */
const PIN_SCAN_MAX = 50;

/** Fill mount_image_pins on the page's volumes: null unless a derived sub_path
 *  image was used in the last 7 days, which is when it holds history. */
async function attachMountImagePins(resources: VolumeUsageRow[]): Promise<void> {
  const vols = resources.filter((r) => r.resource_kind === 'volume');
  for (const r of vols) r.mount_image_pins = null;
  if (!vols.length) return;
  const { mountImagePins, SUBIMAGE_PIN_DAYS } = await import('./vol/gc');
  const pinned = await db.execute(sql`
    SELECT DISTINCT volume_id FROM volume_subimages
     WHERE volume_id IN (${sql.join(vols.map((r) => sql`${r.resource_id}`), sql`, `)})
       AND last_used_at > now() - make_interval(days => ${SUBIMAGE_PIN_DAYS})
     LIMIT ${PIN_SCAN_MAX}`) as Array<{ volume_id: string }>;
  for (const { volume_id } of pinned) {
    const row = vols.find((r) => r.resource_id === volume_id);
    if (row) row.mount_image_pins = await mountImagePins(volume_id);
  }
}
