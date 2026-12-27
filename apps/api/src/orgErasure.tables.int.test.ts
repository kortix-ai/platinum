// The erasure of an org (orgErasure.ts) forgets no table.
//
// Every table with the id of an org or of an app in a column (the sign-in tables
// call the org's reference_id) is one of these:
//   counted by the job, in the database that owns the table: an org is marked
//     erased only when every count is 0;
//   tied to such a table by a key that every row has, in the same database. Not
//     across two: the home region's deletes reach another region without their
//     cascades;
//   kept, and named below with the reason.
// So a new table fails here until it is one of them.
//
// Run: `bun test src/orgErasure.tables.int.test.ts` (Postgres 16, the CI migration recipe)
import { expect } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { GLOBAL_TABLES } from './db/ownership';
import { GLOBAL_KINDS, REGIONAL_KINDS } from './orgErasure';
import { dbTest, intPg } from './test/integration';

const pg = intPg(1);

/** What stays, by reason. orgErasure.ts says more: WHAT IS KEPT, WHAT IT CANNOT ERASE. */
const KEPT: Record<string, string> = {
  'that the org was there, was suspended, was erased': 'org_erasures org_suspensions org_tombstones',
  'the audit log, under its own retention': 'audit_events',
  'money and metering': `
    billing_customers billing_events billing_invoices billing_milestone_claims billing_notifications billing_orders
    billing_payment_methods billing_promotion_redemptions billing_refund_requests billing_request_journal
    billing_request_watermarks billing_settlement_claims billing_settlement_outbox billing_tier_grants
    billing_usage_export_gaps billing_usage_export_rollup billing_usage_invoices billing_usage_outbox
    billing_usage_period_org billing_usage_period_user billing_usage_region_reports billing_usage_segments
    credit_accounts credit_ledger inference_requests org_auto_tier org_internal_costs referral_earnings
    referral_payouts referrals sandbox_billing_watermark sandbox_egress_hourly sandbox_scratch_disks topup_attempts
    user_spend_limits volume_billing_events volume_billing_intervals volume_billing_usage worker_storage_usage`,
  'ids, states and counters, no content': `
    admin_inference_hourly admin_usage_hourly capacity_samples regional_create_generations runner_trace_spans
    runner_webhook_deliveries sandbox_deletions`,
  'goes with its volume, deleted by the region that has the volume': 'volume_directory',
  'ids and sizes of retired volume engines: nothing writes them any more': `
    juicefs_filesystem_recovery_resource_obligations juicefs_git_merges juicefs_git_projects
    juicefs_git_usage_evidence_outbox juicefs_git_usage_evidence_samples juicefs_git_usage_evidence_watermarks
    juicefs_volume_operations juicefs_volume_rate_events local_volume_quota_reservations
    shared_volume_quota_reservations`,
};

/** Counted, and cleared of what is the org's, but the row stays. So what hangs on it stays too. */
const ROW_STAYS = ['bauth_organization', 'bauth_session'];

const ownerOf = (table: string) => (GLOBAL_TABLES.has(table) ? 'global' : 'regional');

dbTest('every table with the id of an org or an app is erased with the org, or named here as kept', async () => {
  const named = (await pg`
    SELECT DISTINCT c.relname AS name FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition
       AND a.attname ~ '(^|_)(org|organization|reference|app)_id$' ORDER BY 1`).map((r) => r.name as string);
  // The keys that hold for every row, and whose row goes with the one it names or has to go before it.
  const keys = await pg`
    SELECT k.conrelid::regclass::text AS child, k.confrelid::regclass::text AS parent FROM pg_constraint k
     WHERE k.contype = 'f' AND k.confdeltype NOT IN ('n', 'd')
       AND NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey) AND NOT a.attnotnull)`;

  const erased = new Set<string>();
  for (const [owner, kinds] of [['global', GLOBAL_KINDS], ['regional', REGIONAL_KINDS]] as const) {
    for (const k of kinds) {
      const table = /\bFROM (\w+)/.exec(new PgDialect().sqlToQuery(k.count('org')).sql)![1]!;
      if (ownerOf(table) === owner) erased.add(table);
    }
  }
  for (let before = -1; before !== erased.size;) {
    before = erased.size;
    for (const { child, parent } of keys) {
      if (erased.has(parent) && !ROW_STAYS.includes(parent) && ownerOf(child) === ownerOf(parent)) erased.add(child);
    }
  }

  const kept = Object.values(KEPT).flatMap((tables) => tables.trim().split(/\s+/));
  expect(named.length).toBeGreaterThan(100);
  expect(named.filter((t) => !erased.has(t) && !kept.includes(t)), 'neither counted in orgErasure.ts nor named in KEPT').toEqual([]);
  expect(kept.filter((t, i) => !named.includes(t) || erased.has(t) || kept.indexOf(t) !== i), 'named in KEPT, but erased, twice, or no such table').toEqual([]);
});
