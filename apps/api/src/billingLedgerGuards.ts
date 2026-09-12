// The uniqueness keys the money path silently depends on, and a probe that can
// actually tell whether they are enforcing anything.
//
// WHY A SEPARATE MODULE. billingGuard.ts asked one question — "is
// credit_ledger_idempotency_key_key listed in pg_indexes?" — and answered it
// with a catalogue view that cannot distinguish an index that enforces
// uniqueness from one that does not. Two things follow from that, and both were
// live:
//
//   1. NOT-READY IS INVISIBLE. An interrupted CREATE INDEX CONCURRENTLY can
//      leave an index with indisready = false. It is still listed in
//      pg_indexes, so the old probe reported "present"; it does NOT arbitrate
//      ON CONFLICT, so applyCreditAdjustment's targetless ON CONFLICT DO
//      NOTHING dedups against nothing; and CREATE UNIQUE INDEX IF NOT EXISTS
//      SKIPS it, so re-running the hand migration does not repair it. Measured
//      on PostgreSQL: one idempotency key, three claimed ledger rows, three
//      debits. (indisvalid = false with indisready = true is a different and
//      much milder state — the index still enforces uniqueness on insert, it is
//      merely unusable for reads. It is reported, not refused.)
//
//   2. ONE KEY IS NOT THE WHOLE DEDUP DOMAIN. The claim INSERT is targetless on
//      purpose, so it dedups against EVERY unique key on the row. Checking one
//      of them proved nothing about the others.
//
// So the probe reads pg_index directly and the guard covers every uniqueness
// key a money write claims through.
//
// FAILURE MODE MATTERS, and the two are not the same:
//
//   'silent'  — a targetless ON CONFLICT DO NOTHING. Absent, the insert simply
//               succeeds and the money moves twice. Nothing errors, nothing
//               logs, and the duplicate is only visible in the customer's
//               balance. These are the ones worth refusing over.
//   'loud'    — an ON CONFLICT with an explicit conflict target. Absent,
//               Postgres raises 42P10 and the transaction rolls back, so the
//               work is simply retried. Reported for completeness; it does not
//               gate anything.

import { sql } from 'drizzle-orm';

export type FailureMode = 'silent' | 'loud' | 'performance';

export type LedgerGuard = {
  table: string;
  index: string;
  /** What a money write loses when this key is not enforcing. */
  protects: string;
  /** `performance` reports a missing lookup index without gating money writes. */
  mode: FailureMode;
};

/**
 * Every uniqueness key a money write claims through.
 *
 * Deliberately hand-written rather than derived from the drizzle schema: two of
 * these are built by the hand-applied migration lane (apps/api/migrations/,
 * CONCURRENTLY, outside a transaction) and therefore do not exist in a database
 * that only ran `bun run db:migrate`. A list generated from what the code
 * expects is exactly the point; a list generated from what the database has
 * would be vacuous.
 */
export const LEDGER_GUARDS: readonly LedgerGuard[] = Object.freeze([
  {
    table: 'credit_ledger',
    index: 'credit_ledger_idempotency_key_key',
    protects:
      'every usage debit and every grant that carries no Stripe event id — the sampler debit, the request '
      + 'settlement, an admin adjustment, a promo redemption. applyCreditAdjustment claims its ledger row '
      + 'with a targetless ON CONFLICT DO NOTHING, so without this key each of those applies again on every '
      + 'replay. MEASURED on a live control plane: three settlements of one interval under one key debited '
      + 'three times (balance 10.00 -> 9.00 -> 8.00 -> 7.00) with the key not enforcing, and once with it '
      + 'enforcing. Note that a Stripe-driven grant ALSO carries stripe_event_id and is therefore still '
      + 'deduped by the key below when this one is broken — verified by replaying a real paid checkout '
      + 'event with this key disabled: applied=false, balance unchanged. The automated debit paths have no '
      + 'such second key, which is what makes this the dangerous one.',
    mode: 'silent',
  },
  {
    table: 'credit_ledger',
    index: 'credit_ledger_stripe_event_id_key',
    protects:
      'every Stripe-driven grant and clawback, plus the legacy dedup domain that rows written by the old '
      + 'addCredits still live in. Because the claim INSERT is targetless, this key and the idempotency key '
      + 'overlap for Stripe rows — losing either one alone still leaves the other. Losing BOTH is what makes '
      + 'a redelivered purchase grant twice.',
    mode: 'silent',
  },
  {
    table: 'topup_attempts',
    index: 'topup_attempts_idem_key',
    protects: 'the off-session auto top-up claim — without it one sweep can submit the same card charge twice',
    mode: 'silent',
  },
  {
    table: 'topup_attempts',
    index: 'topup_attempts_one_inflight_idx',
    protects: 'the at-most-one-in-flight top-up per org fence',
    mode: 'silent',
  },
  {
    table: 'billing_refund_requests',
    index: 'billing_refund_requests_idem_key',
    protects: 'the admin refund claim — without it a double-submitted refund is issued twice',
    mode: 'silent',
  },
  {
    table: 'billing_request_watermarks',
    index: 'billing_request_watermarks_pkey',
    protects: 'the request-settlement receipt; the cumulative claim that makes an unknown COMMIT outcome safe to retry',
    mode: 'loud',
  },
  {
    table: 'credit_accounts',
    index: 'credit_accounts_pkey',
    protects: "the balance upsert's ON CONFLICT (org_id) target",
    mode: 'loud',
  },
  {
    table: 'billing_usage_period_org',
    index: 'billing_usage_period_org_org_id_period_start_pk',
    protects: "the org accrual upsert's ON CONFLICT (org_id, period_start) target",
    mode: 'loud',
  },
  {
    table: 'billing_usage_period_user',
    index: 'billing_usage_period_user_org_id_user_id_period_start_pk',
    protects: "the per-member accrual upsert's ON CONFLICT target",
    mode: 'loud',
  },
  {
    table: 'credit_ledger',
    index: 'credit_ledger_purchase_checkout_session_idx',
    protects: 'the legacy checkout-session compatibility probe used while event-keyed purchase grants remain in the ledger; missing it turns that narrow probe into a credit_ledger sequential scan',
    mode: 'performance',
  },
]);

export type GuardState = LedgerGuard & {
  /** The index exists in the catalogue at all. */
  present: boolean;
  /** It is being maintained on insert, i.e. it actually enforces uniqueness. */
  enforcing: boolean;
  /** It is usable by the planner. False = an interrupted build; reads are fine, repair is owed. */
  usable: boolean;
  unique: boolean;
};

export type GuardReport = {
  guards: GuardState[];
  /** Silent-failure keys that are not enforcing. Non-empty == money can move twice. */
  breached: GuardState[];
  /** A guard that needs operator repair but must not refuse a money write. */
  degraded: GuardState[];
  ok: boolean;
};

type Executor = { execute: (q: any) => Promise<any> };

/**
 * Read the real state of every guard in ONE catalogue query.
 *
 * indisready is the column that decides whether inserts maintain the index, and
 * therefore whether ON CONFLICT can use it as an arbiter. indisvalid only says
 * whether the planner may read it. Checking presence (pg_indexes) answers
 * neither question, which is the whole bug.
 */
export async function probeLedgerGuards(ex: Executor): Promise<GuardReport> {
  const rows = (await ex.execute(sql`
    SELECT c.relname   AS tbl,
           i.relname   AS idx,
           x.indisunique  AS is_unique,
           x.indisready   AS is_ready,
           x.indislive    AS is_live,
           x.indisvalid   AS is_valid
      FROM pg_index x
      JOIN pg_class i ON i.oid = x.indexrelid
      JOIN pg_class c ON c.oid = x.indrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = current_schema()
  `)) as any[];

  const byName = new Map<string, any>();
  for (const r of rows) byName.set(`${r.tbl}.${r.idx}`, r);

  const guards: GuardState[] = LEDGER_GUARDS.map((g) => {
    const r = byName.get(`${g.table}.${g.index}`);
    const present = !!r;
    // indislive false means the index is being dropped and no longer maintained.
    const enforcing = present && r.is_ready === true && r.is_live === true && r.is_unique === true;
    return {
      ...g,
      present,
      enforcing,
      usable: present && r.is_ready === true && r.is_live === true && r.is_valid === true,
      unique: present && r.is_unique === true,
    };
  });

  const breached = guards.filter((g) => g.mode === 'silent' && !g.enforcing);
  const degraded = guards.filter((g) => g.mode === 'performance'
    ? !g.usable
    : g.enforcing && !g.usable);
  return { guards, breached, degraded, ok: breached.length === 0 };
}

/** One line per problem, safe to log. Never includes a connection string. */
export function describeBreach(report: GuardReport): string[] {
  const out: string[] = [];
  for (const g of report.breached) {
    const why = !g.present
      ? 'MISSING'
      : !g.unique
        ? 'exists but is NOT UNIQUE'
        : 'exists but is NOT ENFORCING (indisready/indislive false — an interrupted CREATE INDEX '
          + 'CONCURRENTLY). CREATE ... IF NOT EXISTS SKIPS it, so it must be dropped and rebuilt — and if a '
          + 'CONSTRAINT owns it (credit_ledger_idempotency_key_key does), DROP INDEX is REFUSED: use '
          + 'ALTER TABLE <table> DROP CONSTRAINT <name>, then rebuild. Duplicates admitted meanwhile must be '
          + 'reconciled first or the rebuild fails on them.';
    out.push(`${g.table}.${g.index} ${why} — protects ${g.protects}`);
  }
  for (const g of report.degraded) {
    if (g.mode === 'performance') {
      out.push(
        `${g.table}.${g.index} is ${!g.present ? 'MISSING' : 'INVALID'} — compatibility probes may sequential-scan; `
        + 'apply apps/api/migrations/2026-09-09-credit-ledger-purchase-session-index.sql, dropping an invalid index CONCURRENTLY first. This does not gate money writes.',
      );
    } else {
      out.push(
        `${g.table}.${g.index} is enforcing but INVALID (planner cannot read it). Uniqueness still holds; `
        + 'rebuild it CONCURRENTLY to restore lookups.',
      );
    }
  }
  return out;
}
