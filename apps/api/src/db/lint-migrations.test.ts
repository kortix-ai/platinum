// Unit tests for the migration index lint. Inline fixtures only: no filesystem,
// no DB, and importing the module must not run its CLI half.
import { test, expect } from 'bun:test';
import { lintMigrations, GRANDFATHERED } from './lint-migrations';

const D = (name: string, sql: string) => ({ path: `apps/api/drizzle/migrations/${name}`, sql });
const H = (name: string, sql: string) => ({ path: `apps/api/migrations/${name}`, sql });

test('R1: non-concurrent index on an existing table not created in the same file', () => {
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

test('R1: every existing table, not a hand-kept list (volume_commits was missing from it)', () => {
  for (const table of ['templates', 'volume_commits', 'volume_mounts', 'some_table_added_next_year']) {
    const p = lintMigrations([D('0300_x.sql', `CREATE INDEX IF NOT EXISTS "x_idx" ON "${table}" USING btree ("a");`)]);
    expect(p.map((x) => x.rule)).toEqual(['R1']);
    expect(p[0].message).toContain(table);
  }
});

test('R1: an unnamed index and a schema-qualified table are still index builds', () => {
  expect(lintMigrations([D('0300_x.sql', 'CREATE INDEX ON public.volume_commits (created_at);')]).map((x) => x.rule))
    .toEqual(['R1']);
  expect(lintMigrations([D('0300_x.sql', 'CREATE UNIQUE INDEX "u" ON "public"."volumes" ("name");')]).map((x) => x.rule))
    .toEqual(['R1']);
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

const CLEANUP = "SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)\n  FROM pg_index i WHERE i.indexrelid = to_regclass('bill_x_idx') AND NOT i.indisvalid\n\\gexec\n";

test('R4: CONCURRENTLY with no invalid-index cleanup', () => {
  const p = lintMigrations([
    H('2026-11-01-x.sql', 'CREATE INDEX CONCURRENTLY IF NOT EXISTS bill_x_idx\n  ON billing_events (org_id, ts);'),
  ]);
  expect(p.map((x) => x.rule)).toEqual(['R4']);
  expect(p[0].message).toContain('INVALID');
  expect(p[0].message).toContain('indisvalid');
});

test('R4: a cleanup for a DIFFERENT index does not count', () => {
  const other = CLEANUP.replace('bill_x_idx', 'some_other_idx');
  const p = lintMigrations([H('2026-11-01-x.sql', other + 'CREATE INDEX CONCURRENTLY IF NOT EXISTS bill_x_idx ON billing_events (org_id);')]);
  expect(p.map((x) => x.rule)).toEqual(['R4']);
});

test('R4: a cleanup that only lives in a comment does not count', () => {
  const commented = CLEANUP.split('\n').map((l) => '-- ' + l).join('\n');
  const p = lintMigrations([H('2026-11-01-x.sql', commented + '\nCREATE INDEX CONCURRENTLY IF NOT EXISTS bill_x_idx ON billing_events (org_id);')]);
  expect(p.map((x) => x.rule)).toEqual(['R4']);
});

test('R3+R4 satisfied: CONCURRENTLY in the hand dir after its cleanup, with ON on the next line', () => {
  const p = lintMigrations([
    H('2026-11-01-x.sql', CLEANUP + 'CREATE INDEX CONCURRENTLY IF NOT EXISTS bill_x_idx\n  ON billing_events (org_id, ts);'),
  ]);
  expect(p).toEqual([]);
});

test('R5: ADD UNIQUE / PRIMARY KEY on an existing table builds an index under ACCESS EXCLUSIVE', () => {
  expect(lintMigrations([D('0300_x.sql', 'ALTER TABLE "volumes" ADD CONSTRAINT "volumes_name_unique" UNIQUE("org_id","name");')])
    .map((x) => x.rule)).toEqual(['R5']);
  expect(lintMigrations([H('2026-11-01-x.sql', 'ALTER TABLE volumes ADD PRIMARY KEY (id);')]).map((x) => x.rule)).toEqual(['R5']);
  // USING INDEX attaches an index already built CONCURRENTLY: no build, no lock held for one.
  expect(lintMigrations([H('2026-11-01-x.sql', 'ALTER TABLE volumes ADD CONSTRAINT volumes_name_unique UNIQUE USING INDEX volumes_name_uniq;')]))
    .toEqual([]);
  // Born in the same file: drizzle-kit emits exactly this for a new table.
  expect(lintMigrations([D('0300_x.sql', 'CREATE TABLE "t" ("id" text);--> statement-breakpoint\nALTER TABLE "t" ADD CONSTRAINT "t_id_unique" UNIQUE("id");')]))
    .toEqual([]);
});

test('comments never trip a rule (prose mentioning CONCURRENTLY / CREATE INDEX)', () => {
  const p = lintMigrations([
    H(
      '2026-08-01-x.sql',
      '-- CREATE INDEX ON billing_events without CONCURRENTLY would block writers.\n' +
        '/* CREATE INDEX IF NOT EXISTS nope ON billing_events (x); */\n' +
        CLEANUP +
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

test('the grandfather list stays explicit and names only merged files', () => {
  expect(GRANDFATHERED.has('0000_baseline.sql')).toBe(true);
  expect(GRANDFATHERED.has('2026-10-27-volume-commits-index-pending.sql')).toBe(true);
  // The rebuild that followed carries its own cleanup, so it was never grandfathered.
  expect(GRANDFATHERED.has('2026-10-28-volume-commits-index-pending-rebuild.sql')).toBe(false);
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
