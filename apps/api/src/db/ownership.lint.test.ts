// GLOBAL TABLES ARE WRITTEN THROUGH dbGlobal — a static check with a shrinking allowlist.
//
// db/ownership.ts says which tables are copies on a regional database. A
// regional control plane that writes one of them through `db` hits a REVOKEd
// grant at runtime (scripts/regional-grants.ts). This test catches it at
// review time instead: every `db.insert|update|delete(<globalTable>)` in a
// non-test source file must be `dbGlobal.…`, except the sites listed below,
// which are the billing settlement paths still being split (they write
// regional and global tables in one transaction and move in their own PR).
// Adding to the allowlist is a design decision; removing from it is progress.
import { test, expect } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import * as schema from './schema';
import { getTableName, is } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import { GLOBAL_TABLES } from './ownership';

const ROOT = join(import.meta.dir, '..');
// drizzle identifier → sql table name, for the global ones
const globalIdents = new Set<string>();
for (const [ident, v] of Object.entries(schema)) if (is(v, PgTable) && GLOBAL_TABLES.has(getTableName(v) as string)) globalIdents.add(ident);

// Raw-SQL sites that still write a global table through `db`. Each one runs
// ONLY in the home region today (billing account work and admin maintenance
// are home-gated, db/ownership.ts) — but they are listed, not invisible, so a
// route that starts serving them elsewhere trips this test rather than a
// production 500.
const RAW_ALLOWLIST = new Set<string>([
  // ACCOUNT AND BILLING WORK IS HOME-REGION WORK. Every site below writes a
  // global table with raw SQL through `db`, which is correct exactly as long as
  // it only ever runs where `db` IS the global database: the billing routes,
  // the account jobs (leader-gated to the home region, billing.ts) and the
  // admin maintenance routes. A regional control plane that starts serving one
  // of these gets "permission denied for table …" at runtime, so the rule is
  // enforced twice — by this list, and by the grants on the regional role
  // (scripts/regional-grants.ts).
  'api/admin.ts:bauth_organization', 'api/admin.ts:org_suspensions', 'api/admin.ts:templates',
  'api/billing.ts:audit_events', 'api/billing.ts:billing_customers',
  'api/promotionsAdmin.ts:billing_promotions',
  'auth/index.ts:org_tombstones',
  'autoTopup.ts:billing_notifications', 'autoTopup.ts:topup_attempts',
  'billingInvoices.ts:billing_invoices', 'billingInvoices.ts:topup_attempts',
  'billingNotify.ts:billing_notifications',
  'billingOrders.ts:audit_events', 'billingOrders.ts:billing_orders', 'billingOrders.ts:billing_refund_requests',
  'credits.ts:credit_accounts',
  'paymentMethods.ts:billing_payment_methods',
  'payments.ts:billing_refund_requests',
  'spendLimits.ts:app_config', 'spendLimits.ts:credit_accounts',
  'userSpendLimits.ts:user_spend_limits',
]);

const ALLOWLIST = new Set<string>([
  // settlement + money paths: regional and global writes in one transaction today (split in the billing PR)
  'api/hosts.ts:orgSecrets',
  'api/auth.ts:apiKeys',
  'api/apps.ts:apps', 'apps/rollout.ts:apps', 'api/providers.ts:cloudProviders',
  // config.ts:appConfig is GONE from this list on purpose: setConfig,
  // editConfigDoc and resetConfig now write through dbGlobal, so a regional
  // control plane can edit a flag, a limit or the region map. What is left on
  // `db` there is the two billing paired keys, whose transaction also closes
  // REGIONAL billing segments — refuseCrossRegionPairedEdit() keeps that path
  // in the home region, where the two databases are the same one.
]);

// Raw SQL reaches the same tables the drizzle helpers do, and the regex above
// cannot see it: `db.execute(sql`UPDATE templates …`)` is a write to a GLOBAL
// table through the REGIONAL handle, and on a regional control plane it fails
// with "permission denied for table templates" at runtime. Found exactly that
// way on us-east: a template build streamed its logs into a 500 loop.
const RAW_WRITE = /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:"?public"?\.)?"?([a-z_][a-z0-9_]*)"?/gi;
/** Statements inside a db.execute(sql`…`) / sql`…` that write a global table. */
function rawGlobalWrites(src: string, globalTables: Set<string>): string[] {
  const out: string[] = [];
  // Only consider text that follows a REGIONAL handle: `db.execute(`, `db.`,
  // or a bare sql`` passed to db — dbGlobal/sqlGlobal/tx are fine.
  for (const m of src.matchAll(/\bdb\.execute\(\s*sql`([\s\S]*?)`\s*\)/g)) {
    for (const w of m[1].matchAll(RAW_WRITE)) {
      if (globalTables.has(w[1].toLowerCase())) out.push(w[1].toLowerCase());
    }
  }
  return out;
}

function* files(dir: string): Generator<string> {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) { if (e !== 'test') yield* files(p); continue; }
    if (p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.endsWith('.d.ts')) yield p;
  }
}

test('raw SQL writes to a global table go through dbGlobal too', () => {
  const tableNames = new Set([...GLOBAL_TABLES].map((t) => String(t).toLowerCase()));
  const found = new Set<string>();
  for (const f of files(ROOT)) {
    const src = readFileSync(f, 'utf8');
    for (const t of rawGlobalWrites(src, tableNames)) found.add(`${relative(ROOT, f)}:${t}`);
  }
  const violations = [...found].filter((x) => !RAW_ALLOWLIST.has(x)).sort();
  expect(violations).toEqual([]);
  const stale = [...RAW_ALLOWLIST].filter((x) => !found.has(x)).sort();
  expect(stale).toEqual([]);
});

test('every direct db.insert/update/delete on a global table goes through dbGlobal (or is on the allowlist)', () => {
  const re = /\bdb\.(insert|update|delete)\((\w+)\)/g;
  const found = new Set<string>();
  for (const f of files(ROOT)) {
    const src = readFileSync(f, 'utf8');
    for (const m of src.matchAll(re)) if (globalIdents.has(m[2])) found.add(`${relative(ROOT, f)}:${m[2]}`);
  }
  const violations = [...found].filter((x) => !ALLOWLIST.has(x)).sort();
  expect(violations).toEqual([]);
  const stale = [...ALLOWLIST].filter((x) => !found.has(x)).sort();
  // A site that no longer writes through db has moved — drop it from the list.
  expect(stale).toEqual([]);
});
