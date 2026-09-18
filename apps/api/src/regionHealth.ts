// The two numbers a regional control plane must be watched by, on /metrics.
//
// A regional control plane (docs/multi-region-db.md) reads the global tables
// from a logical-replication copy and settles money through an outbox that a
// region-leader loop ships to the global database. Both can silently fall
// behind: a stalled subscription serves stale keys, tiers and templates; a
// stalled shipper leaves usage unbilled. Neither shows up in any request, so
// each gets a gauge here — the same admin-only /metrics every other health
// signal lives on.
//
// Replication lag is measured in BYTES between the publisher's current WAL
// position and the subscriber's last applied position (pg_wal_lsn_diff), read
// from both sides in one pipelined round trip each. The time-based figure the
// subscriber alone can give (latest_end_time) only advances on keepalives, so
// an idle link would read as ten seconds behind; bytes are exact at any load.

import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { dbGlobal, GLOBAL_DB_IS_SEPARATE, globalDbBreaker } from './db/global';
import { PT_REGION, PT_HOME_REGION, isHomeRegion } from './cpRegion';
import { publicRegionForDatacenter } from './regions';
import { unappliedMigrations } from './schemaDrift';

export type RegionHealth = {
  region: string;
  homeRegion: string;
  home: boolean;
  globalDbSeparate: boolean;
  /** Bytes the replicated global copy trails the publisher; -1 = no subscription visible; null = not a regional CP. */
  replicationLagBytes: number | null;
  /** Seconds since the subscriber last heard from the publisher; -1 = no subscription visible; null = not a regional CP. */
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

export async function regionHealth(): Promise<RegionHealth> {
  const region = publicRegionForDatacenter(PT_REGION) ?? PT_REGION ?? '';
  const base: RegionHealth = {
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

  const outboxQ = db.execute(sql`
    SELECT count(*) FILTER (WHERE shipped_at IS NULL)::int AS pending,
           count(*) FILTER (WHERE shipped_at IS NULL AND attempts > 0)::int AS failing,
           COALESCE(EXTRACT(EPOCH FROM (now() - MIN(created_at) FILTER (WHERE shipped_at IS NULL)))::int, 0) AS oldest_age_s
      FROM billing_settlement_outbox
  `) as Promise<Array<{ pending: number; failing: number; oldest_age_s: number }>>;

  if (!GLOBAL_DB_IS_SEPARATE) {
    const [o] = await outboxQ;
    return { ...base, outboxPending: o?.pending ?? 0, outboxFailing: o?.failing ?? 0, outboxOldestPendingAgeS: o?.oldest_age_s ?? 0 };
  }

  // Subscriber side: the apply position; publisher side: the head. Both in flight at once.
  const subQ = db.execute(sql`
    SELECT pid IS NOT NULL AS worker_up,
           latest_end_lsn::text AS applied_lsn,
           COALESCE(EXTRACT(EPOCH FROM (now() - latest_end_time))::int, -1) AS heard_age_s
      FROM pg_stat_subscription
     WHERE relid IS NULL
     ORDER BY heard_age_s DESC
     LIMIT 1
  `) as Promise<Array<{ worker_up: boolean; applied_lsn: string | null; heard_age_s: number }>>;
  // /metrics must answer even while the home region is unreachable — a scrape
  // that hangs is how a monitoring system goes blind exactly when it matters.
  // The breaker usually refuses this instantly; the cap covers the first call
  // after a link dies, before it has tripped.
  const withCap = <T>(p: Promise<T>, ms: number, fallback: T): Promise<T> =>
    new Promise<T>((resolve) => {
      const t = setTimeout(() => resolve(fallback), ms);
      (t as any).unref?.();
      p.then((v) => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(fallback); });
    });
  const headQ = withCap(
    dbGlobal.execute(sql`SELECT pg_current_wal_lsn()::text AS head`) as Promise<Array<{ head: string }>>,
    2_000,
    [] as Array<{ head: string }>,
  );
  const [o, a, subs, heads] = await Promise.all([outboxQ, auditQ, subQ, headQ]);
  const out = {
    ...base,
    outboxPending: o[0]?.pending ?? 0, outboxFailing: o[0]?.failing ?? 0, outboxOldestPendingAgeS: o[0]?.oldest_age_s ?? 0,
    auditPending: a[0]?.pending ?? 0, auditOldestPendingAgeS: a[0]?.oldest_age_s ?? 0, auditMaxAttempts: a[0]?.max_attempts ?? 0,
  };
  const s = subs[0];
  if (!s) return { ...out, replicationLagBytes: -1, replicationHeardAgeS: -1, replicationWorkerUp: 0 };
  out.replicationWorkerUp = s.worker_up ? 1 : 0;
  out.replicationHeardAgeS = s.heard_age_s;
  const head = heads[0]?.head;
  if (head && s.applied_lsn) {
    const [d] = await db.execute(sql`SELECT pg_wal_lsn_diff(${head}::pg_lsn, ${s.applied_lsn}::pg_lsn)::bigint AS lag`) as Array<{ lag: number | string }>;
    out.replicationLagBytes = Math.max(0, Number(d?.lag ?? -1));
  } else {
    out.replicationLagBytes = -1;
  }
  return out;
}

/** Prometheus lines for /metrics. Never throws: a failed read reports -1 rather than taking the whole scrape down. */
export async function regionHealthLines(): Promise<string[]> {
  let h: RegionHealth;
  try {
    h = await regionHealth();
  } catch (e) {
    console.warn(`[region-health] read failed: ${(e as Error).message}`);
    h = {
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
      `# HELP platinum_global_db_circuit_open 1 = calls to the global database are being refused immediately (it is unreachable).`,
      `# TYPE platinum_global_db_circuit_open gauge`,
      `platinum_global_db_circuit_open ${h.globalCircuitOpen ?? 0}`,
      `# HELP platinum_global_db_circuit_refused_total Calls refused by the breaker since this process started.`,
      `# TYPE platinum_global_db_circuit_refused_total counter`,
      `platinum_global_db_circuit_refused_total ${h.globalCircuitShortCircuited ?? 0}`,
    );
    lines.push(
      `# HELP platinum_global_replication_lag_bytes WAL bytes the replicated global copy trails the publisher (pg_wal_lsn_diff). -1 = no subscription visible on this database.`,
      `# TYPE platinum_global_replication_lag_bytes gauge`,
      `platinum_global_replication_lag_bytes ${h.replicationLagBytes ?? -1}`,
      `# HELP platinum_global_replication_heard_age_s Seconds since the subscription last heard from the publisher (keepalives included). -1 = no subscription visible.`,
      `# TYPE platinum_global_replication_heard_age_s gauge`,
      `platinum_global_replication_heard_age_s ${h.replicationHeardAgeS ?? -1}`,
      `# HELP platinum_global_replication_worker_up 1 = the subscription's apply worker is running; 0 = subscription stalled or missing.`,
      `# TYPE platinum_global_replication_worker_up gauge`,
      `platinum_global_replication_worker_up ${h.replicationWorkerUp ?? 0}`,
    );
  }
  return lines;
}
