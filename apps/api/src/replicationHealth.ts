// A worker PID or a fresh keepalive does not prove logical replication progress.
// Match the regional pt_global subscription to its publisher slot and measure
// the consumer-confirmed flush position. pg_replication_origin_status would also
// prove replay, but its underlying function is denied to our managed app role.
import { sql, type SQL } from 'drizzle-orm';

export type ReplicationHealth = {
  replicationLagBytes: number;
  replicationHeardAgeS: number;
  replicationWorkerUp: number;
  replicationSubscriptionCount: number;
  replicationPositionKnown: number;
  replicationSlotActive: number;
  replicationProgressAgeS: number;
  replicationHealthy: number;
  replicationApplyErrorsTotal: number | null;
  replicationSyncErrorsTotal: number | null;
  replicationTablesNotReady: number;
};

export const unknownReplicationHealth = (): ReplicationHealth => ({
  replicationLagBytes: -1, replicationHeardAgeS: -1, replicationWorkerUp: 0,
  replicationSubscriptionCount: -1, replicationPositionKnown: 0,
  replicationSlotActive: 0, replicationProgressAgeS: -1, replicationHealthy: 0,
  replicationApplyErrorsTotal: null, replicationSyncErrorsTotal: null,
  replicationTablesNotReady: -1,
});

type Read = (query: SQL) => PromiseLike<unknown>;
type Subscription = {
  subid: number; slot_name: string | null; enabled: boolean; worker_up: boolean;
  received_lsn: string | null; reported_lsn: string | null; heard_age_s: number;
  apply_errors: string | number | null; sync_errors: string | number | null;
  stats_reset: string | null; tables_not_ready: number;
};
type Slot = { slot_name: string; active: boolean; confirmed_lsn: string | null; lag_bytes: string | number | null };

const subscriberQuery = sql`
  SELECT s.oid AS subid, s.subslotname AS slot_name, s.subenabled AS enabled,
         COALESCE(w.pid IS NOT NULL, false) AS worker_up,
         w.received_lsn::text AS received_lsn, w.latest_end_lsn::text AS reported_lsn,
         COALESCE(EXTRACT(EPOCH FROM (now() - w.latest_end_time))::int, -1) AS heard_age_s,
         e.apply_error_count AS apply_errors, e.sync_error_count AS sync_errors,
         e.stats_reset::text AS stats_reset,
         (SELECT count(*)::int FROM pg_subscription_rel r
           WHERE r.srsubid=s.oid AND r.srsubstate <> 'r') AS tables_not_ready
    FROM pg_subscription s
    LEFT JOIN pg_stat_subscription w ON w.subid=s.oid AND w.relid IS NULL AND w.leader_pid IS NULL
    LEFT JOIN pg_stat_subscription_stats e ON e.subid=s.oid
   WHERE s.subdbid=(SELECT oid FROM pg_database WHERE datname=current_database())
     AND 'pt_global'=ANY(s.subpublications)`;

const publisherQuery = sql`
  SELECT slot_name, active, confirmed_flush_lsn::text AS confirmed_lsn,
         pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn)::bigint AS lag_bytes
    FROM pg_replication_slots
   WHERE database=current_database() AND slot_type='logical' AND plugin='pgoutput'`;

/** Timeout also handles a lazy Drizzle query: Promise.resolve starts it. */
async function capped<T>(read: () => PromiseLike<unknown>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(read) as Promise<T>,
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); }),
    ]);
  } catch { return null; }
  finally { clearTimeout(timer); }
}

function count(value: number | string | null): number | null {
  if (value === null) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

// One collector per CP: coalesce concurrent scrapes, keep a short cache, and
// remember when a confirmed position last changed. Never cache healthy through
// a failed refresh. The age is observational (starts at process/slot discovery),
// not a claim about the age of the last globally published transaction.
export function createReplicationHealthReader(deps: {
  regional: Read; global: Read; now?: () => number; timeoutMs?: number; cacheMs?: number;
}) {
  const now = deps.now ?? (() => performance.now());
  const timeoutMs = deps.timeoutMs ?? 2_000, cacheMs = deps.cacheMs ?? 5_000;
  let previous: { key: string; lsn: string; behind: boolean; advancedAt: number; apply: number | null; sync: number | null; reset: string | null } | undefined;
  let cached: { at: number; value: ReplicationHealth } | undefined;
  let inFlight: Promise<ReplicationHealth> | undefined;

  async function sample(): Promise<ReplicationHealth> {
    const [subs, slots] = await Promise.all([
      capped<Subscription[]>(() => deps.regional(subscriberQuery), timeoutMs),
      capped<Slot[]>(() => deps.global(publisherQuery), timeoutMs),
    ]);
    const out = unknownReplicationHealth();
    out.replicationSubscriptionCount = subs?.length ?? -1;
    // The regional contract has exactly one pt_global subscriber. Do not pick a
    // healthy arbitrary row if a second/ambiguous subscription appears.
    if (!subs || subs.length !== 1) { previous = undefined; return out; }
    const s = subs[0];
    out.replicationWorkerUp = s.worker_up ? 1 : 0;
    out.replicationHeardAgeS = s.heard_age_s;
    out.replicationApplyErrorsTotal = count(s.apply_errors);
    out.replicationSyncErrorsTotal = count(s.sync_errors);
    out.replicationTablesNotReady = s.tables_not_ready;
    const slot = slots?.find((p) => p.slot_name === s.slot_name);
    out.replicationSlotActive = slot?.active ? 1 : 0;
    // A missing result/position remains UNKNOWN, never Math.max(0, -1).
    const lag = slot?.lag_bytes == null ? null : Number(slot.lag_bytes);
    if (!slot?.confirmed_lsn || lag === null || !Number.isSafeInteger(lag)) return out;
    out.replicationLagBytes = Math.max(0, lag);
    out.replicationPositionKnown = s.received_lsn && s.reported_lsn ? 1 : 0;

    const at = now(), key = `${s.subid}:${s.slot_name}`;
    const same = previous?.key === key;
    const newErrors = same && previous!.reset === s.stats_reset && (
      (out.replicationApplyErrorsTotal !== null && previous!.apply !== null && out.replicationApplyErrorsTotal > previous!.apply) ||
      (out.replicationSyncErrorsTotal !== null && previous!.sync !== null && out.replicationSyncErrorsTotal > previous!.sync)
    );
    // An idle caught-up publisher is healthy even if no WAL position changes.
    const advancedAt = same && previous!.lsn === slot.confirmed_lsn && previous!.behind && out.replicationLagBytes > 0
      ? previous!.advancedAt : at;
    previous = { key, lsn: slot.confirmed_lsn, behind: out.replicationLagBytes > 0, advancedAt,
      apply: out.replicationApplyErrorsTotal, sync: out.replicationSyncErrorsTotal, reset: s.stats_reset };
    out.replicationProgressAgeS = Math.max(0, Math.floor((at - advancedAt) / 1000));
    out.replicationHealthy = Number(s.enabled && !!s.worker_up && !!slot.active && !!out.replicationPositionKnown &&
      s.heard_age_s >= 0 && s.heard_age_s < 60 && out.replicationProgressAgeS < 60 &&
      s.tables_not_ready === 0 && out.replicationApplyErrorsTotal !== null && out.replicationSyncErrorsTotal !== null && !newErrors);
    return out;
  }

  return function read(): Promise<ReplicationHealth> {
    if (inFlight) return inFlight;
    if (cached && now() - cached.at < cacheMs) return Promise.resolve(cached.value);
    inFlight = sample().then((value) => { cached = { at: now(), value }; return value; })
      .finally(() => { inFlight = undefined; });
    return inFlight;
  };
}

export function replicationHealthLines(h: ReplicationHealth): string[] {
  const gauges: Array<[string, number, string]> = [
    ['lag_bytes', h.replicationLagBytes, 'Publisher WAL bytes beyond the matched logical slot confirmed flush position; -1 = unknown.'],
    ['heard_age_s', h.replicationHeardAgeS, 'Seconds since subscriber keepalive; -1 = unknown. Keepalives do not prove apply progress.'],
    ['worker_up', h.replicationWorkerUp, '1 = apply worker PID present. This alone does not prove progress.'],
    ['subscription_count', h.replicationSubscriptionCount, 'Matching pt_global subscriptions in this database; expected 1, -1 = read failed.'],
    ['position_known', h.replicationPositionKnown, '1 = subscriber transport positions and matched publisher confirmed flush position are known.'],
    ['slot_active', h.replicationSlotActive, '1 = the matched publisher logical slot is active.'],
    ['progress_age_s', h.replicationProgressAgeS, 'Seconds observed without confirmed flush advancement while behind; 0 when caught up, -1 unknown. Resets on CP restart or subscription replacement.'],
    ['healthy', h.replicationHealthy, '1 = known active replication, ready tables, no new errors, and no stale keepalive or observed progress stall of 60s. 0 includes unknown.'],
    ['tables_not_ready', h.replicationTablesNotReady, 'Subscription relations not yet ready; -1 = unknown.'],
  ];
  const lines = gauges.flatMap(([name, value, help]) => [
    `# HELP platinum_global_replication_${name} ${help}`,
    `# TYPE platinum_global_replication_${name} gauge`,
    `platinum_global_replication_${name} ${value}`,
  ]);
  for (const [name, value] of [['apply', h.replicationApplyErrorsTotal], ['sync', h.replicationSyncErrorsTotal]] as const) {
    // Unknown counters are absent, not a fake zero/reset (healthy=0 covers it).
    if (value === null) continue;
    lines.push(`# HELP platinum_global_replication_${name}_errors_total PostgreSQL cumulative ${name} errors; may reset with subscription statistics.`,
      `# TYPE platinum_global_replication_${name}_errors_total counter`,
      `platinum_global_replication_${name}_errors_total ${value}`);
  }
  return lines;
}
