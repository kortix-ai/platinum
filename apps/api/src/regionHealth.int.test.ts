// Region health gauges: the shape a scraper sees, against a real database.
// On a single-database deployment (CI, dev) the replication gauges are absent
// and the outbox gauges read the local table; the lines must still be valid
// Prometheus text and never throw.
import { expect } from 'bun:test';
import { dbTest } from './test/integration';
import { sql } from 'drizzle-orm';
import { regionHealthLines, regionHealth, OUTBOX_HEALTH_SQL } from './regionHealth';
import { GLOBAL_DB_IS_SEPARATE } from './db/global';
import { db } from './db/client';
import { createReplicationHealthReader } from './replicationHealth';

dbTest('region health lines parse and carry the outbox gauges', async () => {
  const lines = await regionHealthLines();
  const samples = lines.filter((l) => l && !l.startsWith('#'));
  for (const l of samples) expect(l).toMatch(/^[a-z_]+(\{[^}]*\})? -?\d+$/);
  const names = samples.map((l) => l.split(/[{ ]/)[0]);
  expect(names).toEqual(expect.arrayContaining([
    'platinum_region_info',
    'platinum_settlement_outbox_pending',
    'platinum_settlement_outbox_oldest_pending_age_s',
    'platinum_settlement_outbox_failing',
  ]));
  expect(names.includes('platinum_global_replication_lag_bytes')).toBe(GLOBAL_DB_IS_SEPARATE);
  const h = await regionHealth();
  expect(h.outboxPending).toBeGreaterThanOrEqual(0);
  expect(h.outboxFailing).toBeLessThanOrEqual(h.outboxPending);
});

dbTest('replication catalogue query works on supported PostgreSQL, including no subscription', async () => {
  const read = createReplicationHealthReader({ regional: (q) => db.execute(q), global: (q) => db.execute(q) });
  const h = await read();
  // -1 would hide a catalogue/permission/SQL compatibility failure as unknown.
  expect(h.replicationSubscriptionCount).toBeGreaterThanOrEqual(0);
  if (h.replicationSubscriptionCount === 0) {
    expect(h.replicationHealthy).toBe(0);
    expect(h.replicationPositionKnown).toBe(0);
    expect(h.replicationLagBytes).toBe(-1);
  }
});

dbTest('the outbox gauges read only pending rows, through the pending index', async () => {
  // Shipped rows are retained for weeks, so prod's outbox is millions of rows
  // with a handful pending. Counting them with FILTER scanned the whole table on
  // every scrape and hit the 30 s statement_timeout.
  const tag = `rh-int-${Date.now()}`;
  try {
    await db.execute(sql`
      INSERT INTO billing_settlement_outbox (key, kind, target, org_id, period_start, micros, created_at, shipped_at)
      SELECT ${tag} || ':s:' || g, 'sampler', 'org', ${tag}, now(), 1, now() - interval '2 days', now() - interval '1 day'
        FROM generate_series(1, 20000) g`);
    await db.execute(sql`
      INSERT INTO billing_settlement_outbox (key, kind, target, org_id, period_start, micros, created_at, attempts)
      VALUES (${tag + ':p:1'}, 'sampler', 'org', ${tag}, now(), 1, now() - interval '300 seconds', 2),
             (${tag + ':p:2'}, 'sampler', 'org', ${tag}, now(), 1, now(), 0)`);
    await db.execute(sql`ANALYZE billing_settlement_outbox`);

    const plan = (await db.execute(sql`EXPLAIN ${OUTBOX_HEALTH_SQL}`) as any[]).map((r) => r['QUERY PLAN']).join('\n');
    expect(plan).toContain('billing_settlement_outbox_pending_idx');
    expect(plan).not.toContain('Seq Scan');

    const [row] = await db.execute(OUTBOX_HEALTH_SQL) as any[];
    expect(row.pending).toBeGreaterThanOrEqual(2);
    expect(row.failing).toBeGreaterThanOrEqual(1);
    // The shipped rows are older than either pending row and must not set the age.
    expect(row.oldest_age_s).toBeLessThan(86_400);
  } finally {
    await db.execute(sql`DELETE FROM billing_settlement_outbox WHERE org_id = ${tag}`);
  }
});
