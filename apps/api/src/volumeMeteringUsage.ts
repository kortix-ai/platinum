/** Read side of volume metering.
 *
 * Reports what was metered and what was actually debited as two separate
 * numbers. They differ whenever the meter is on but enforcement is off, which
 * is the normal state while a price is being trialled — collapsing them into
 * one "cost" would make a dry run indistinguishable from a real charge.
 */
import { sql } from 'drizzle-orm';
import { db } from './db/client';

export type VolumeUsageRow = {
  resource_kind: 'volume' | 'volume_snapshot';
  resource_id: string;
  gib_hours: number;
  /** What the meter computed, whether or not anyone was charged. */
  metered_micros: number;
  /** What was actually taken from the wallet. 0 while enforcement is off. */
  debited_micros: number;
  /** False if the day was not one contiguous run at one size and one price. */
  uniform: boolean;
  days: number;
};

export type VolumeUsageSummary = {
  from_day: string | null;
  to_day: string | null;
  total_gib_hours: number;
  total_metered_micros: number;
  total_debited_micros: number;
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

  // Totals come from the same query result, so a truncated `resources` list can
  // never disagree with the totals shown beside it.
  const byKind = new Map<string, { resource_kind: string; gib_hours: number; metered_micros: number; debited_micros: number }>();
  for (const r of resources) {
    const k = byKind.get(r.resource_kind) ?? { resource_kind: r.resource_kind, gib_hours: 0, metered_micros: 0, debited_micros: 0 };
    k.gib_hours += r.gib_hours; k.metered_micros += r.metered_micros; k.debited_micros += r.debited_micros;
    byKind.set(r.resource_kind, k);
  }
  return {
    from_day: resources.length ? from : null,
    to_day: resources.length ? to : null,
    total_gib_hours: resources.reduce((a, r) => a + r.gib_hours, 0),
    total_metered_micros: resources.reduce((a, r) => a + r.metered_micros, 0),
    total_debited_micros: resources.reduce((a, r) => a + r.debited_micros, 0),
    by_kind: [...byKind.values()].sort((a, b) => b.metered_micros - a.metered_micros),
    resources,
  };
}
