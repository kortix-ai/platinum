// Region health gauges: the shape a scraper sees, against a real database.
// On a single-database deployment (CI, dev) the replication gauges are absent
// and the outbox gauges read the local table; the lines must still be valid
// Prometheus text and never throw.
import { expect } from 'bun:test';
import { dbTest } from './test/integration';
import { regionHealthLines, regionHealth } from './regionHealth';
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
