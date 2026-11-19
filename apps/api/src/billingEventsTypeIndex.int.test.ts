// GET /v1/billing/events?event_type=<a type the org has few of> reads that
// type's rows through billing_events_org_type_ts_idx, not the org's every
// event off the heap.
//
// PROD 2026-11-04 (read-only, org …9SXKPT, 1.6 M events, 1.39 M sandbox.uptime):
// with only bill_org_ts_idx (org_id, ts) the first page of sandbox.egress took
// 11.2 s, template.build 12.2 s, sandbox.requests 28.9 s and sandbox.snapshot
// 44.6 s (a 503 at the 30 s statement timeout); the org polled the feed 79
// times in 6 h (p50 5.0 s, p90 14 s).
//
// Real Postgres, the feed's own statement (billingEventsQuery) as a generic
// plan of a prepared statement (prod prepares its statements), the migration
// file itself.

import { expect, beforeAll, afterAll, test } from 'bun:test';
import type postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';
import { billingEventsQuery, decodeEventCursor, eventTypeFilter, listBillingEvents, TYPE_INDEX_EXCLUDES } from './billingEvents';

const MIGRATION = readFileSync(join(import.meta.dir, '../migrations/2026-11-05-billing-events-org-type-ts-index.sql'), 'utf8');
const dialect = new PgDialect();

// The planner uses a partial index only when it can prove the query implies the
// index predicate, so the feed states it verbatim, as a literal.
test('a type filter states the index predicate verbatim', () => {
  expect(MIGRATION).toContain("to_regclass('billing_events_org_type_ts_idx')");
  expect(MIGRATION).toContain(
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS billing_events_org_type_ts_idx\n    ON billing_events (org_id, event_type, ts, id)\n WHERE ${TYPE_INDEX_EXCLUDES};`);
  expect(dialect.sqlToQuery(eventTypeFilter('sandbox.snapshot')).sql).toBe(`AND be.event_type = $1 AND be.${TYPE_INDEX_EXCLUDES}`);
  expect(dialect.sqlToQuery(eventTypeFilter('inference.tokens')).sql).toBe(`AND be.event_type = 'inference.tokens'`);
  expect(dialect.sqlToQuery(eventTypeFilter(undefined)).sql).toBe('');
});

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', OTHER = '';
const UPTIME = 60_000, EGRESS = 2_000, SNAPSHOT = 7, REQUESTS = 40, INFERENCE = 3_000;

type Node = Record<string, any>;
const nodesOf = (plan: Node): Node[] => { const out: Node[] = []; (function walk(n: Node) { out.push(n); (n.Plans ?? []).forEach(walk); })(plan); return out; };

/** The feed's plan as a generic plan of a prepared statement. */
async function genericPlan(eventType: string, analyze = false): Promise<Node> {
  const q = dialect.sqlToQuery(billingEventsQuery(ORG, { eventType, limit: 100, after: null }));
  const args = q.params.map((p) => (typeof p === 'number' ? String(p) : `'${String(p).replace(/'/g, "''")}'`)).join(', ');
  await pg!.unsafe('SET plan_cache_mode = force_generic_plan');
  await pg!.unsafe(`PREPARE be_type_plan AS ${q.sql}`);
  try {
    const [row] = await pg!.unsafe(`EXPLAIN (${analyze ? 'ANALYZE, BUFFERS, ' : ''}FORMAT JSON) EXECUTE be_type_plan${args ? `(${args})` : ''}`) as any[];
    return row['QUERY PLAN'][0].Plan;
  } finally {
    await pg!.unsafe('DEALLOCATE be_type_plan');
    await pg!.unsafe('RESET plan_cache_mode');
  }
}
const indexesOf = (plan: Node) => nodesOf(plan).map((n) => n['Index Name']).filter(Boolean) as string[];

beforeAll(async () => {
  if (!DB_READY) return;
  // One connection: the plan_cache_mode SET and the PREPARE must share it.
  pg = intPg(1);
  // CI applies the hand lane before the suite. A local DB may not have it yet:
  // apply the real file (and the inference index's), one statement at a time.
  const files = ['2026-10-22-billing-events-usage-read-indexes.sql', '2026-11-05-billing-events-org-type-ts-index.sql']
    .map((f) => readFileSync(join(import.meta.dir, '../migrations', f), 'utf8'));
  for (const file of files) {
    for (const stmt of file.replace(/^--.*$/gm, '').replace(/\\gexec/g, ';').split(';').map((s) => s.trim()).filter(Boolean)) {
      const rows = await pg.unsafe(stmt) as any[];
      for (const r of rows) if (typeof r?.format === 'string') await pg.unsafe(r.format);
    }
  }
  ORG = await makeOrg(pg);
  OTHER = await makeOrg(pg);
  // The prod shape: the org's few rare events interleaved in time with a wall
  // of uptime, and another org's events in between.
  await pg`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
           SELECT ${ORG} || '_u' || g, ${ORG}, 'sbx_beti', 'sandbox.uptime', 'cpu', 60, 1, now() - interval '1 hour' - g * interval '1 second'
             FROM generate_series(1, ${UPTIME}) g`;
  await pg`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
           SELECT ${OTHER} || '_u' || g, ${OTHER}, 'sbx_beti_o', 'sandbox.uptime', 'cpu', 60, 1, now() - interval '1 hour' - g * interval '1 second'
             FROM generate_series(1, ${UPTIME / 2}) g`;
  for (const [type, n, size] of [['sandbox.egress', EGRESS, 'egress_bytes'], ['sandbox.snapshot', SNAPSHOT, 'snapshot'],
    ['sandbox.requests', REQUESTS, 'requests'], ['inference.tokens', INFERENCE, 'input']] as const) {
    await pg`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
             SELECT ${ORG} || '_' || ${type} || g, ${ORG}, 'sbx_beti', ${type}, ${size}, 1, 1,
                    now() - interval '1 hour' - (g * ${Math.floor(UPTIME / n)}) * interval '1 second'
               FROM generate_series(1, ${n}) g`;
  }
  await pg`ANALYZE billing_events`;
}, 120_000);

afterAll(async () => {
  if (!pg) return;
  for (const o of [ORG, OTHER]) {
    await pg`DELETE FROM billing_events WHERE org_id = ${o}`;
    await cleanupOrg(pg, o);
  }
  await pg.end();
});

dbTest('a rare type is read through billing_events_org_type_ts_idx', async () => {
  for (const type of ['sandbox.snapshot', 'sandbox.requests', 'sandbox.egress']) {
    const plan = await genericPlan(type);
    expect(indexesOf(plan), `${type}: ${JSON.stringify(indexesOf(plan))}`).toContain('billing_events_org_type_ts_idx');
  }
  // What the read costs: the org's 60k uptime rows are never touched.
  const run = await genericPlan('sandbox.snapshot', true);
  const read = (run['Shared Hit Blocks'] ?? 0) + (run['Shared Read Blocks'] ?? 0);
  expect(read, `buffers ${read}`).toBeLessThan(100);
}, 60_000);

dbTest('inference.tokens is read through its own index', async () => {
  expect(indexesOf(await genericPlan('inference.tokens'))).toContain('billing_events_inference_org_ts_idx');
}, 60_000);

dbTest('the feed returns exactly the type asked for, every page in (ts, id) order', async () => {
  for (const [type, n] of [['sandbox.snapshot', SNAPSHOT], ['sandbox.requests', REQUESTS], ['inference.tokens', INFERENCE], ['sandbox.egress', EGRESS]] as const) {
    const seen: string[] = [];
    const order: Array<[string, string]> = [];
    let after = null as ReturnType<typeof decodeEventCursor>;
    for (let i = 0; i < 100; i++) {
      const r = await listBillingEvents(ORG, { eventType: type, limit: 200, after });
      for (const e of r.events) { expect(e.event_type).toBe(type); seen.push(e.id); order.push([e.ts, e.id]); }
      if (!r.next_cursor) break;
      after = decodeEventCursor(r.next_cursor);
    }
    expect(seen.length, type).toBe(n);
    expect(new Set(seen).size).toBe(n);
    const sorted = [...order].sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0));
    expect(order).toEqual(sorted);
  }
}, 120_000);
