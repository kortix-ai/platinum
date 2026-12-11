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
//   publisher  (PT_DATABASE_URL_GLOBAL):  that subscription's slot exists and has a consumer,
//              and, while it is behind, its confirmed_flush_lsn moves.
// The last rule catches an apply worker that crashes on every start with the
// slot intact: the slot's `active` flips on and off with each restart, but the
// confirmed position never advances.
//
// Down for REPLICATION_DOWN_WARN_MS (3 min: the second bad tick at the earliest)
// warns; REPLICATION_DOWN_CRIT_MS (9 min) pages. The state is time-based, so any
// number of control planes in a region can run this without shortening the
// windows. It lives in region_state ('alert.replication_down'). Each outage is a
// new episode with a higher alert count, so a second outage pages again even if
// the first was announced minutes ago. Never throws.
//
// The home region and single-region lanes (no PT_DATABASE_URL_GLOBAL, or the
// same URL as DATABASE_URL) have no subscriber, so nothing is checked there.
import postgres from 'postgres';

type Severity = 'critical' | 'warning';
export interface ReplicationAlert { key: string; severity: Severity; message: string; count: number }

export interface SubscriptionRow { name: string; enabled: boolean; slot: string | null }
export interface SlotRow { slot_name: string; active: boolean; confirmed_lsn?: string | null; lag_bytes?: string | number | null }

/** What one region remembers between ticks. Times are epoch ms. */
export interface ReplicationState {
  /** First tick that saw a hard failure (no slot, no consumer, ...) in the current run of them. */
  downSince: number | null;
  /** The slot's confirmed_flush_lsn last seen, and the first tick that saw it. */
  lsn: string | null;
  lsnSince: number | null;
  /** Outages announced so far; the alert's count, so a new outage is "worse" than the last one. */
  episode: number;
  /** Whether the current outage has reached the warning window. */
  alerting: boolean;
}

export const REPLICATION_DOWN_WARN_MS = 3 * 60_000;
export const REPLICATION_DOWN_CRIT_MS = 9 * 60_000;
export const REPLICATION_STATE_KEY = 'alert.replication_down';
export const emptyReplicationState = (): ReplicationState =>
  ({ downSince: null, lsn: null, lsnSince: null, episode: 0, alerting: false });

/** Pure. A hard reason replication into this region is down, or null.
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

function lagBytes(slot: SlotRow | undefined): number | null {
  if (slot?.lag_bytes == null) return null;
  const n = Number(slot.lag_bytes);
  return Number.isFinite(n) ? n : null;
}

/** Pure. One tick: the next state, and the alert (if any). subs null = skip the tick. */
export function replicationTick(prev: ReplicationState, subs: SubscriptionRow[] | null, slots: SlotRow[] | null, nowMs: number):
  { state: ReplicationState; alerts: ReplicationAlert[]; reason: string | null; downForMs: number } {
  if (subs === null) return { state: prev, alerts: [], reason: null, downForMs: 0 };
  const state: ReplicationState = { ...prev };
  const hard = replicationDownReason(subs, slots);
  state.downSince = hard ? (prev.downSince ?? nowMs) : null;

  // Progress: the slot's confirmed position while WAL waits past it. The
  // baseline restarts whenever the position moves or the slot is caught up, and
  // survives ticks where the slot is momentarily inactive (a restarting worker)
  // or unreadable, so a flapping apply loop cannot reset it.
  const slot = subs.length === 1 && slots ? slots.find((p) => p.slot_name === subs[0].slot) : undefined;
  const lsn = slot?.confirmed_lsn ?? null;
  const lag = lagBytes(slot);
  const behind = lsn !== null && lag !== null && lag > 0;
  if (lsn !== null && (lsn !== prev.lsn || !behind || prev.lsnSince === null)) { state.lsn = lsn; state.lsnSince = nowMs; }
  const stuckForMs = behind ? nowMs - state.lsnSince! : 0;
  const hardForMs = hard ? nowMs - state.downSince! : 0;

  let reason: string | null = null, downForMs = 0;
  if (hard && hardForMs >= stuckForMs) { reason = hard; downForMs = hardForMs; }
  else if (stuckForMs > 0) {
    reason = `slot ${slot!.slot_name} has confirmed no progress for ${Math.round(stuckForMs / 60_000)} min while ${lag} bytes `
      + 'of WAL wait behind it: its apply worker is failing on every start, or one very large transaction is still applying';
    downForMs = stuckForMs;
  }

  if (downForMs < REPLICATION_DOWN_WARN_MS) {
    if (!reason) state.alerting = false;
    return { state, alerts: [], reason, downForMs };
  }
  if (!prev.alerting) { state.episode = prev.episode + 1; state.alerting = true; }
  const severity: Severity = downForMs >= REPLICATION_DOWN_CRIT_MS ? 'critical' : 'warning';
  const min = Math.round(downForMs / 60_000);
  return { state, reason, downForMs, alerts: [{
    key: 'global_replication_down', severity, count: state.episode,
    message: `global-table replication into this region has been down for ${min} min: ${reason}. `
      + 'New API keys, token revocations, org suspensions and templates stop reaching this region. '
      + 'Here: SELECT s.subname, s.subenabled, s.subslotname, w.pid, w.received_lsn FROM pg_subscription s '
      + 'LEFT JOIN pg_stat_subscription w ON w.subid = s.oid. On the home database: SELECT slot_name, active, confirmed_flush_lsn '
      + 'FROM pg_replication_slots. A recreated slot streams only new changes: copy the gap too '
      + '(docs/multi-region-db.md, "Replication is down").',
  }] };
}

export const subscriberQuery = (sql: postgres.Sql) => sql<SubscriptionRow[]>`
  SELECT subname AS name, subenabled AS enabled, subslotname AS slot
    FROM pg_subscription
   WHERE subdbid = (SELECT oid FROM pg_database WHERE datname = current_database())
     AND 'pt_global' = ANY(subpublications)`;

export const publisherQuery = (sql: postgres.Sql) => sql<SlotRow[]>`
  SELECT slot_name, active, confirmed_flush_lsn::text AS confirmed_lsn,
         pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn)::bigint AS lag_bytes
    FROM pg_replication_slots
   WHERE slot_type = 'logical' AND database = current_database()`;

async function within<T>(p: () => Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([Promise.resolve().then(p), new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); })]);
  } catch { return null; }
  finally { clearTimeout(timer); }
}

/** null = the read failed: the caller skips the tick rather than overwrite the
 *  real state (its episode count and down-since) with an empty one. */
export async function loadReplicationState(sql: postgres.Sql): Promise<ReplicationState | null> {
  try {
    const [row] = await sql<{ value: Partial<ReplicationState> }[]>`SELECT value FROM region_state WHERE key = ${REPLICATION_STATE_KEY}`;
    return { ...emptyReplicationState(), ...(row?.value ?? {}) };
  } catch (e) {
    console.error('[alert-cron] replication state read failed:', (e as Error)?.message ?? e);
    return null;
  }
}

export async function saveReplicationState(sql: postgres.Sql, state: ReplicationState): Promise<void> {
  try {
    await sql`INSERT INTO region_state (key, value, updated_by)
      VALUES (${REPLICATION_STATE_KEY}, ${sql.json(state as any)}, 'alert-cron')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = 'alert-cron'`;
  } catch (e) {
    console.error('[alert-cron] replication state write failed:', (e as Error)?.message ?? e);
  }
}

export interface ReplicationCheckDeps {
  /** The home database's URL; defaults to PT_DATABASE_URL_GLOBAL. */
  globalUrl?: string;
  /** This region's database URL; defaults to DATABASE_URL. */
  ownUrl?: string;
  /** Opens the home database client (tests); defaults to a 1-connection postgres(). */
  openGlobal?: (url: string) => postgres.Sql;
  /** Reads this region's pt_global subscriptions (tests); defaults to subscriberQuery. */
  readSubscriptions?: (sql: postgres.Sql) => Promise<SubscriptionRow[]>;
  now?: () => number;
  timeoutMs?: number;
}

/** One tick: read both ends, advance the state, return the alert (if any). Never throws. */
export async function globalReplicationCheck(sql: postgres.Sql, deps: ReplicationCheckDeps = {}): Promise<ReplicationAlert[]> {
  const globalUrl = (deps.globalUrl ?? process.env.PT_DATABASE_URL_GLOBAL ?? '').trim();
  const ownUrl = (deps.ownUrl ?? process.env.DATABASE_URL ?? '').trim();
  if (!globalUrl || globalUrl === ownUrl) return [];
  const timeoutMs = deps.timeoutMs ?? 5_000;
  let g: postgres.Sql | null = null;
  try {
    const subs = await within(() => (deps.readSubscriptions ?? subscriberQuery)(sql), timeoutMs);
    if (subs === null) return [];
    let slots: SlotRow[] | null = null;
    try {
      g = (deps.openGlobal ?? ((u) => postgres(u, { max: 1, prepare: false, connect_timeout: 5, idle_timeout: 2,
        connection: { application_name: 'platinum-alert-cron-global' } as any })))(globalUrl);
      const gg = g;
      slots = await within(() => publisherQuery(gg), timeoutMs);
    } catch { slots = null; }
    const prev = await loadReplicationState(sql);
    if (prev === null) return [];
    const t = replicationTick(prev, [...subs], slots ? [...slots] : null, (deps.now ?? Date.now)());
    await saveReplicationState(sql, t.state);
    if (t.reason) console.log(`[alert-cron] global replication down for ${Math.round(t.downForMs / 1000)} s: ${t.reason}`);
    return t.alerts;
  } catch (e) {
    console.error('[alert-cron] global replication check failed:', (e as Error)?.message ?? e);
    return [];
  } finally {
    if (g) await g.end({ timeout: 2 }).catch(() => {});
  }
}
