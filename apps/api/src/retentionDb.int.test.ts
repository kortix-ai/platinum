// The audit retention runs on its own connection (retentionDb.ts), never on the
// request pool: its hourly over-cap scan is 24-29 s on prod, and on a request
// connection the statements queued behind it waited for the 5 s hedge, which then
// ran the scan a second time (2026-11-09 02:07).
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { dbTest } from './test/integration';

dbTest('the retention client is its own connection, named for pg_stat_activity, and the scan on it is never re-sent', async () => {
  const { retentionDb } = await import('./retentionDb');
  const { db } = await import('./db/client');
  const r = retentionDb();
  expect(r).not.toBe(db);
  expect(retentionDb()).toBe(r);   // one client per process
  const [row] = await r.execute(sql`SELECT current_setting('application_name') AS a, pg_backend_pid() AS pid`) as any[];
  expect(row.a).toBe(`platinum-cp-retention-${process.pid}`);
  const [reqRow] = await db.execute(sql`SELECT pg_backend_pid() AS pid`) as any[];
  expect(reqRow.pid).not.toBe(row.pid);
  // One connection: makeClient turns the hedge off (a re-send queues behind the read it
  // was meant to beat). A pure read slower than the hedge window answers once.
  const { hedgeStats, _setHedgeForTests } = await import('./db/readOnlyRetry');
  _setHedgeForTests({ ms: 50 });
  try {
    await r.execute(sql`SELECT pg_sleep(0.3)`);
    expect(hedgeStats.fired).toBe(0);
    // The control: the same read on the request pool is re-sent.
    await db.execute(sql`SELECT pg_sleep(0.3)`);
    expect(hedgeStats.fired).toBe(1);
  } finally {
    _setHedgeForTests(null);
  }
});

test('the reconciler runs the audit retention on that client', () => {
  const src = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');
  expect(src).toContain('auditRetentionPass(retentionDb(), minRows, minAge, orgLimits)');
  expect(src).not.toContain('auditRetentionPass(db,');
});

test('the org growth snapshot reads on that client too, not the request pool', () => {
  // A 5-6 s scan for an org with many volumes: on a request connection the statements queued behind it
  // waited for the 5 s hedge (prod 2026-11-09, 16 GET /v1/sandboxes/:id at ~5.04 s).
  const src = readFileSync(join(import.meta.dir, 'vol', 'service.ts'), 'utf8');
  const at = src.indexOf('function readGrowthSnap');
  const body = src.slice(at, src.indexOf('\n}\n', at));
  expect(body).toContain('await retentionDb().execute(sql`');
  expect(body).not.toContain('await db.execute(');
});

test('the fast-ack reconciler reads on that client too, not the request pool', () => {
  // Prod 2026-11-09 16:40: its scan of volume_pending_blocks took 2,350 ms on a request connection, and
  // the statements pipelined behind it hit the 5 s hedge (22 Kortix GETs at 5-9.6 s).
  const src = readFileSync(join(import.meta.dir, 'vol', 'fastack.ts'), 'utf8');
  const at = src.indexOf('export async function reconcileFastAck(');
  const body = src.slice(at, src.indexOf('export async function onFlushL2Complete(', at));
  expect(body).toContain('const bg = retentionDb();');
  expect(body).toContain('const groups = await bg.execute(sql`');
  expect(body).not.toMatch(/\bdb\.(execute|select|selectDistinct)\(/);
});
