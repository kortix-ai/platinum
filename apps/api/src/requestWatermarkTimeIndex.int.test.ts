import { afterAll, expect, mock } from 'bun:test';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { DB_READY, dbTest } from './test/integration';
import { url } from './db/client';

// The source builders use only cfgString/K. Pin the test to the pre-cutover
// shape so its three real reader queries need only their own isolated tables.
mock.module('./config', () => ({
  cfgString: () => '',
  K: { COMPACT_READ_FROM: 'billing.compact_read_from' },
}));
const { usagePeriod, usageWindow, usageSeries } = await import('./usageSource');

const SCHEMA = `pt_request_watermark_index_${process.pid}_${Date.now()}`;
const INDEX = 'billing_request_watermarks_native_ts';
const root = postgres(url, { max: 1, prepare: false });
const pg = postgres(url, { max: 1, prepare: false, connection: { search_path: `${SCHEMA},public` } });
const dialect = new PgDialect();

if (DB_READY) {
  await root.unsafe(`CREATE SCHEMA ${SCHEMA}`);
  await pg.unsafe(`
    CREATE TABLE billing_events (
      org_id text, sandbox_id text, user_id text, event_type text, size_class text,
      quantity bigint, unit_price_micros bigint, ts timestamptz, storage_tier text, gpu_secs bigint
    );
    CREATE TABLE billing_request_watermarks (
      id text PRIMARY KEY, org_id text NOT NULL, sandbox_id text NOT NULL, user_id text,
      ts timestamptz NOT NULL, unit_price_micros bigint NOT NULL, rows_enabled boolean NOT NULL,
      quantity bigint NOT NULL
    );
    CREATE INDEX billing_request_watermarks_org_ts ON billing_request_watermarks (org_id, ts)`);
}

function queryFor(source: ReturnType<typeof usageWindow>) {
  return dialect.sqlToQuery(sql`SELECT event_type, quantity, ts FROM ${source} usage_events ORDER BY ts`);
}

async function rows(source: ReturnType<typeof usageWindow>) {
  const q = queryFor(source);
  return pg.unsafe(q.sql, q.params as any[]) as Promise<Array<{ event_type: string; quantity: string; ts: Date }>>;
}

function hasIndex(plan: any): boolean {
  if (plan?.['Index Name'] === INDEX) return true;
  return Array.isArray(plan?.Plans) && plan.Plans.some(hasIndex);
}

afterAll(async () => {
  if (DB_READY) await root.unsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await pg.end();
  await root.end();
});

dbTest('native request receipts use the hand-built time index without changing usage reader results', async () => {
  const migration = readFileSync(
    new URL('../migrations/2026-09-16-request-watermarks-time-index.sql', import.meta.url), 'utf8');
  await pg.unsafe(migration); // concurrent hand migration: first apply
  await pg.unsafe(migration); // idempotent replay

  // A large historical native set plus raw-twin rows makes the selective day
  // materially cheaper through the partial time index, without planner GUCs.
  await pg.unsafe(`
    INSERT INTO billing_request_watermarks
      (id, org_id, sandbox_id, ts, unit_price_micros, rows_enabled, quantity)
    SELECT 'old-' || g, 'org-' || (g % 100), 'sandbox-' || g,
           '2026-01-01T00:00:00Z'::timestamptz + g * interval '1 second', 7, false, 1
      FROM generate_series(1, 20000) g;
    INSERT INTO billing_request_watermarks
      (id, org_id, sandbox_id, ts, unit_price_micros, rows_enabled, quantity)
    SELECT 'twin-' || g, 'org-' || (g % 100), 'sandbox-twin-' || g,
           '2026-01-01T00:00:00Z'::timestamptz + g * interval '1 second', 7, true, 1
      FROM generate_series(1, 20000) g;
    INSERT INTO billing_request_watermarks
      (id, org_id, sandbox_id, ts, unit_price_micros, rows_enabled, quantity)
    VALUES ('native', 'org-target', 'sandbox-target', '2026-09-15T01:00:00Z', 7, false, 9),
           ('raw-twin', 'org-target', 'sandbox-target', '2026-09-15T01:00:00Z', 7, true, 4);
    INSERT INTO billing_events
      (org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
    VALUES ('org-target', 'sandbox-target', 'sandbox.requests', 'requests', 4, 7, '2026-09-15T01:00:00Z');
    ANALYZE billing_request_watermarks`);

  const from = Date.parse('2026-09-15T00:00:00Z');
  const to = Date.parse('2026-09-16T00:00:00Z');
  for (const source of [usagePeriod('2026-09-01T00:00:00Z'), usageWindow(from, to), usageSeries(from, to, 'hour')]) {
    const result = await rows(source);
    expect(result).toHaveLength(2);
    expect(result.every(r => r.event_type === 'sandbox.requests')).toBe(true);
    expect(result.reduce((total, r) => total + Number(r.quantity), 0)).toBe(13);
  }

  // The real /metrics shape has no upper bound. Its selective lower bound uses
  // the native receipt index with ordinary planner settings.
  const unbounded = queryFor(usageWindow(from));
  const [unboundedExplain] = await pg.unsafe(`EXPLAIN (FORMAT JSON) ${unbounded.sql}`, unbounded.params as any[]) as any[];
  const unboundedPlan = typeof unboundedExplain['QUERY PLAN'] === 'string'
    ? JSON.parse(unboundedExplain['QUERY PLAN'])[0] : unboundedExplain['QUERY PLAN'][0];
  expect(hasIndex(unboundedPlan.Plan)).toBe(true);

  // Force PostgreSQL to assess the production parameter shape as a generic
  // prepared plan. The generated usageWindow SQL repeats its two bounds for
  // the raw and request arms, so coalesce those equivalent placeholders first.
  const q = queryFor(usageWindow(from, to));
  expect(q.params).toHaveLength(4);
  const prepared = q.sql.replaceAll('$3', '$1').replaceAll('$4', '$2');
  await pg.unsafe('SET plan_cache_mode = force_generic_plan');
  await pg.unsafe(`PREPARE request_watermark_usage(timestamptz, timestamptz) AS ${prepared}`);
  try {
    const [explain] = await pg.unsafe(
      "EXPLAIN (FORMAT JSON) EXECUTE request_watermark_usage('2026-09-15T00:00:00Z', '2026-09-16T00:00:00Z')") as any[];
    const plan = typeof explain['QUERY PLAN'] === 'string'
      ? JSON.parse(explain['QUERY PLAN'])[0] : explain['QUERY PLAN'][0];
    expect(hasIndex(plan.Plan)).toBe(true);
  } finally {
    await pg.unsafe('DEALLOCATE request_watermark_usage');
  }
});
