// THE SETTLEMENT OUTBOX: regional metering hands its money side to the
// global database, exactly once.
//
// Four writers meter usage in a REGION's database — the flush
// (billingFinalize), the uptime sampler (billing.ts), the request meter
// (requestMeter.ts) and the volume meter (volumeMetering.ts) — and all of them
// used to write the money side of the same interval in the same transaction:
// the period accumulators
// (billing_usage_period_org/user) and the credit debit (credit_ledger). Those
// are GLOBAL tables (db/ownership.ts). One transaction cannot span the two
// databases, so each writer now records what it owes as rows here, in its own
// regional transaction, and this module ships them.
//
// A row has one TARGET: 'org' adds micros/settles to billing_usage_period_org
// (a 'volume' row to its volume_accrued_micros instead, leaving the sandbox
// counters the reconciler checks untouched),
// 'user' to billing_usage_period_user (a 'volume' row likewise to its own
// volume_accrued_micros), 'debit' takes micros out of the org's
// credits under the row's key — which for a debit row IS the ledger
// idempotency key the pre-outbox code used, byte for byte, so an interval in
// flight at deploy still dedups against a ledger row the old code wrote.
//
// Exactly once from at-least-once: the global transaction first INSERTs the
// row's key into billing_settlement_claims ON CONFLICT DO NOTHING RETURNING.
// Only a returned row proceeds; the accruals are additive and would double on
// a blind retry. A shipment that applied but lost its acknowledgement — a
// crash between the global commit and the outbox stamp — is retried, finds no
// returned row, and just stamps the outbox.
//
// Writers that own their transaction ship right after it commits (shipKeys),
// so callers and tests read the settled state on return. A flush nested in a
// caller's transaction, and any row a synchronous ship could not deliver, is
// picked up by the region-leader loop within seconds and retried with backoff.
//
// In a single-database deployment dbGlobal === db and all of this is two short
// local transactions instead of one; the behaviour is identical.
import { sql, type SQL } from 'drizzle-orm';
import { db } from './db/client';
import { dbGlobal, onGlobalDbRecovered } from './db/global';
import { useCredits } from './credits';
import { cfgNumber, K } from './config';

type SettlementTarget = 'org' | 'user' | 'debit';
export type SettlementKind = 'flush' | 'sampler' | 'requests' | 'volume' | 'inference' | 'egress' | 'residential_proxy' | 'build' | 'snapshot' | 'worker_storage' | 'captcha';

export type SettlementRow = {
  key: string;
  kind: SettlementKind;
  target: SettlementTarget;
  orgId: string;
  userId?: string | null;
  sandboxId?: string | null;
  /** ISO timestamp of the UTC period start (billingAccumulator.periodStartMs). */
  periodStart: string;
  micros: number;
  settles?: number;
  /** debit rows: also advance period_org.debited_micros. */
  bumpDebited?: boolean;
  metadata?: Record<string, unknown> | null;
};

/** Build the writer's final batch without starting any SQL. Keys include conflicts. */
export function settlementBatch(rows: SettlementRow[]): { queries: SQL[]; keys: string[] } {
  const due = rows.map((r) => ({ r, micros: Math.round(r.micros) })).filter(({ micros }) => micros > 0);
  const queries = due.map(({ r, micros }) => sql`
      INSERT INTO billing_settlement_outbox
        (key, kind, target, org_id, user_id, sandbox_id, period_start, micros, settles, bump_debited, metadata)
      VALUES (${r.key}, ${r.kind}, ${r.target}, ${r.orgId}, ${r.userId ?? null}, ${r.sandboxId ?? null},
              ${r.periodStart}::timestamptz, ${micros}, ${r.settles ?? 1}, ${r.bumpDebited ?? false},
              ${r.metadata ? JSON.stringify(r.metadata) : null}::jsonb)
      ON CONFLICT (key) DO NOTHING`);
  return { queries, keys: due.map(({ r }) => r.key) };
}

/** Insert the rows a writer owes, inside its regional transaction. Duplicate keys are ignored. */
export async function recordSettlementRows(tx: { execute: (q: any) => Promise<any> }, rows: SettlementRow[]): Promise<string[]> {
  const batch = settlementBatch(rows);
  // The independent inserts share a flight. Drain all before an owning caller
  // can roll back a SAVEPOINT, retaining the first statement's own error.
  const results = await Promise.allSettled(batch.queries.map((q) => tx.execute(q)));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  return batch.keys;
}

type ShipOutcome =
  | { status: 'shipped'; applied: boolean; debitedMicros: number }
  | { status: 'already' }
  | { status: 'missing' }
  | { status: 'failed'; error: string };

type OutboxRow = {
  key: string; kind: string; target: SettlementTarget; org_id: string; user_id: string | null; sandbox_id: string | null;
  period_start: string; micros: number | string; settles: number; bump_debited: boolean;
  metadata: Record<string, unknown> | null; shipped_at: string | null; attempts: number;
};

// BACKOFF IS PER ROW, FROM ITS LAST FAILURE.
//
// It used to be measured from created_at, so a row that kept failing was due
// again on every pass once it was five minutes old, and the pass took the
// OLDEST 200 due rows: 200 rows that could never ship (an org gone from the
// home database) held the head of the queue forever and a healthy settlement
// behind them never shipped. Now each failure schedules the row's next attempt
// (5 s, 20 s, 80 s, 5 min, 21 min, then hourly) and the pass takes rows in the
// order they fall due, so a failing row goes to the back of the line.
//
// After QUARANTINE_AFTER failures (about five hours of them) the row is
// quarantined: logged loudly once and retried only every six hours. It is
// never deleted — it is money owed. The recovery pass still takes it, last.
const QUARANTINE_AFTER = 10;
const retryAt = (attempts: SQL) => sql`now() + CASE WHEN ${attempts} >= ${QUARANTINE_AFTER} THEN interval '6 hours'
  ELSE LEAST(interval '1 hour', interval '5 seconds' * power(4, ${attempts} - 1)) END`;

export async function shipSettlement(key: string): Promise<ShipOutcome> {
  const rows = await db.execute(sql`
    SELECT key, kind, target, org_id, user_id, sandbox_id, period_start::text AS period_start, micros, settles,
           bump_debited, metadata, shipped_at::text AS shipped_at, attempts
      FROM billing_settlement_outbox WHERE key = ${key}`) as unknown as OutboxRow[];
  const row = rows[0];
  if (!row) return { status: 'missing' };
  if (row.shipped_at) return { status: 'already' };
  const micros = Math.round(Number(row.micros));
  // A debit never lands before its own accrual. Its bump of debited_micros
  // UPDATEs the period row the accrual creates, so without one it matches
  // nothing and is lost — and the accrual can lag: a failed first attempt
  // backs it off while the debit beside it is still due. The stamp is written
  // only after the global commit, so a stamped accrual is an applied one.
  if (row.target === 'debit') {
    const waiting = await db.execute(sql`
      SELECT 1 FROM billing_settlement_outbox WHERE key = ${row.key + '#org'} AND shipped_at IS NULL`) as unknown as unknown[];
    if (waiting.length) {
      // Due when its accrual is: a waiting debit left due now would take a
      // slot at the head of every pass while the accrual backs off.
      const error = WAITING_FOR_ACCRUAL;
      await db.execute(sql`
        UPDATE billing_settlement_outbox SET last_error = ${error},
               next_attempt_at = (SELECT COALESCE(a.next_attempt_at, now()) FROM billing_settlement_outbox a WHERE a.key = ${row.key + '#org'})
         WHERE key = ${key}`);
      return { status: 'failed', error };
    }
  }
  try {
    const out = await dbGlobal.transaction(async (g) => {
      // A CONTENDED WALLET MUST NOT FREEZE THE QUEUE.
      //
      // Before the outbox, the sampler settled in chunks and each chunk waited
      // `billing.settle_lock_timeout_ms` for a row lock: one org whose
      // credit_accounts row was held by a refund, an admin adjustment or a live
      // request settlement deferred ITS chunk to the next cycle and left every
      // other org's metering alone. Moving the money to the shipper dropped
      // that bound — the global transaction waited forever, so one held row
      // stalled every settlement behind it and the sampler cycle with them.
      //
      // The same knob, applied where the lock is now taken. On 55P03 this
      // settlement stays pending with attempts+1, the caller reports it as
      // failed, and the loop moves to the next key.
      // SET takes no bound parameter, so the value is inlined — after being
      // forced to an integer in a sane range, which is the only reason that is
      // safe.
      const lockMs = Math.min(30_000, Math.max(100, Math.round(cfgNumber(K.SETTLE_LOCK_TIMEOUT_MS) || 2000)));
      await g.execute(sql.raw(`SET LOCAL lock_timeout = '${lockMs}ms'`));
      const claimed = await g.execute(sql`
        INSERT INTO billing_settlement_claims (key, org_id) VALUES (${row.key}, ${row.org_id})
        ON CONFLICT (key) DO NOTHING RETURNING key`) as unknown as Array<{ key: string }>;
      if (!claimed.length) return { applied: false, debitedMicros: 0 };
      if (row.target === 'org' && row.kind === 'volume') {
        await g.execute(sql`
          INSERT INTO billing_usage_period_org (org_id, period_start, volume_accrued_micros)
          VALUES (${row.org_id}, ${row.period_start}::timestamptz, ${micros})
          ON CONFLICT (org_id, period_start) DO UPDATE
            SET volume_accrued_micros = billing_usage_period_org.volume_accrued_micros + EXCLUDED.volume_accrued_micros,
                updated_at            = now()`);
        return { applied: true, debitedMicros: 0 };
      }
      if (row.target === 'org') {
        await g.execute(sql`
          INSERT INTO billing_usage_period_org (org_id, period_start, accrued_micros, settle_count)
          VALUES (${row.org_id}, ${row.period_start}::timestamptz, ${micros}, ${row.settles})
          ON CONFLICT (org_id, period_start) DO UPDATE
            SET accrued_micros = billing_usage_period_org.accrued_micros + EXCLUDED.accrued_micros,
                settle_count   = billing_usage_period_org.settle_count   + EXCLUDED.settle_count,
                updated_at     = now()`);
        return { applied: true, debitedMicros: 0 };
      }
      if (row.target === 'user' && row.kind === 'volume') {
        if (!row.user_id) return { applied: true, debitedMicros: 0 };
        await g.execute(sql`
          INSERT INTO billing_usage_period_user (org_id, user_id, period_start, volume_accrued_micros)
          VALUES (${row.org_id}, ${row.user_id}, ${row.period_start}::timestamptz, ${micros})
          ON CONFLICT (org_id, user_id, period_start) DO UPDATE
            SET volume_accrued_micros = billing_usage_period_user.volume_accrued_micros + EXCLUDED.volume_accrued_micros,
                updated_at            = now()`);
        return { applied: true, debitedMicros: 0 };
      }
      if (row.target === 'user') {
        if (!row.user_id) return { applied: true, debitedMicros: 0 };
        await g.execute(sql`
          INSERT INTO billing_usage_period_user (org_id, user_id, period_start, accrued_micros, settle_count)
          VALUES (${row.org_id}, ${row.user_id}, ${row.period_start}::timestamptz, ${micros}, ${row.settles})
          ON CONFLICT (org_id, user_id, period_start) DO UPDATE
            SET accrued_micros = billing_usage_period_user.accrued_micros + EXCLUDED.accrued_micros,
                settle_count   = billing_usage_period_user.settle_count   + EXCLUDED.settle_count,
                updated_at     = now()`);
        return { applied: true, debitedMicros: 0 };
      }
      // debit
      const res = await useCredits({
        orgId: row.org_id,
        amountMicros: micros,
        idempotencyKey: row.key,
        description: row.kind === 'requests' ? 'sandbox requests'
          : row.kind === 'inference' ? 'inference tokens'
          : row.kind === 'volume' ? 'Volume storage usage'
          : row.kind === 'egress' ? 'Network egress'
          : row.kind === 'residential_proxy' ? 'Residential proxy'
          : row.kind === 'build' ? 'Template build'
          : row.kind === 'snapshot' ? 'Snapshot storage'
          : row.kind === 'worker_storage' ? 'Worker storage'
          : row.kind === 'captcha' ? 'Browser CAPTCHA solves' : 'sandbox usage',
        metadata: row.metadata ?? undefined,
        tx: g,
      });
      if (!res.applied) {
        console.warn(`[billing] debit already applied, not charging again org=${row.org_id} key=${row.key} micros=${micros}`);
        return { applied: true, debitedMicros: 0 };
      }
      if (row.bump_debited) {
        await g.execute(sql`
          UPDATE billing_usage_period_org
             SET debited_micros = debited_micros + ${micros}, updated_at = now()
           WHERE org_id = ${row.org_id} AND period_start = ${row.period_start}::timestamptz`);
      }
      return { applied: true, debitedMicros: micros };
    });
    await db.execute(sql`
      UPDATE billing_settlement_outbox SET shipped_at = now(), attempts = attempts + 1, last_error = NULL WHERE key = ${key}`);
    return { status: 'shipped', ...out };
  } catch (e: any) {
    const msg = String(e?.message ?? e).slice(0, 500);
    const [after] = await (db.execute(sql`
      UPDATE billing_settlement_outbox
         SET attempts = attempts + 1, last_error = ${msg}, next_attempt_at = ${retryAt(sql`attempts + 1`)}
       WHERE key = ${key} RETURNING attempts`) as unknown as Promise<Array<{ attempts: number }>>).catch(() => [] as Array<{ attempts: number }>);
    if (after?.attempts === QUARANTINE_AFTER) {
      console.error(`[billing] settlement QUARANTINED key=${key} org=${row.org_id} target=${row.target} micros=${micros} `
        + `after ${QUARANTINE_AFTER} failed attempts; kept and retried every 6h (last error: ${msg})`);
    }
    return { status: 'failed', error: msg };
  }
}

/**
 * Ship the rows a writer just committed, IN ORDER, stopping at the first
 * failure. A writer records its accruals before its debit; if the accrual
 * cannot be applied (the org row is gone, the home database is down) the debit
 * is not attempted either, so one settlement's rows land together or wait
 * together — the closest the outbox comes to the old single transaction. The
 * rows left behind carry no attempt and are retried by the shipper loop or by
 * the writer's own replay. Never throws; returns the micros actually debited
 * and whether every row shipped.
 */
export async function shipKeys(keys: string[]): Promise<{ debitedMicros: number; allShipped: boolean }> {
  let debitedMicros = 0;
  for (const key of keys) {
    const out = await shipSettlement(key).catch((e: any) => ({ status: 'failed', error: String(e?.message ?? e) } as ShipOutcome));
    if (out.status === 'shipped') { debitedMicros += out.debitedMicros; continue; }
    if (out.status === 'failed') {
      console.error(`[billing] settlement ship failed for ${key} (kept in the outbox, later rows of this settlement wait with it): ${out.error}`);
      return { debitedMicros, allShipped: false };
    }
  }
  return { debitedMicros, allShipped: true };
}

/**
 * Ship every unshipped row whose key starts with `prefix` — a writer catching
 * up on its OWN earlier rows (a receipt replayed after a lost acknowledgement
 * ships what the interrupted attempt committed but never shipped).
 */
export async function shipPendingWithPrefix(prefix: string): Promise<{ debitedMicros: number; allShipped: boolean }> {
  const rows = await db.execute(sql`
    SELECT key FROM billing_settlement_outbox
     WHERE shipped_at IS NULL AND key LIKE ${prefix.replace(/[%_\\]/g, (c) => '\\' + c) + '%'}
     ORDER BY created_at ASC, target = 'debit'`) as unknown as Array<{ key: string }>;
  return shipKeys(rows.map((r) => r.key));
}

/**
 * A failure that was the link to the home region, not an answer from it: the global
 * database breaker's refusal and deadline (db/breaker.ts), a connect timeout, a
 * dropped or refused connection. Matched on last_error, which shipSettlement writes.
 */
export const LINK_FAILURE = 'unreachable|circuit (open|half-open)|did not answer within|CONNECT_TIMEOUT|CONNECTION_(CLOSED|ENDED|DESTROYED)|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH';

/** The debit a held accrual kept waiting (shipSettlement): it ships right behind its accrual. */
const WAITING_FOR_ACCRUAL = 'waiting for its accrual to ship';
const LINK_RE = new RegExp(LINK_FAILURE, 'i');

/**
 * The rows a link failure held back, and the debits waiting on such an accrual,
 * shipped now whatever their backoff (startSettlementShipper): every one of them,
 * oldest first and each once, up to `max`. Stops at the first failure that is the
 * link again: with it still down, each row after would only add an attempt, and a
 * process restarting in a loop would quarantine them. Any other failure (an answer
 * from the home region, a contended wallet) keeps its backoff and the drain goes on.
 */
export async function shipLinkHeldSettlements(max = 10_000): Promise<{ shipped: number; failed: number; stopped: boolean }> {
  const rows = await db.execute(sql`
    SELECT o.key FROM billing_settlement_outbox o
     WHERE o.shipped_at IS NULL
       AND (o.last_error ~* ${LINK_FAILURE}
            OR (o.last_error = ${WAITING_FOR_ACCRUAL} AND EXISTS (
                  SELECT 1 FROM billing_settlement_outbox a
                   WHERE a.key = o.key || '#org' AND a.shipped_at IS NULL AND a.last_error ~* ${LINK_FAILURE})))
     -- An accrual before the debit that waits on it (they share created_at).
     ORDER BY o.created_at, o.target = 'debit', o.key
     LIMIT ${max}`) as unknown as Array<{ key: string }>;
  let shipped = 0, failed = 0;
  for (const { key } of rows) {
    const out = await shipSettlement(key).catch((e: any) => ({ status: 'failed', error: String(e?.message ?? e) } as ShipOutcome));
    if (out.status !== 'failed') { shipped++; continue; }
    failed++;
    if (LINK_RE.test(out.error)) return { shipped, failed, stopped: true };
  }
  return { shipped, failed, stopped: false };
}

/** Ship every unshipped row that is due (see the backoff note on shipSettlement), soonest-due first. */
export async function shipPendingSettlements(
  limit = 200, opts: { ignoreBackoff?: boolean } = {},
): Promise<{ shipped: number; failed: number }> {
  // ignoreBackoff is for the one moment the backoff is provably wrong: the link
  // to the home region has just come back. Every delay in this table was
  // computed FROM the outage, so honouring it makes money sit idle while the
  // database is healthy — measured on us-east, five settlements waiting out
  // five minutes after a link that had already recovered. The order still
  // holds, so quarantined rows go last.
  //
  // A row that never failed has no next_attempt_at and is due at created_at.
  const rows = await db.execute(sql`
    SELECT key FROM billing_settlement_outbox
     WHERE shipped_at IS NULL
       AND (${opts.ignoreBackoff ?? false} OR COALESCE(next_attempt_at, created_at) <= now())
     -- Rows of one settlement share created_at; accruals first, so a debit
     -- is not deferred behind an accrual shipping in the same pass.
     ORDER BY COALESCE(next_attempt_at, created_at), created_at, target = 'debit'
     LIMIT ${limit}`) as unknown as Array<{ key: string }>;
  let shipped = 0, failed = 0;
  for (const { key } of rows) {
    const out = await shipSettlement(key);
    if (out.status === 'failed') failed++; else shipped++;
  }
  return { shipped, failed };
}

// RETENTION. A shipped row and its claim are only needed while the writer
// that recorded the key could still record it again: the outbox row's key
// makes a re-record a no-op, the claim makes a re-ship one. No writer can
// record a key again once its own transaction has committed:
//
//   inference, volume   a fresh ulid per request / per metering batch;
//   sampler             the sample's own timestamp and batch number;
//   flush               the watermark the claim advanced in the same
//                       transaction, and nothing moves a watermark back (every
//                       reset is to now());
//   requests            the receipt (billing_request_watermarks), advanced in
//                       the same transaction and never pruned; a replay finds
//                       it settled and records nothing;
//   egress, build,      the billing_events row `bill_<key>`, inserted ON
//   snapshot, ...       CONFLICT DO NOTHING first and never pruned.
//
// The only replays (a receipt retried after a lost acknowledgement, a flush
// replayed inside its caller's transaction, shipPendingWithPrefix) ship rows
// that are still UNSHIPPED, which this never touches, however old. A debit's
// real dedup is the ledger's own idempotency key, which is never pruned; for
// an accrual the claim is the only one, so the claim goes with its outbox row
// and never before it ships. Nothing reads a shipped row: every reader of the
// outbox (spend limits, reconcile, region health, volume usage) filters on
// shipped_at IS NULL.
//
// So a week is a margin, not a window anything needs. It was 35 days, and at
// ~300k rows a day (prod 2026-11-05, ~600 B a row plus its claim's ~360 B)
// that kept ~10 M rows and ~9 GB of history nobody reads; at 7 days, ~2 GB.
//
// Claims are deleted by key, the primary key, so a region prunes exactly the
// claims its own rows made and the global table needs no time index.
export const SHIPPED_RETENTION_DAYS = 7;
/**
 * How often a pass runs. Every 10 minutes, at most PRUNE_MAX_BATCHES of
 * PRUNE_BATCH each: 120k rows an hour, so the pass keeps up with a writer rate
 * several times today's and drains the 28 days the old horizon left in about a
 * day. Hourly passes of 20k were close to the inflow (12.5k an hour).
 */
export const PRUNE_EVERY_MS = 600_000;
const PRUNE_BATCH = 1_000;
const PRUNE_MAX_BATCHES = 20;
/**
 * Between batches: the database is small and I/O-bound, and a drain must not
 * take it from the requests. A pass is also cut off at PRUNE_BUDGET_MS of its
 * own time; what it leaves, the next pass takes.
 */
export const PRUNE_PAUSE_MS = 250;
export const PRUNE_BUDGET_MS = 30_000;

/** Delete shipped outbox rows older than the retention horizon, with their claims. Batched and bounded per call. */
export async function pruneShippedSettlements(
  opts: {
    retentionDays?: number; batch?: number; maxBatches?: number;
    pauseMs?: number; budgetMs?: number; sleep?: (ms: number) => Promise<unknown>; now?: () => number;
  } = {},
): Promise<{ outbox: number; claims: number }> {
  const days = Math.max(1, Math.trunc(opts.retentionDays ?? SHIPPED_RETENTION_DAYS));
  const batch = Math.max(1, Math.trunc(opts.batch ?? PRUNE_BATCH));
  const pauseMs = Math.max(0, opts.pauseMs ?? PRUNE_PAUSE_MS);
  const budgetMs = opts.budgetMs ?? PRUNE_BUDGET_MS;
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  const now = opts.now ?? Date.now;
  const started = now();
  let outbox = 0, claims = 0;
  for (let i = 0; i < (opts.maxBatches ?? PRUNE_MAX_BATCHES); i++) {
    if (i > 0) {
      if (now() - started >= budgetMs) break;
      if (pauseMs > 0) await sleep(pauseMs);
    }
    // Found by created_at, oldest first (billing_settlement_outbox_created_idx).
    // A row ships after it is recorded, both stamped by the database clock, so
    // shipped before the horizon implies created before it: the same rows.
    // The old read filtered on shipped_at alone, which no index holds, and
    // was a sequential scan of the whole table per batch. PROD 2026-11-03
    // 07:02: 3.84M rows, 1.17 GB; two batches of 11-20 s each on the request
    // pool, each re-sent by the hedge at 5 s, so four scans at once.
    const rows = await db.execute(sql`
      SELECT key FROM billing_settlement_outbox
       WHERE created_at < now() - make_interval(days => ${days})
         AND shipped_at IS NOT NULL AND shipped_at < now() - make_interval(days => ${days})
       ORDER BY created_at
       LIMIT ${batch}`) as unknown as Array<{ key: string }>;
    if (!rows.length) break;
    const keys = sql.join(rows.map((r) => sql`${r.key}`), sql`, `);
    // Claims first: if the outbox delete then fails the row stays, and its key
    // still blocks a re-record. The other order could orphan a claim forever.
    const gone = await dbGlobal.execute(sql`
      DELETE FROM billing_settlement_claims WHERE key IN (${keys}) RETURNING 1`) as unknown as unknown[];
    claims += gone.length;
    const del = await db.execute(sql`
      DELETE FROM billing_settlement_outbox WHERE key IN (${keys}) AND shipped_at IS NOT NULL RETURNING 1`) as unknown as unknown[];
    outbox += del.length;
    if (rows.length < batch) break;
  }
  return { outbox, claims };
}

const TICK_MS = 2_000;
let timer: ReturnType<typeof setInterval> | null = null;
let passing = false;
let nudged: ReturnType<typeof setTimeout> | null = null;
let prunedAt = 0;
let pruning: Promise<void> | null = null;

/**
 * Start a retention pass when one is due and none is running; returns it, or
 * null when nothing started. The shipper does not wait for it: a pass that
 * pauses between batches may take tens of seconds, and settlements must not
 * sit behind it (it used to run inside the shipping pass, holding it).
 */
export function maybePruneSettlements(
  at = Date.now(), run: () => Promise<{ outbox: number; claims: number }> = () => pruneShippedSettlements(),
): Promise<void> | null {
  if (pruning || at - prunedAt < PRUNE_EVERY_MS) return null;
  prunedAt = at;
  const p: Promise<void> = run()
    .then((r) => { if (r.outbox || r.claims) console.log(`[billing] settlement retention: pruned ${r.outbox} shipped row(s), ${r.claims} claim(s)`); })
    .catch((e: any) => { console.warn(`[billing] settlement retention prune failed: ${e?.message ?? e}`); })
    .finally(() => { if (pruning === p) pruning = null; });
  pruning = p;
  return p;
}

/** Tests: forget when the last retention pass ran. */
export function resetSettlementPruneForTests(): void {
  prunedAt = 0;
  pruning = null;
}

async function pass(): Promise<void> {
  if (passing) return;
  passing = true;
  try {
    const r = await shipPendingSettlements();
    if (r.failed) console.warn(`[billing] settlement shipper: ${r.shipped} shipped, ${r.failed} failed (kept for retry)`);
  } catch (e: any) {
    console.error(`[billing] settlement shipper pass failed: ${e?.message ?? e}`);
  } finally { passing = false; }
  void maybePruneSettlements();
}

/** Region-leader loop: moves the rows the writers could not ship themselves. */
export function startSettlementShipper(): void {
  // The home region coming back is the signal to stop waiting.
  onGlobalDbRecovered(() => {
    console.log('[billing] global database recovered — retrying held settlements now');
    void shipPendingSettlements(500, { ignoreBackoff: true })
      .then((r) => { if (r.shipped) console.log(`[billing] ${r.shipped} held settlement(s) shipped after recovery`); })
      .catch((e: any) => console.warn(`[billing] recovery pass failed: ${e?.message ?? e}`));
  });

  if (timer) return;
  timer = setInterval(() => { void pass(); }, TICK_MS);
  timer.unref?.();
  // A process that starts (or becomes the region leader) has a closed breaker, so the
  // hook above never fires for what an earlier process failed to ship while the link
  // was down: those rows wait out a backoff computed from that outage, up to an hour.
  // Prod us-east 2026-12-29: after the 23:58:39 restart the global database answered,
  // and 1,558 rows that had failed on the stuck breaker stayed unshipped until
  // 00:25-00:58. One pass now for exactly those rows; any other failure keeps its backoff.
  // Beside the regular pass, not under its guard: a backlog like 12-29's (1,558 rows, ~0.45 s
  // each across the ocean) takes minutes, and new settlements must not wait behind it. The
  // regular pass takes only due rows and these are in backoff; a row both reach is settled
  // once by its claim and ledger key.
  void shipLinkHeldSettlements()
    .then((r) => { if (r.shipped || r.failed) console.log(`[billing] start: ${r.shipped} settlement(s) held by a link failure shipped, ${r.failed} failed${r.stopped ? ' (the link is still down: the rest keep their backoff)' : ''}`); })
    .catch((e: any) => console.warn(`[billing] start pass failed: ${e?.message ?? e}`));
  void pass();
  console.log(`[billing] settlement shipper started (every ${TICK_MS / 1000}s)`);
}

/** A writer inside a caller's transaction asks for a pass soon after that transaction can have committed. */
export function nudgeSettlementShipper(): void {
  if (!timer || nudged) return;
  nudged = setTimeout(() => { nudged = null; void pass(); }, 250);
  nudged.unref?.();
}

export function stopSettlementShipperForTests(): void {
  if (timer) clearInterval(timer);
  timer = null;
  if (nudged) clearTimeout(nudged);
  nudged = null;
}
