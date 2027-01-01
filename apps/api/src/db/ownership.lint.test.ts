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
import ts from 'typescript';
import * as schema from './schema';
import * as authSchema from '../auth/schema';
import { getTableName, is } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import { GLOBAL_TABLES } from './ownership';

const ROOT = join(import.meta.dir, '..');
// drizzle identifier → sql table name, for the global ones. The better-auth
// tables (bauth_member, bauth_session, bauth_invitation, …) are declared in
// auth/schema.ts, which db/schema.ts imports but does not re-export: reading
// only ./schema left every one of them invisible here, and the /v1/auth
// membership routes wrote them through `db` unnoticed (security review M7,
// api/auth.regional.int.test.ts).
const globalIdents = new Set<string>();
for (const [ident, v] of Object.entries({ ...schema, ...authSchema })) {
  if (is(v, PgTable) && GLOBAL_TABLES.has(getTableName(v) as string)) globalIdents.add(ident);
}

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
  'api/admin.ts:org_suspensions', 'api/admin.ts:templates',
  'api/billing.ts:audit_events', 'api/billing.ts:billing_customers',
  // auth/index.ts:org_tombstones is GONE on purpose: Better Auth's
  // /organization/delete is served by every control plane, a regional one
  // included, so softDeleteOrganization writes the tombstone through dbGlobal
  // (auth.betterauth.regional.int.test.ts).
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
  'api/providers.ts:cloudProviders',
  // Admin maintenance is home-region work (see RAW_ALLOWLIST): the admin
  // invite flow creating an org + owner seat. (The admin invite revoke now
  // writes through dbGlobal, inviteState.ts.)
  'api/admin.ts:bauthOrganization', 'api/admin.ts:bauthMember',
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
  // The table may be namespaced — `db.insert(schema.bauthOrganization)` is how
  // auth/index.ts names them, and a bare `(\w+)` never matched that: its
  // signup hook wrote the personal org, its owner seat and the session through
  // `db` unseen (auth.betterauth.regional.int.test.ts).
  const re = /\bdb\.(insert|update|delete)\((?:\w+\.)?(\w+)\)/g;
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

// WRITES INSIDE db.transaction() ARE WRITES THROUGH THE REGIONAL HANDLE TOO.
//
// The two tests above read `db.insert|update|delete(` and `db.execute(sql…)`.
// A transaction opened on `db` hands its callback a `tx` that is the very same
// regional connection, and every write through it reached the regional copy
// unseen: member removal, leave, role change and org create in api/auth.ts
// (42501 on us-east for all of them — api/auth.regional.int.test.ts). A global
// write inside a regional transaction is also the shape that cannot simply be
// re-pointed: if the same transaction writes a REGIONAL table, moving it to
// dbGlobal.transaction breaks the other half, so each one is a decision.
//
// What this reads: the callback of every `db.transaction(…)` (inline, or a
// same-file function passed by name), plus any same-file helper that callback
// hands its tx to (lockOwnersAndCount(tx, …), bumpBalance(tx, …)), recursively.
// It does NOT follow a tx into another module or through a higher-order
// parameter (withCardLock(orgId, fn) calling fn(tx)); those stay on the
// runtime grants (scripts/regional-grants.ts). dbGlobal.transaction is never
// read: that is the established fix (api/secrets.ts, api/templates.ts).
//
// A REGIONAL row and its GLOBAL credential in one transaction (a host or cache
// node and its api_keys row) is written with inGlobalHalf(tx, (g) => …)
// (db/global.ts): `g` is the caller's tx in one database and its own dbGlobal
// transaction, committed first, on a regional control plane. The reader does
// not flag writes through `g` — they reach the global database in both cases —
// and still flags any write through `tx` itself, inside that callback or not.
// api/cacheNodes.ts and api/cluster.ts used to sit on this list, failing closed
// on us-east (api/machineCredentials.regional.int.test.ts).
const TX_ALLOWLIST = new Set<string>([
  // Guarded: the global half runs inside this transaction only when
  // !GLOBAL_DB_IS_SEPARATE (one database); otherwise it runs in its own
  // dbGlobal.transaction right after.
  'api/secrets.ts:orgSecretVersions', 'api/secrets.ts:orgSecrets',
  // act(), the same way: the app, and the custom domains and log targets a deleted
  // one lets go of, are written through dbGlobal.transaction when GLOBAL_DB_IS_SEPARATE, and
  // through this transaction only when they are one.
  'apps/deploys.ts:apps', 'apps/deploys.ts:appCustomDomains', 'apps/deploys.ts:appLogTargets',
  // getAdminOrgId's create-on-first-boot: reached only when NO admin org row
  // exists, which a regional database (a copy of the home one) never lacks.
  'auth.ts:bauthOrganization',
  // ACCOUNT AND BILLING WORK IS HOME-REGION WORK — same policy as RAW_ALLOWLIST
  // above: ledger, balances, promotions, tiers, top-ups and the billing paired
  // config keys, each committed with its claim/lock row in one transaction.
  'autoTopup.ts:topup_attempts',
  'billingCutover.ts:app_config',
  'config.ts:appConfig', 'config.ts:app_config', 'config.ts:credit_accounts',
  'credits.ts:credit_accounts', 'credits.ts:credit_ledger',
  'tierUpgrade.ts:billing_milestone_claims', 'tierUpgrade.ts:billing_tier_grants', 'tierUpgrade.ts:org_auto_tier',
]);

type FnLike = ts.FunctionLikeDeclaration;

/** `<file>:<table>` for every global write reachable from a db.transaction callback in `src`. */
function txGlobalWrites(rel: string, src: string, idents: Set<string>, tables: Set<string>): string[] {
  const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true);
  const fns = new Map<string, FnLike[]>();
  const collect = (n: ts.Node) => {
    if (ts.isFunctionDeclaration(n) && n.name && n.body) fns.set(n.name.text, [...(fns.get(n.name.text) ?? []), n]);
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer
        && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))) {
      fns.set(n.name.text, [...(fns.get(n.name.text) ?? []), n.initializer]);
    }
    ts.forEachChild(n, collect);
  };
  collect(sf);
  const out = new Set<string>();
  const walked = new Set<string>();
  const walk = (fn: FnLike, paramIdx: number) => {
    const p = fn.parameters[paramIdx];
    if (!p || !ts.isIdentifier(p.name) || !fn.body) return;
    const key = `${fn.pos}:${paramIdx}`;
    if (walked.has(key)) return;
    walked.add(key);
    const tx = p.name.text;
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n)) {
        const e = n.expression;
        const a = n.arguments[0];
        if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === tx) {
          const m = e.name.text;
          // `tx.insert(bauthMember)` and `tx.insert(schema.bauthMember)` alike.
          const table = a && ts.isIdentifier(a) ? a.text : a && ts.isPropertyAccessExpression(a) ? a.name.text : null;
          if ((m === 'insert' || m === 'update' || m === 'delete') && table && idents.has(table)) out.add(`${rel}:${table}`);
          if (m === 'execute' && a && ts.isTaggedTemplateExpression(a)) {
            for (const w of a.template.getText(sf).matchAll(RAW_WRITE)) if (tables.has(w[1].toLowerCase())) out.add(`${rel}:${w[1].toLowerCase()}`);
          }
        }
        // The tx handed to a same-file helper: follow it under that parameter.
        if (ts.isIdentifier(e) && fns.has(e.text)) {
          n.arguments.forEach((arg, i) => {
            const inner = ts.isAsExpression(arg) ? arg.expression : arg;
            if (ts.isIdentifier(inner) && inner.text === tx) for (const g of fns.get(e.text)!) walk(g, i);
          });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(fn.body);
  };
  const find = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'transaction'
        && ts.isIdentifier(n.expression.expression) && n.expression.expression.text === 'db') {
      const cb = n.arguments[0];
      if (cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))) walk(cb, 0);
      else if (cb && ts.isIdentifier(cb)) for (const g of fns.get(cb.text) ?? []) walk(g, 0);
    }
    ts.forEachChild(n, find);
  };
  find(sf);
  return [...out];
}

test('global writes inside a db.transaction go through dbGlobal.transaction (or are on the allowlist)', () => {
  const tableNames = new Set([...GLOBAL_TABLES].map((t) => String(t).toLowerCase()));
  const found = new Set<string>();
  for (const f of files(ROOT)) {
    const src = readFileSync(f, 'utf8');
    if (!src.includes('db.transaction(')) continue;
    for (const x of txGlobalWrites(relative(ROOT, f), src, globalIdents, tableNames)) found.add(x);
  }
  const violations = [...found].filter((x) => !TX_ALLOWLIST.has(x)).sort();
  expect(violations).toEqual([]);
  const stale = [...TX_ALLOWLIST].filter((x) => !found.has(x)).sort();
  expect(stale).toEqual([]);
});

test('the transaction reader sees what the old regexes could not', () => {
  // Pins the reader itself, so a refactor of it cannot quietly go blind. The
  // first shape is api/auth.ts member removal before the fix.
  const tables = new Set(['bauth_member', 'api_keys', 'templates']);
  const idents = new Set(['bauthMember', 'apiKeys']);
  const src = `
    async function lockOwners(tx: any, org: string) { await tx.execute(sql\`UPDATE api_keys SET revoked_at = now()\`); }
    const r = await db.transaction(async (tx) => {
      await lockOwners(tx, 'o');
      await tx.delete(bauthMember).where(x);
    });
    const ok = await dbGlobal.transaction(async (gtx) => { await gtx.delete(bauthMember).where(x); });
    async function apply(t: any) { await t.execute(sql\`INSERT INTO templates (id) VALUES (1)\`); }
    await db.transaction(apply);
  `;
  expect(txGlobalWrites('f.ts', src, idents, tables).sort()).toEqual(['f.ts:api_keys', 'f.ts:bauthMember', 'f.ts:templates']);
  expect(txGlobalWrites('g.ts', 'await dbGlobal.transaction(async (tx) => { await tx.delete(bauthMember); });', idents, tables)).toEqual([]);
  // A namespaced table is the same table.
  expect(txGlobalWrites('n.ts', 'await db.transaction(async (tx) => { await tx.insert(schema.bauthMember).values(v); });', idents, tables))
    .toEqual(['n.ts:bauthMember']);
  // The sanctioned split (db/global.ts inGlobalHalf): writes through the global
  // half's own handle are not flagged, a helper handed that handle is not
  // followed as if it were the regional tx, and `tx` itself is still read
  // everywhere — including from inside the global half's callback.
  const split = `
    async function revokeKeys(g: any, id: string) { await g.update(apiKeys).set(v); }
    await db.transaction(async (tx) => {
      await tx.delete(hosts).where(x);
      await inGlobalHalf(tx, (g) => revokeKeys(g, 'h'));
      await inGlobalHalf(tx, async (g) => { await g.insert(apiKeys).values(v); });
    });
  `;
  expect(txGlobalWrites('s.ts', split, idents, tables)).toEqual([]);
  const misuse = `await db.transaction(async (tx) => { await inGlobalHalf(tx, async (g) => { await tx.update(apiKeys).set(v); }); });`;
  expect(txGlobalWrites('m.ts', misuse, idents, tables)).toEqual(['m.ts:apiKeys']);
});
