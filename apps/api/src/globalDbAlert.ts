// The global database as THIS node's control plane sees it, and the outboxes that
// carry this region's money and audit rows to it, for alert-cron
// (scripts/alert-cron.ts).
//
// Prod us-east 2026-12-29 21:12:49-23:58:39: one control-plane process refused
// every global-database call for 2 h 46 min (its breaker stuck half-open, #5590)
// while the database answered the region's other processes. Nothing paged:
//   - platinum_global_db_circuit_open lives on /metrics, which nothing scrapes;
//   - the status page probes the region's own database, never the global one;
//   - the settlement outbox it could not ship grew to ~1,650 rows, the oldest
//     3.2 h old, and no check reads that table's age.
// A paying customer's template builds answered 503 for 74 minutes before a
// person restarted the process.
//
// So every alert-cron tick on a regional node:
//   1. asks the control plane on this node (GET /health, global_db) whether its
//      breaker is open, and for how long. Open for GLOBAL_DB_OPEN_ALERT_S or more
//      pages, and says which of two things it is, from a fresh connection this
//      cron opens to the global database itself: the home region unreachable
//      from here (an outage), or reachable while the process refuses it (a
//      wedged process: restart it);
//   2. reads the settlement and audit outboxes' oldest pending row. Healthy,
//      settlement rows ship in seconds (us-east 2026-12-28 18Z-2026-12-29 20Z:
//      per-hour max 6-79 s, p99 at most 64 s); audit rows every 2 s.
//
// Never throws: a check that cannot run says nothing (the cron's own
// db_unreachable covers this region's database; a control plane that does not
// answer /health is the status page's).
import type postgres from 'postgres';

type Severity = 'critical' | 'warning';
export interface GlobalDbAlert { key: string; severity: Severity; message: string; count: number }

/** /health's global_db (health.ts, db/global.ts globalDbHealth). */
export type GlobalDbHealthBody =
  | { separate: false }
  | { separate: true; circuit: 'closed' | 'open'; open_s: number };

/** Breaker open this long, with no call answered, pages. */
export const GLOBAL_DB_OPEN_ALERT_S = 120;
/** The oldest unshipped settlement row: warn, then page. */
export const SETTLEMENT_WARN_S = 10 * 60;
export const SETTLEMENT_CRIT_S = 30 * 60;
/** The oldest audit_outbox row (shipped rows are deleted): warn, then page. */
export const AUDIT_WARN_S = 10 * 60;
export const AUDIT_CRIT_S = 60 * 60;
/** billingSettlementShip.ts QUARANTINE_AFTER: a row past it is retried every 6 h. */
export const SETTLEMENT_QUARANTINE_ATTEMPTS = 10;

export interface FreshProbe { ok: boolean; ms: number; error?: string }

export function globalDbAlerts(h: GlobalDbHealthBody | null, probe: FreshProbe | null, host: string): GlobalDbAlert[] {
  if (!h || !h.separate || h.circuit !== 'open' || !(h.open_s >= GLOBAL_DB_OPEN_ALERT_S)) return [];
  const mins = Math.floor(h.open_s / 60);
  const why = probe === null
    ? 'this cron could not check the global database itself'
    : probe.ok
      ? `a fresh connection from this node answered in ${probe.ms} ms, so the database is reachable and THIS PROCESS is refusing it: restart the control plane on ${host} (the CP Restart workflow)`
      : `a fresh connection from this node failed too (${(probe.error ?? 'no answer').slice(0, 120)}): the home region's database is unreachable from here`;
  return [{
    // Per node: each node's alert-cron reports its own control plane, and the region's
    // re-notify state is shared (as cp_root_disk:<host>).
    key: `global_db_unreachable:${host}`, severity: 'critical', count: 1,
    message: `the control plane on ${host} has refused every global-database call for ${mins}+ min (circuit open): `
      + `template writes, API-key and credential writes, and billing and audit shipping fail meanwhile; ${why}`,
  }];
}

export interface OutboxState {
  /** Unshipped settlement rows still retried on their backoff (attempts below quarantine), and the oldest's age. */
  settlementPending: number; settlementOldestS: number;
  /** Rows past SETTLEMENT_QUARANTINE_ATTEMPTS: kept and retried every 6 h. */
  settlementQuarantined: number;
  /** Audit rows not yet refused by the global side (no error, or the link's), and the oldest's age. */
  auditPending: number; auditOldestS: number;
  /** Audit rows the global side answered with a refusal: they stay until someone looks. */
  auditRefused: number;
}

/** 1 below `step`, then one more per `step` of age: the re-notify gate pages again as a backlog keeps aging. */
const ageCount = (s: number, step: number) => Math.floor(s / step) + 1;
/** 1 for one row, then one more each time the number of rows doubles: pages again as it grows, not every tick. */
const doubling = (n: number) => Math.floor(Math.log2(Math.max(1, n))) + 1;

export function outboxAlerts(o: OutboxState): GlobalDbAlert[] {
  const out: GlobalDbAlert[] = [];
  const age = (s: number) => (s >= 3600 ? `${(s / 3600).toFixed(1)} h` : `${Math.floor(s / 60)} min`);
  if (o.settlementPending > 0 && o.settlementOldestS >= SETTLEMENT_WARN_S) {
    out.push({
      key: 'settlement_outbox_stuck', severity: o.settlementOldestS >= SETTLEMENT_CRIT_S ? 'critical' : 'warning',
      count: ageCount(o.settlementOldestS, SETTLEMENT_CRIT_S),
      message: `${o.settlementPending} billing settlement row(s) have not reached the global database, the oldest for ${age(o.settlementOldestS)} `
        + `(healthy: seconds): usage is not billed and spend limits read stale until they ship. Check the global database breaker `
        + `(/health global_db) and the region leader's "[billing] settlement shipper" lines`,
    });
  }
  if (o.settlementQuarantined > 0) {
    out.push({
      key: 'settlement_outbox_quarantined', severity: 'critical', count: doubling(o.settlementQuarantined),
      message: `${o.settlementQuarantined} billing settlement row(s) failed ${SETTLEMENT_QUARANTINE_ATTEMPTS}+ times and are retried only every 6 h: `
        + `read their last_error; once the cause is fixed, make them due now (next_attempt_at = now())`,
    });
  }
  if (o.auditPending > 0 && o.auditOldestS >= AUDIT_WARN_S) {
    out.push({
      key: 'audit_outbox_stuck', severity: o.auditOldestS >= AUDIT_CRIT_S ? 'critical' : 'warning',
      count: ageCount(o.auditOldestS, AUDIT_CRIT_S),
      message: `${o.auditPending} audit row(s) have not reached the global audit log, the oldest for ${age(o.auditOldestS)} (healthy: 2 s)`,
    });
  }
  if (o.auditRefused > 0) {
    out.push({
      key: 'audit_outbox_refused', severity: 'warning', count: doubling(o.auditRefused),
      message: `${o.auditRefused} audit row(s) were refused by the global audit log and stay in audit_outbox: read their last_error`,
    });
  }
  return out;
}

/** billingSettlementShip.ts: a debit whose accrual has not shipped yet. */
const WAITING_FOR_ACCRUAL = 'waiting for its accrual to ship';

/** last_error of a failure that was the link to the home region (billingSettlementShip.ts LINK_FAILURE; a test keeps them equal). */
export const LINK = 'unreachable|circuit (open|half-open)|did not answer within|CONNECT_TIMEOUT|CONNECTION_(CLOSED|ENDED|DESTROYED)|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH';

/** The outboxes' state, on this region's database. WHERE shipped_at IS NULL matches billing_settlement_outbox_pending_idx. */
export async function readOutboxes(sql: postgres.Sql): Promise<OutboxState> {
  // A debit waiting for its accrual is left out: its attempts never grow, and its accrual
  // already stands for it (pending, or quarantined).
  const [s] = await sql`
    SELECT count(*) FILTER (WHERE attempts < ${SETTLEMENT_QUARANTINE_ATTEMPTS} AND last_error IS DISTINCT FROM ${WAITING_FOR_ACCRUAL})::int AS pending,
           COALESCE(EXTRACT(EPOCH FROM (now() - MIN(created_at) FILTER (WHERE attempts < ${SETTLEMENT_QUARANTINE_ATTEMPTS}
                                                                           AND last_error IS DISTINCT FROM ${WAITING_FOR_ACCRUAL})))::int, 0) AS oldest_s,
           count(*) FILTER (WHERE attempts >= ${SETTLEMENT_QUARANTINE_ATTEMPTS})::int AS quarantined
      FROM billing_settlement_outbox
     WHERE shipped_at IS NULL` as any[];
  // audit_outbox holds only unshipped rows (a shipped one is deleted).
  const [a] = await sql`
    SELECT count(*) FILTER (WHERE last_error IS NULL OR last_error ~* ${LINK})::int AS pending,
           COALESCE(EXTRACT(EPOCH FROM (now() - MIN(created_at) FILTER (WHERE last_error IS NULL OR last_error ~* ${LINK})))::int, 0) AS oldest_s,
           count(*) FILTER (WHERE last_error IS NOT NULL AND last_error !~* ${LINK})::int AS refused
      FROM audit_outbox` as any[];
  return {
    settlementPending: Number(s?.pending ?? 0), settlementOldestS: Number(s?.oldest_s ?? 0), settlementQuarantined: Number(s?.quarantined ?? 0),
    auditPending: Number(a?.pending ?? 0), auditOldestS: Number(a?.oldest_s ?? 0), auditRefused: Number(a?.refused ?? 0),
  };
}

export interface GlobalDbCheckDeps {
  globalUrl?: string;
  ownUrl?: string;
  host?: string;
  readHealth?: () => Promise<GlobalDbHealthBody | null>;
  probeGlobal?: (url: string) => Promise<FreshProbe>;
  readOutboxes?: (sql: postgres.Sql) => Promise<OutboxState>;
}

/** GET /health on this node's control plane (PT_CP_LOCAL_URL, default :3000): its global_db, or null. */
async function readLocalHealth(): Promise<GlobalDbHealthBody | null> {
  try {
    const base = (process.env.PT_CP_LOCAL_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(5_000) });
    const b = await r.json() as { global_db?: unknown };
    const g = b?.global_db as GlobalDbHealthBody | undefined;
    return g && typeof g === 'object' && typeof (g as { separate?: unknown }).separate === 'boolean' ? g : null;
  } catch { return null; }
}

/** One fresh connection from this cron to the global database: does it answer? */
async function probeGlobalDb(url: string): Promise<FreshProbe> {
  const { default: postgres } = await import('postgres');
  const g = postgres(url, { max: 1, prepare: false, connect_timeout: 5, idle_timeout: 2,
    connection: { application_name: 'platinum-alert-cron-global' } as any });
  const t0 = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Bounded as a whole: connect_timeout stops counting once the connection is up, and a
    // pooler that accepts while its Postgres restarts would hold the query past the cron's
    // own deadline, losing every alert of the tick.
    await Promise.race([
      g`select 1`,
      new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('no answer within 5000 ms'), { code: 'PROBE_TIMEOUT' })), 5_000); }),
    ]);
    return { ok: true, ms: Math.round(performance.now() - t0) };
  } catch (e) {
    return { ok: false, ms: Math.round(performance.now() - t0), error: String((e as { code?: string; message?: string })?.code ?? (e as Error)?.message ?? e) };
  } finally {
    clearTimeout(timer);
    await g.end({ timeout: 0 }).catch(() => {});
  }
}

/** alert-cron's tick: nothing where this region's database is the global one. Never throws. */
export async function globalDbCheck(sql: postgres.Sql, deps: GlobalDbCheckDeps = {}): Promise<GlobalDbAlert[]> {
  const globalUrl = (deps.globalUrl ?? process.env.PT_DATABASE_URL_GLOBAL ?? '').trim();
  const ownUrl = (deps.ownUrl ?? process.env.DATABASE_URL ?? '').trim();
  if (!globalUrl || globalUrl === ownUrl) return [];
  const out: GlobalDbAlert[] = [];
  try {
    const read = (deps.readOutboxes ?? readOutboxes)(sql);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const state = await Promise.race([read, new Promise<null>((r) => { timer = setTimeout(() => r(null), 10_000); })]).finally(() => clearTimeout(timer));
    if (state) out.push(...outboxAlerts(state));
    else console.error('[alert-cron] outbox check: no answer within 10 s');
  } catch (e) {
    console.error('[alert-cron] outbox check failed:', (e as Error)?.message ?? e);
  }
  try {
    const h = await (deps.readHealth ?? readLocalHealth)();
    const open = !!h && h.separate && h.circuit === 'open' && h.open_s >= GLOBAL_DB_OPEN_ALERT_S;
    const probe = open ? await (deps.probeGlobal ?? probeGlobalDb)(globalUrl).catch(() => null) : null;
    out.push(...globalDbAlerts(h, probe, deps.host ?? (await import('node:os')).hostname()));
  } catch (e) {
    console.error('[alert-cron] global database breaker check failed:', (e as Error)?.message ?? e);
  }
  return out;
}
