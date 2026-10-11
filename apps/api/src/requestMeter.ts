// Process-memory capture, journaled to Postgres every REQUEST_JOURNAL_MS: a crash
// loses at most the requests served since the last journal write, and another
// control plane settles the rest from the journal. See #933. Postgres
// settlement is atomic and replay-safe.
import { ulid } from 'ulid';
import { sql } from 'drizzle-orm';
import { url } from './db/client';
import { GLOBAL_DB_IS_SEPARATE } from './db/global';
import { RequestSettlementDatabase } from './requestSettlementDb';
import { billingEvents } from './db/schema';
import { billingSinks, cfgNumber, cfgBool, cfgJson, configLoaded, K } from './config';
import { recordSettlementRows, shipPendingWithPrefix, type SettlementRow } from './billingSettlementShip';
import { probeLedgerGuards } from './billingLedgerGuards';
import { captureMessage } from './observability';
import { RequestBuffer, type RequestBatch, type RequestJournalEntry, type RequestReservation } from './requestBuffer';
import { captureMode, recordUsageOutbox } from './openmeter/capture';
export type { RequestBatch, RequestReservation } from './requestBuffer';

export const requestSettlementDb = new RequestSettlementDatabase(url);
// Its own max-one connection: a journal write queued behind a slow settlement
// page would otherwise run out its deadline and take the settlement down with it.
const journalDb = new RequestSettlementDatabase(url);
// And recovery gets its own as well, for the same reason in the other
// direction: a page of dead writers' streams settles one transaction at a time,
// and fresh checkpoints must not queue behind it.
const recoveryDb = new RequestSettlementDatabase(url);
const buffer = new RequestBuffer(settleRequestBucket);
const noop: RequestReservation = { served() {}, release() {} };
export function reserveRequest(sandboxId: string, orgId: string, userId: string | null = null,
  internal = false): RequestReservation {
  // A receipt freezes its price, its sinks and its enforcement scope for good.
  // Capturing against a configuration that has never loaded would freeze the
  // SHIPPED defaults into it — a price the operator never set, in a mode they
  // may have turned off — and a frozen policy is not revisable. Admit nothing
  // until the config has been read once; loadConfig retries every 20s.
  if (!configLoaded()) return noop;
  const sinks = billingSinks();
  if (!sinks.metering) return noop;
  const allowlist = cfgJson<string[]>(K.ENFORCE_ORG_ALLOWLIST);
  const unit = Math.max(0, Math.round(cfgNumber(K.REQUESTS_PRICE)));
  if (!Number.isSafeInteger(unit) || !Number.isSafeInteger(unit * buffer.limits.maxQuantity)) throw new Error('unsafe request price');
  const reservation = buffer.reserve({ sandbox_id: sandboxId, org_id: orgId, user_id: userId,
    ts: new Date().toISOString().slice(0, 13) + ':00:00.000Z', unit,
    rows_enabled: sinks.rows, accumulators: sinks.accumulators,
    enforced: cfgBool(K.BILLING_ENFORCED) && !internal &&
      (!Array.isArray(allowlist) || !allowlist.length || allowlist.includes(orgId)) });
  return { served: () => billingSinks().metering ? reservation.served() : reservation.release(), release: reservation.release };
}
export function bumpRequests(sandboxId: string, orgId: string, userId: string | null = null, internal = false): void {
  reserveRequest(sandboxId, orgId, userId, internal).served();
}
export const pendingRequests = () => buffer.counts();
export const requestMeterDiagnostics = () => buffer.diagnostics();
/** The cap the stream gauge is read against; without it a dashboard cannot tell
 *  a busy buffer from a full one. */
export const requestMeterStreamCapacity = buffer.limits.streams;
// Disabled stops admission; previously captured work settles under its frozen policy.
export const flushRequestUsage = (_now?: Date) => buffer.flush();

// ── Saturation watch ────────────────────────────────────────────────────────
// A full buffer is not a quiet degradation. reserve() throws, and both proxy
// paths turn that into a refusal: sandboxProxy.ts:766 answers 503 and
// sandboxProxy.ts:560 closes the WebSocket with 1013. So a wedged meter bills
// nothing AND serves nothing, and the only signal it ever emitted was a
// console.warn on the 1st and every 1000th rejection.
//
// It is watched here rather than in scripts/alert-cron.ts because the counter
// lives in this process's memory. Nothing in Postgres moves when admissions are
// refused, so a cron that reads the database cannot see this outage at all.
// Both blue-green colours run their own buffer and page for their own.
export const SATURATION_ALERT_AFTER_MS = 60_000;
export const SATURATION_REPEAT_MS = 600_000;
export const SATURATION_CLEAR_MS = 30_000;
type SaturationVerdict = 'ok' | 'refusing' | 'alert' | 'recovered';
let seenRejected = 0, refusingSince = 0, alertedAt = 0, quietSince = 0;
/** One pass of the watch. `now` and `d` are seams so a test can drive the
 *  episode on its own clock without a full buffer behind it. */
export function checkRequestMeterSaturation(now = Date.now(),
  d = buffer.diagnostics()): SaturationVerdict {
  const refused = d.rejected - seenRejected;
  seenRejected = d.rejected;
  if (refused > 0) {
    quietSince = 0;
    refusingSince ||= now;
    if (now - refusingSince < SATURATION_ALERT_AFTER_MS || now - alertedAt < SATURATION_REPEAT_MS) return 'refusing';
    alertedAt = now;
    captureMessage('request meter is refusing admissions: sandbox requests are being turned away and not billed',
      'error', { alertKey: 'request_meter.saturated', refusingForMs: now - refusingSince,
        refusedTotal: d.rejected, refusedSinceLastCheck: refused, streams: d.streams,
        idleStreams: d.idle, active: d.active, pending: d.pending, reclaimed: d.reclaimed });
    return 'alert';
  }
  if (!refusingSince) return 'ok';
  // One quiet tick is not recovery — the sweep frees the map once a minute, so a
  // wedged buffer admits a burst and jams again. Hold the episode open until
  // admissions have been clean for a window wider than that sawtooth.
  quietSince ||= now;
  if (now - quietSince < SATURATION_CLEAR_MS) return 'refusing';
  const paged = alertedAt > 0;
  refusingSince = 0; alertedAt = 0; quietSince = 0;
  if (paged) captureMessage('request meter admissions recovered', 'warning',
    { alertKey: 'request_meter.saturated', refusedTotal: d.rejected, streams: d.streams, reclaimed: d.reclaimed });
  return 'recovered';
}
/** Test seam: the watch keeps per-process episode state. */
export function resetRequestMeterSaturationWatch() {
  seenRejected = buffer.diagnostics().rejected; refusingSince = 0; alertedAt = 0; quietSince = 0;
}

// ── Crash journal ───────────────────────────────────────────────────────────
// Settlement holds a stream's count for up to a minute (one receipt write per
// stream per minute, not per request), so memory alone puts a minute of usage
// at the mercy of a SIGKILL. Every REQUEST_JOURNAL_MS this process upserts the
// cumulative served count of each unsettled stream into billing_request_journal,
// one statement for all of them; that bounds a crash's loss to the requests
// served since the last write that succeeded. A live writer refreshes its rows
// every REFRESH, so a row older than RECOVER_AFTER belongs to a dead process,
// and any control plane settles it up to its journaled count through the
// ordinary settlement transaction. Racing a writer that is not dead after all is
// safe: the receipt is cumulative, so whichever side settles second settles only
// what the first did not (see the claim in settleRequestBucket).
export const REQUEST_JOURNAL_MS = 2_000;
export const REQUEST_JOURNAL_REFRESH_MS = 30_000;
export const REQUEST_JOURNAL_RECOVER_AFTER_MS = 120_000;
const REQUEST_JOURNAL_RECOVER_EVERY_MS = 60_000;
/** One recovery pass stops taking new rows after this; the rest wait a pass. */
export const REQUEST_JOURNAL_RECOVER_BUDGET_MS = 20_000;

export async function writeRequestJournal(rows: readonly RequestJournalEntry[]): Promise<void> {
  if (!rows.length) return;
  const json = JSON.stringify([...rows].sort((a, b) => a.id < b.id ? -1 : 1).map(r => ({
    id: r.id, org_id: r.org_id, sandbox_id: r.sandbox_id, user_id: r.user_id, ts: r.ts, unit: r.unit,
    rows_enabled: r.rows_enabled, accumulators: r.accumulators, enforced: r.enforced, quantity: r.quantity })));
  await journalDb.transaction(async tx => {
    await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
    await tx.execute(sql`SET LOCAL lock_timeout = '500ms'`);
    await tx.execute(sql`INSERT INTO billing_request_journal AS j
      (id, org_id, sandbox_id, user_id, ts, unit_price_micros, rows_enabled, accumulators_enabled, enforced, quantity, updated_at)
      SELECT id, org_id, sandbox_id, user_id, ts, unit, rows_enabled, accumulators, enforced, quantity, now()
        FROM jsonb_to_recordset(${json}::jsonb) AS r(id text, org_id text, sandbox_id text, user_id text,
          ts timestamptz, unit bigint, rows_enabled boolean, accumulators boolean, enforced boolean, quantity bigint)
      ON CONFLICT (id) DO UPDATE SET quantity = GREATEST(j.quantity, EXCLUDED.quantity), updated_at = now()`);
  });
}
export const journalRequestBuffer = (b: RequestBuffer) => b.journal(writeRequestJournal, REQUEST_JOURNAL_REFRESH_MS);

/** Settle what dead writers journaled and never settled; forget rows whose
 *  receipt has caught up. Returns the requests settled. */
export async function recoverRequestJournal(staleMs = REQUEST_JOURNAL_RECOVER_AFTER_MS,
  owned: ReadonlySet<string> = buffer.ids()): Promise<number> {
  const stale = String(Math.max(0, Math.round(staleMs)));
  const deadline = Date.now() + REQUEST_JOURNAL_RECOVER_BUDGET_MS;
  const rows = await recoveryDb.transaction(async tx => {
    await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
    await tx.execute(sql`SET LOCAL lock_timeout = '500ms'`);
    await tx.execute(sql`DELETE FROM billing_request_journal j USING billing_request_watermarks w
      WHERE w.id = j.id AND w.quantity >= j.quantity
        AND j.updated_at <= now() - ${stale}::bigint * interval '1 millisecond'`);
    return await tx.execute(sql`SELECT j.* FROM billing_request_journal j
      LEFT JOIN billing_request_watermarks w ON w.id = j.id
      WHERE j.updated_at <= now() - ${stale}::bigint * interval '1 millisecond'
        AND j.quantity > COALESCE(w.quantity, 0)
      ORDER BY j.updated_at LIMIT 256`) as any[];
  });
  let recovered = 0;
  const failed: string[] = [];
  for (const r of rows) {
    if (Date.now() >= deadline) break;
    if (owned.has(r.id)) continue;
    try {
      recovered += await settleRequestBucket({ id: r.id, org_id: r.org_id, sandbox_id: r.sandbox_id,
        user_id: r.user_id, ts: new Date(r.ts).toISOString(), unit: Number(r.unit_price_micros),
        rows_enabled: r.rows_enabled, accumulators: r.accumulators_enabled, enforced: r.enforced,
        from: 0, quantity: Number(r.quantity) }, recoveryDb);
    } catch (error) {
      failed.push(r.id);
      if (failed.length === 1) console.warn('[request-meter] journal recovery failed', { streamId: r.id,
        orgId: r.org_id, reason: (error as Error)?.message });
    }
  }
  // Back a failing row off a full RECOVER_AFTER so it cannot hold the page.
  if (failed.length) await recoveryDb.transaction(tx => tx.execute(sql`UPDATE billing_request_journal
    SET updated_at = now() WHERE id IN (SELECT jsonb_array_elements_text(${JSON.stringify(failed)}::jsonb))`)).catch(() => {});
  return recovered;
}

let retryTimer: ReturnType<typeof setInterval> | undefined;
let journaling: Promise<unknown> | undefined;
let recovering: Promise<unknown> | undefined;
export function startRequestMeter() {
  if (retryTimer) return;
  let nextJournal = 0, nextRecover = Date.now() + REQUEST_JOURNAL_RECOVER_EVERY_MS;
  retryTimer = setInterval(() => {
    checkRequestMeterSaturation();
    void buffer.flush(false).catch(() => {});
    const now = Date.now();
    // Two loops, two guards. Sharing one let a slow recovery pass (a page of
    // other processes' streams) stop this process journaling its own, which
    // is the only thing bounding what a crash here loses.
    if (!recovering && now >= nextRecover) {
      nextRecover = now + REQUEST_JOURNAL_RECOVER_EVERY_MS;
      // The pass stops taking rows at its budget; the race is for a pass
      // wedged inside one call, so the guard cannot outlive it for good.
      let timer: ReturnType<typeof setTimeout> | undefined;
      recovering = Promise.race([recoverRequestJournal(),
        new Promise((r) => { timer = setTimeout(r, REQUEST_JOURNAL_RECOVER_BUDGET_MS * 2); })])
        .catch(() => {})
        .finally(() => { clearTimeout(timer); recovering = undefined; });
    }
    if (journaling || now < nextJournal) return;
    nextJournal = now + REQUEST_JOURNAL_MS;
    journaling = journalRequestBuffer(buffer)
      .catch(() => {})
      .finally(() => { journaling = undefined; });
  }, 1000);
  retryTimer.unref();
}
export const drainRequestUsage = async (timeoutMs = 5_000) => {
  clearInterval(retryTimer); retryTimer = undefined;
  try {
    const left = await buffer.drain(timeoutMs);
    // Whatever the deadline left unsettled is journaled for the next colour.
    if (left.active || left.pending) {
      await journaling;
      await journalRequestBuffer(buffer).catch(() => {});
    }
    return left;
  } finally { await Promise.all([requestSettlementDb.close(), journalDb.close(), recoveryDb.close()]); }
};

/** Claim, event, accrual, ledger and balance commit together. The cumulative
 * claim serializes flushers and makes unknown COMMIT outcomes safe to retry. */
/**
 * Is the ledger dedup key enforcing? Cached, and probed through the caller's own
 * executor so this path keeps its private-connection isolation.
 */
let guardOkAt = 0;
let guardOk = false;
async function ledgerGuardOk(ex: { execute: (q: any) => Promise<any> }): Promise<boolean> {
  if (Date.now() - guardOkAt < 60_000) return guardOk;
  try {
    const report = await probeLedgerGuards(ex as any);
    // report.ok, not !describeBreach(report): describeBreach returns an ARRAY of
    // problem lines, and an empty array is truthy, so negating it is always
    // false and the guard could never report healthy.
    guardOk = report.ok === true;
    guardOkAt = Date.now();
  } catch {
    // A failed probe must not decide the question either way: keep the last
    // known answer rather than inventing a verdict about the money path.
  }
  return guardOk;
}

export async function settleRequestBucket(b: RequestBatch, db = requestSettlementDb): Promise<number> {
  if (!Number.isSafeInteger(b.from) || !Number.isSafeInteger(b.quantity) || b.from < 0 || b.quantity <= b.from ||
      !Number.isSafeInteger(b.unit) || b.unit < 0 || !Number.isSafeInteger((b.quantity - b.from) * b.unit) ||
      new Date(b.ts).toISOString() !== b.ts || !b.ts.endsWith(':00:00.000Z')) throw new Error('invalid request batch');
  // Decided before the transaction opens and frozen for its lifetime, so a
  // mid-flight flag flip cannot make one attempt of a retried settlement
  // disagree with the next. Shadow only: it can add one statement, never
  // change a price, a debit, or an outcome.
  const shadow = captureMode();
  let settledKeys: string[] = [];
  const settled = await db.transaction(async tx => {
    await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
    await tx.execute(sql`SET LOCAL lock_timeout = '500ms'`);
    await tx.execute(sql`INSERT INTO billing_request_watermarks
      (id, org_id, sandbox_id, user_id, ts, unit_price_micros, rows_enabled, quantity, accumulators_enabled, enforced)
      VALUES (${b.id}, ${b.org_id}, ${b.sandbox_id}, ${b.user_id}, ${b.ts}::timestamptz,
              ${b.unit}, ${b.rows_enabled}, 0, ${b.accumulators}, ${b.enforced}) ON CONFLICT (id) DO NOTHING`);
    const [claim] = await tx.execute(sql`SELECT * FROM billing_request_watermarks
      WHERE id = ${b.id} FOR UPDATE`) as any[];
    if (claim.org_id !== b.org_id || claim.sandbox_id !== b.sandbox_id || claim.user_id !== b.user_id ||
        Number(claim.unit_price_micros) !== b.unit || claim.rows_enabled !== b.rows_enabled ||
        claim.accumulators_enabled !== b.accumulators || claim.enforced !== b.enforced ||
        new Date(claim.ts).toISOString() !== b.ts) throw new Error('request receipt identity mismatch');
    // The receipt is cumulative. It can stand AHEAD of b.from: journal recovery
    // settled this stream while its writer looked dead. Those counts are a
    // prefix of this batch (the journal only ever records counts this stream had
    // already served), so settle the remainder. Behind b.from is never right.
    const settledTo = Number(claim.quantity);
    if (settledTo >= b.quantity) return 0;
    if (settledTo < b.from) throw new Error('request receipt sequence mismatch');
    // A confirmed replay needs no live organization. Advancing usage does;
    // keep deletion from racing financial settlement after this check.
    //
    // Only where bauth_organization is writable. On a regional control plane
    // (GLOBAL_DB_IS_SEPARATE) it is a logical-replication copy whose UPDATE
    // grant scripts/regional-grants.ts revokes, and Postgres refuses every row
    // lock without UPDATE: us-east 2026-10-02, each settlement failed 42501 and
    // US request usage piled up unbilled for hours. A lock on a copy could not
    // hold back a change made in the home database anyway. The plain read keeps
    // the existence check; what the lock guarded stays guarded: the product
    // never deletes an organization row (beforeDeleteOrganization archives it
    // and throws), and the money this receipt owes is applied in the global
    // database by the settlement outbox, not in this transaction.
    const [org] = await tx.execute(GLOBAL_DB_IS_SEPARATE
      ? sql`SELECT id FROM bauth_organization WHERE id = ${b.org_id}`
      : sql`SELECT id FROM bauth_organization
      WHERE id = ${b.org_id} FOR KEY SHARE`) as any[];
    if (!org) throw new Error('request settlement organization missing');
    const delta = b.quantity - settledTo;
    const micros = delta * b.unit;
    if (!Number.isSafeInteger(micros)) throw new Error('request charge exceeds safe integer range');
    const period = b.ts.slice(0, 7) + '-01T00:00:00.000Z';
    if (b.rows_enabled) await tx.insert(billingEvents).values({
      id: `bill_${ulid()}`, orgId: b.org_id, sandboxId: b.sandbox_id, userId: b.user_id,
      eventType: 'sandbox.requests', sizeClass: 'requests', storageTier: null,
      quantity: delta, unitPriceMicros: b.unit, ts: new Date(b.ts),
    });
    // Period accrual and the debit are GLOBAL writes (db/ownership.ts); they
    // leave this regional transaction as settlement rows, committed with the
    // receipt below and shipped right after (billingSettlementShip). The debit
    // key is the one the pre-outbox code used, byte for byte.
    if (b.enforced && micros > 0 && !(await ledgerGuardOk(tx))) {
      console.error('[requests] refusing to settle: the credit_ledger dedup guard is NOT enforcing, '
        + `so this debit could apply again on replay (stream=${b.id}); not claiming, will retry`);
      throw new Error('requests: ledger dedup guard is not enforcing; refusing to debit');
    }
    const debitKey = `requests:${b.id}:${claim.quantity}:${b.quantity}`;
    const owedRows: SettlementRow[] = [];
    if (b.accumulators && micros > 0) {
      owedRows.push({ key: `${debitKey}#org`, kind: 'requests', target: 'org', orgId: b.org_id, sandboxId: b.sandbox_id, periodStart: period, micros });
      if (b.user_id) owedRows.push({ key: `${debitKey}#user`, kind: 'requests', target: 'user', orgId: b.org_id, userId: b.user_id, sandboxId: b.sandbox_id, periodStart: period, micros });
    }
    if (b.enforced && micros > 0) {
      owedRows.push({ key: debitKey, kind: 'requests', target: 'debit', orgId: b.org_id, sandboxId: b.sandbox_id, periodStart: period, micros,
        bumpDebited: b.accumulators, metadata: { sandboxId: b.sandbox_id, quantity: delta, period } });
    }
    settledKeys = await recordSettlementRows(tx, owedRows);
    await tx.execute(sql`UPDATE billing_request_watermarks SET quantity = ${b.quantity}
      WHERE id = ${b.id}`);
    // Last, after the claim has advanced. Everything above is what makes an
    // unknown COMMIT outcome safe to retry, and an extra statement in the
    // middle would widen the window that protects.
    await recordUsageOutbox(tx, shadow, { orgId: b.org_id, sandboxId: b.sandbox_id,
      userId: b.user_id, usageTs: b.ts, quantity: delta, settlementRef: b.id,
      settlementFrom: settledTo, settlementTo: b.quantity });
    return delta;
  });
  // Committed. Ship what this receipt owes — the rows just written AND any
  // this receipt's earlier attempt committed but never shipped (a lost
  // acknowledgement replays through here with delta 0). Anything that still
  // does not ship stays in the outbox for the shipper loop.
  await shipPendingWithPrefix(`requests:${b.id}:`);
  void settledKeys;
  return settled;
}
