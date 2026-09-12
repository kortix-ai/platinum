// Unit tests for the migration index lint. Inline fixtures only: no filesystem,
// no DB, and importing the module must not run its CLI half.
import { test, expect } from 'bun:test';
import { lintMigrations, HOT_TABLES, GRANDFATHERED } from './lint-migrations';

const D = (name: string, sql: string) => ({ path: `apps/api/drizzle/migrations/${name}`, sql });
const H = (name: string, sql: string) => ({ path: `apps/api/migrations/${name}`, sql });

test('R1: non-concurrent index on a hot table not created in the same file', () => {
  const p = lintMigrations([
    D('0021_x.sql', 'CREATE INDEX IF NOT EXISTS "bill_user_ts_idx" ON "billing_events" USING btree ("user_id","ts");'),
  ]);
  expect(p.length).toBe(1);
  expect(p[0].rule).toBe('R1');
  expect(p[0].line).toBe(1);
  expect(p[0].message).toContain('billing_events');
  expect(p[0].message).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS');
});

test('R1 exemption: the table is CREATEd in the same file', () => {
  const p = lintMigrations([
    D(
      '0021_x.sql',
      'CREATE TABLE IF NOT EXISTS "credit_ledger" (\n  "id" text PRIMARY KEY\n);--> statement-breakpoint\n' +
        'CREATE INDEX IF NOT EXISTS "credit_ledger_org_time_idx" ON "credit_ledger" USING btree ("org_id");',
    ),
  ]);
  expect(p).toEqual([]);
});

test('cold table is never flagged', () => {
  const p = lintMigrations([
    D('0021_x.sql', 'CREATE INDEX IF NOT EXISTS "templates_region_idx" ON "templates" USING btree ("region");'),
  ]);
  expect(p).toEqual([]);
});

test('R2: CONCURRENTLY in the transactional dir is rejected (would fail 25001)', () => {
  const p = lintMigrations([
    D('0021_x.sql', 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "templates_region_idx" ON "templates" ("region");'),
  ]);
  expect(p.length).toBe(1);
  expect(p[0].rule).toBe('R2');
  expect(p[0].message).toContain('25001');
});

test('R3: plain CREATE INDEX on a hot table in the hand dir', () => {
  const p = lintMigrations([H('2026-08-01-x.sql', 'CREATE INDEX IF NOT EXISTS bill_x_idx ON billing_events (org_id);')]);
  expect(p.length).toBe(1);
  expect(p[0].rule).toBe('R3');
});

test('R3 satisfied: CONCURRENTLY in the hand dir, with ON on the next line', () => {
  const p = lintMigrations([
    H('2026-08-01-x.sql', 'CREATE INDEX CONCURRENTLY IF NOT EXISTS bill_x_idx\n  ON billing_events (org_id, ts);'),
  ]);
  expect(p).toEqual([]);
});

test('comments never trip a rule (prose mentioning CONCURRENTLY / CREATE INDEX)', () => {
  const p = lintMigrations([
    H(
      '2026-08-01-x.sql',
      '-- CREATE INDEX ON billing_events without CONCURRENTLY would block writers.\n' +
        '/* CREATE INDEX IF NOT EXISTS nope ON billing_events (x); */\n' +
        'CREATE INDEX CONCURRENTLY IF NOT EXISTS bill_x_idx ON billing_events (org_id);',
    ),
  ]);
  expect(p).toEqual([]);
});

test('grandfathered filenames are skipped even with the offending shape', () => {
  const sql = 'CREATE INDEX IF NOT EXISTS "bill_user_ts_idx" ON "billing_events" USING btree ("user_id","ts");';
  expect(lintMigrations([D('0010_per_user_spend_limits.sql', sql)])).toEqual([]);
  expect(lintMigrations([D('0021_new.sql', sql)]).length).toBe(1);
});

test('reported line number points at the offending statement', () => {
  const p = lintMigrations([
    D('0021_x.sql', 'ALTER TABLE "sandboxes" ADD COLUMN "x" text;\n\nCREATE INDEX "sbx_x_idx" ON "sandboxes" ("x");'),
  ]);
  expect(p.length).toBe(1);
  expect(p[0].line).toBe(3);
});

test('the HOT list and the grandfather list stay explicit', () => {
  expect(HOT_TABLES.has('billing_events')).toBe(true);
  // One upsert per settled request stream per flush tick. It was absent, so a
  // plain CREATE INDEX on it in the transactional dir passed this lint and
  // would have taken a SHARE lock on the receipt table for the whole deploy.
  expect(HOT_TABLES.has('billing_request_watermarks')).toBe(true);
  expect(HOT_TABLES.has('templates')).toBe(false);
  expect(GRANDFATHERED.has('0000_baseline.sql')).toBe(true);
});

test('R1: the request-receipt table is covered', () => {
  const p = lintMigrations([
    D('0021_receipt_ts.sql', 'CREATE INDEX x ON billing_request_watermarks(ts);'),
  ]);
  expect(p.length).toBe(1);
  expect(p[0].rule).toBe('R1');
  expect(p[0].message).toContain('billing_request_watermarks');
});

test('importing the module does not exit the process (CLI is import.meta.main-guarded)', () => {
  // Reaching this line at all proves it: a bare CLI would have run at import.
  expect(typeof lintMigrations).toBe('function');
});
