// Global-table replication, for alert-cron (scripts/alert-cron.ts).
//
// 2026-12-10: the home database's primary restarted at 15:05:55 (a resize) and
// came back without the logical slot pt_us_east. From then on us-east's apply
// worker started every few seconds and failed on the missing slot. API keys,
// token revocations, org suspensions and browser templates stopped reaching
// the region, and nothing paged for twelve hours. The /metrics gauge
// platinum_global_replication_healthy (replicationHealth.ts) read 0 the whole
// time, but nothing scrapes it. The subscriber's own clock looked fine: each
// restart stamps last_msg_receipt_time and latest_end_time, so a "last heard"
// age would have said healthy too.
//
// So every regional alert-cron tick asks both ends:
//   subscriber (this region's database): exactly one pt_global subscription, enabled;
//   publisher  (PT_DATABASE_URL_GLOBAL):  that subscription's slot exists and has a consumer.
// REPLICATION_DOWN_WARN_RUNS consecutive bad ticks (2, about 4 minutes) warn;
// REPLICATION_DOWN_CRIT_RUNS (5, about 10 minutes) page. A worker restart or a
// publisher failover settles inside one tick and never alerts. The streak lives in
// region_state ('alert.replication_down_streak'). Never throws.
//
// The home region and single-region lanes (no PT_DATABASE_URL_GLOBAL, or the
// same URL as DATABASE_URL) have no subscriber, so nothing is checked there.
import postgres from 'postgres';

type Severity = 'critical' | 'warning';
export interface ReplicationAlert { key: string; severity: Severity; message: string; count: number }

export interface SubscriptionRow { name: string; enabled: boolean; slot: string | null }
export interface SlotRow { slot_name: string; active: boolean }

export const REPLICATION_DOWN_WARN_RUNS = 2;
export const REPLICATION_DOWN_CRIT_RUNS = 5;
export const REPLICATION_STREAK_KEY = 'alert.replication_down_streak';

/** Pure. Why replication into this region is down, or null when it is up.
 *  subs null = this region's own read failed (alert-cron's database checks
 *  cover that; the tick does not count). slots null = the home database did not
 *  answer, which counts: a region cut off from it for minutes is not replicating. */
export function replicationDownReason(subs: SubscriptionRow[] | null, slots: SlotRow[] | null): string | null {
  if (subs === null) return null;
  if (subs.length === 0) return 'this region\'s database has no pt_global subscription';
  if (subs.length > 1) return `this region's database has ${subs.length} pt_global subscriptions (${subs.map((s) => s.name).join(', ')}); expected 1`;
  const s = subs[0];
  if (!s.enabled) return `subscription ${s.name} is disabled`;
  if (!s.slot) return `subscription ${s.name} has no slot (slot_name = NONE)`;
  if (slots === null) return 'the home database did not answer the replication-slot read';
  const slot = slots.find((p) => p.slot_name === s.slot);
  if (!slot) return `slot ${s.slot} does not exist on the home database, so ${s.name}'s apply worker fails at every start`;
  if (!slot.active) return `slot ${s.slot} on the home database has no consumer: ${s.name}'s apply worker is not attached`;
  return null;
}

/** Pure. The alert for `streak` consecutive down ticks, or none. */
export function replicationDownAlerts(reason: string | null, streak: number): ReplicationAlert[] {
  if (!reason || streak < REPLICATION_DOWN_WARN_RUNS) return [];
  const severity: Severity = streak >= REPLICATION_DOWN_CRIT_RUNS ? 'critical' : 'warning';
  return [{
    key: 'global_replication_down', severity, count: 1,
    message: `global-table replication into this region is down for ${streak} runs in a row (about ${streak * 2} min): ${reason}. `
      + 'New API keys, token revocations, org suspensions and templates stop reaching this region. '
      + 'Here: SELECT s.subname, s.subenabled, s.subslotname, w.pid, w.received_lsn FROM pg_subscription s '
      + 'LEFT JOIN pg_stat_subscription w ON w.subid = s.oid. On the home database: SELECT slot_name, active FROM pg_replication_slots. '
      + 'A recreated slot streams only new changes: copy the gap too (docs/multi-region-db.md, "Replication is down").',
  }];
}

const subscriberQuery = (sql: postgres.Sql) => sql<SubscriptionRow[]>`
  SELECT subname AS name, subenabled AS enabled, subslotname AS slot
    FROM pg_subscription
   WHERE subdbid = (SELECT oid FROM pg_database WHERE datname = current_database())
     AND 'pt_global' = ANY(subpublications)`;

const publisherQuery = (sql: postgres.Sql) => sql<SlotRow[]>`
  SELECT slot_name, active FROM pg_replication_slots
   WHERE slot_type = 'logical' AND database = current_database()`;

async function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); })]);
  } catch { return null; }
  finally { clearTimeout(timer); }
}

/** Consecutive down ticks, persisted like alert-cron's other streaks. On a state
 *  failure a down tick returns the warning threshold: toward alerting. */
export async function bumpReplicationStreak(sql: postgres.Sql, down: boolean): Promise<number> {
  try {
    const rows = await sql<{ n: number }[]>`
      INSERT INTO region_state (key, value, updated_by)
      VALUES (${REPLICATION_STREAK_KEY}, jsonb_build_object('streak', ${down ? 1 : 0}::int), 'alert-cron')
      ON CONFLICT (key) DO UPDATE
        SET value = jsonb_build_object('streak',
              CASE WHEN ${down} THEN COALESCE((region_state.value->>'streak')::int, 0) + 1 ELSE 0 END),
            updated_at = now(), updated_by = 'alert-cron'
      RETURNING (value->>'streak')::int AS n`;
    return rows[0]?.n ?? (down ? REPLICATION_DOWN_WARN_RUNS : 0);
  } catch (e) {
    console.error('[alert-cron] replication streak state failed:', (e as Error)?.message ?? e);
    return down ? REPLICATION_DOWN_WARN_RUNS : 0;
  }
}

export interface ReplicationCheckDeps {
  /** The home database's URL; defaults to PT_DATABASE_URL_GLOBAL. */
  globalUrl?: string;
  /** This region's database URL; defaults to DATABASE_URL. */
  ownUrl?: string;
  /** Opens the home database client (tests); defaults to a 1-connection postgres(). */
  openGlobal?: (url: string) => postgres.Sql;
  timeoutMs?: number;
}

/** One tick: read both ends, bump the streak, return the alert (if any). Never throws. */
export async function globalReplicationCheck(sql: postgres.Sql, deps: ReplicationCheckDeps = {}): Promise<ReplicationAlert[]> {
  const globalUrl = (deps.globalUrl ?? process.env.PT_DATABASE_URL_GLOBAL ?? '').trim();
  const ownUrl = (deps.ownUrl ?? process.env.DATABASE_URL ?? '').trim();
  if (!globalUrl || globalUrl === ownUrl) return [];
  const timeoutMs = deps.timeoutMs ?? 5_000;
  let g: postgres.Sql | null = null;
  try {
    const subs = await within(subscriberQuery(sql), timeoutMs);
    let slots: SlotRow[] | null = null;
    try {
      g = (deps.openGlobal ?? ((u) => postgres(u, { max: 1, prepare: false, connect_timeout: 5, idle_timeout: 2,
        connection: { application_name: 'platinum-alert-cron-global' } as any })))(globalUrl);
      slots = await within(publisherQuery(g), timeoutMs);
    } catch { slots = null; }
    const reason = replicationDownReason(subs ? [...subs] : null, slots ? [...slots] : null);
    if (subs === null) return [];
    const streak = await bumpReplicationStreak(sql, reason !== null);
    if (reason) console.log(`[alert-cron] global replication down (${streak} run(s)): ${reason}`);
    return replicationDownAlerts(reason, streak);
  } catch (e) {
    console.error('[alert-cron] global replication check failed:', (e as Error)?.message ?? e);
    return [];
  } finally {
    if (g) await g.end({ timeout: 2 }).catch(() => {});
  }
}
