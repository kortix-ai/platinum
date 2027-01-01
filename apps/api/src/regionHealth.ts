// Regional replication and outbox health, on /metrics.
//
// A regional control plane (docs/multi-region-db.md) reads the global tables
// from a logical-replication copy and settles money through an outbox that a
// region-leader loop ships to the global database. Both can silently fall
// behind: a stalled subscription serves stale keys, tiers and templates; a
// stalled shipper leaves usage unbilled. Neither shows up in any request, so
// each gets a gauge here — the same admin-only /metrics every other health
// signal lives on.
//
// Replication observations live in replicationHealth.ts. A fresh transport
// timestamp or worker PID alone cannot distinguish a restart loop from progress.

import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { dbGlobal, GLOBAL_DB_IS_SEPARATE, globalDbBreaker } from './db/global';
import { PT_REGION, PT_HOME_REGION, isHomeRegion } from './cpRegion';
import { publicRegionForDatacenter } from './regions';
import { unappliedMigrations } from './schemaDrift';
import { createReplicationHealthReader, replicationHealthLines, unknownReplicationHealth, type ReplicationHealth } from './replicationHealth';

const readReplication = createReplicationHealthReader({
  regional: (query) => db.execute(query), global: (query) => dbGlobal.execute(query),
});

type RegionHealth = Omit<ReplicationHealth, 'replicationLagBytes' | 'replicationHeardAgeS' | 'replicationWorkerUp'> & {
  region: string;
  homeRegion: string;
  home: boolean;
  globalDbSeparate: boolean;
  /** Bytes beyond the subscriber-confirmed publisher slot position; -1 = unknown; null = not a regional CP. */
  replicationLagBytes: number | null;
  /** Seconds since subscriber keepalive; -1 = unknown; null = not a regional CP. */
  replicationHeardAgeS: number | null;
  /** Subscription worker present (pid not null); 0 = subscription exists but no apply worker is running. */
  replicationWorkerUp: number | null;
  outboxPending: number;
  outboxOldestPendingAgeS: number;
  outboxFailing: number;
  auditPending: number;
  auditOldestPendingAgeS: number;
  auditMaxAttempts: number;
  /** 1 = the global database circuit is open (calls are refused without touching it). */
  globalCircuitOpen: number | null;
  globalCircuitShortCircuited: number | null;
};

// WHERE, not FILTER: shipped rows are kept for SHIPPED_RETENTION_DAYS, so the
// table is a million or more rows of which a handful are pending. FILTER read every
// one of them on each scrape (prod: a 926 MB scan per minute that hit the 30 s
// statement_timeout). The WHERE matches billing_settlement_outbox_pending_idx.
export const OUTBOX_HEALTH_SQL = sql`
  SELECT count(*)::int AS pending,
         count(*) FILTER (WHERE attempts > 0)::int AS failing,
         COALESCE(EXTRACT(EPOCH FROM (now() - MIN(created_at)))::int, 0) AS oldest_age_s
    FROM billing_settlement_outbox
   WHERE shipped_at IS NULL
`;

export async function regionHealth(): Promise<RegionHealth> {
  const region = publicRegionForDatacenter(PT_REGION) ?? PT_REGION ?? '';
  const base: RegionHealth = {
    ...unknownReplicationHealth(),
    region, homeRegion: PT_HOME_REGION, home: isHomeRegion(), globalDbSeparate: GLOBAL_DB_IS_SEPARATE,
    replicationLagBytes: null, replicationHeardAgeS: null, replicationWorkerUp: null,
    outboxPending: 0, outboxOldestPendingAgeS: 0, outboxFailing: 0,
    auditPending: 0, auditOldestPendingAgeS: 0, auditMaxAttempts: 0,
    globalCircuitOpen: null, globalCircuitShortCircuited: null,
  };
  const breaker = globalDbBreaker();
  if (breaker) {
    base.globalCircuitOpen = breaker.open ? 1 : 0;
    base.globalCircuitShortCircuited = breaker.shortCircuited;
  }

  const auditQ = db.execute(sql`
    SELECT count(*)::int AS pending,
           COALESCE(EXTRACT(EPOCH FROM (now() - MIN(created_at)))::int, 0) AS oldest_age_s,
           COALESCE(MAX(attempts), 0)::int AS max_attempts
      FROM audit_outbox
  `).catch(() => [{ pending: 0, oldest_age_s: 0, max_attempts: 0 }]) as Promise<Array<{ pending: number; oldest_age_s: number; max_attempts: number }>>;

  const outboxQ = db.execute(OUTBOX_HEALTH_SQL) as Promise<Array<{ pending: number; failing: number; oldest_age_s: number }>>;

  const [o, a, replication] = await Promise.all([
    outboxQ, auditQ, GLOBAL_DB_IS_SEPARATE ? readReplication() : Promise.resolve(null),
  ]);
  return {
    ...base,
    ...replication,
    outboxPending: o[0]?.pending ?? 0, outboxFailing: o[0]?.failing ?? 0, outboxOldestPendingAgeS: o[0]?.oldest_age_s ?? 0,
    auditPending: a[0]?.pending ?? 0, auditOldestPendingAgeS: a[0]?.oldest_age_s ?? 0, auditMaxAttempts: a[0]?.max_attempts ?? 0,
  };
}

/** Prometheus lines for /metrics. Never throws: a failed read reports -1 rather than taking the whole scrape down. */
export async function regionHealthLines(): Promise<string[]> {
  let h: RegionHealth;
  try {
    h = await regionHealth();
  } catch (e) {
    console.warn(`[region-health] read failed: ${(e as Error).message}`);
    h = {
      ...unknownReplicationHealth(),
      region: publicRegionForDatacenter(PT_REGION) ?? PT_REGION ?? '', homeRegion: PT_HOME_REGION, home: isHomeRegion(),
      globalDbSeparate: GLOBAL_DB_IS_SEPARATE,
      replicationLagBytes: GLOBAL_DB_IS_SEPARATE ? -1 : null, replicationHeardAgeS: GLOBAL_DB_IS_SEPARATE ? -1 : null,
      replicationWorkerUp: GLOBAL_DB_IS_SEPARATE ? 0 : null,
      outboxPending: -1, outboxOldestPendingAgeS: -1, outboxFailing: -1,
      auditPending: -1, auditOldestPendingAgeS: -1, auditMaxAttempts: -1,
      globalCircuitOpen: globalDbBreaker()?.open ? 1 : (GLOBAL_DB_IS_SEPARATE ? 0 : null),
      globalCircuitShortCircuited: globalDbBreaker()?.shortCircuited ?? null,
    };
  }
  const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const lines = [
    `# HELP platinum_region_info This control plane's region. home=1 when it owns the global database; global_db=separate when it settles through an outbox.`,
    `# TYPE platinum_region_info gauge`,
    `platinum_region_info{region="${esc(h.region)}",home_region="${esc(h.homeRegion)}",home="${h.home ? 1 : 0}",global_db="${h.globalDbSeparate ? 'separate' : 'shared'}"} 1`,
    `# HELP platinum_settlement_outbox_pending Settlement rows written here and not yet applied in the global database.`,
    `# TYPE platinum_settlement_outbox_pending gauge`,
    `platinum_settlement_outbox_pending ${h.outboxPending}`,
    `# HELP platinum_settlement_outbox_oldest_pending_age_s Seconds since the oldest unshipped settlement row was written. Climbs when the shipper cannot reach the global database.`,
    `# TYPE platinum_settlement_outbox_oldest_pending_age_s gauge`,
    `platinum_settlement_outbox_oldest_pending_age_s ${h.outboxOldestPendingAgeS}`,
    `# HELP platinum_settlement_outbox_failing Unshipped settlement rows that have failed at least once. The shipper stops at the first failure, so one of these blocks everything behind it.`,
    `# TYPE platinum_settlement_outbox_failing gauge`,
    `platinum_settlement_outbox_failing ${h.outboxFailing}`,
  ];
  // Serving on a schema this tree does not describe. 0 is the only healthy
  // value; -1 means the check itself could not run. us-east served two
  // migrations behind its code for hours and nothing reported it.
  const drift = await unappliedMigrations();
  lines.push(
    `# HELP platinum_migrations_unapplied Migrations this build declares that the database has never applied. 0 = the schema matches the code. -1 = could not check.`,
    `# TYPE platinum_migrations_unapplied gauge`,
    `platinum_migrations_unapplied ${drift.count}`,
  );
  if (h.globalDbSeparate) {
    lines.push(
      `# HELP platinum_audit_outbox_pending Audit rows committed in this region and not yet in the global audit_events.`,
      `# TYPE platinum_audit_outbox_pending gauge`,
      `platinum_audit_outbox_pending ${h.auditPending}`,
      `# HELP platinum_audit_outbox_oldest_pending_age_s Age of the oldest audit row still waiting to ship.`,
      `# TYPE platinum_audit_outbox_oldest_pending_age_s gauge`,
      `platinum_audit_outbox_oldest_pending_age_s ${h.auditOldestPendingAgeS}`,
      `# HELP platinum_audit_outbox_max_attempts Highest retry count among waiting audit rows; above 0 a batch is stuck.`,
      `# TYPE platinum_audit_outbox_max_attempts gauge`,
      `platinum_audit_outbox_max_attempts ${h.auditMaxAttempts}`,
      `# HELP platinum_global_db_circuit_open 1 = the breaker tripped and no call has succeeded since: calls to the global database are refused, except one trial at a time.`,
      `# TYPE platinum_global_db_circuit_open gauge`,
      `platinum_global_db_circuit_open ${h.globalCircuitOpen ?? 0}`,
      `# HELP platinum_global_db_circuit_refused_total Calls refused by the breaker since this process started.`,
      `# TYPE platinum_global_db_circuit_refused_total counter`,
      `platinum_global_db_circuit_refused_total ${h.globalCircuitShortCircuited ?? 0}`,
    );
    lines.push(...replicationHealthLines({ ...h,
      replicationLagBytes: h.replicationLagBytes ?? -1,
      replicationHeardAgeS: h.replicationHeardAgeS ?? -1,
      replicationWorkerUp: h.replicationWorkerUp ?? 0,
    }));
  }
  return lines;
}
