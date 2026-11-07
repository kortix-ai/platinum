// A hedge needs a second connection. On a one-connection client it queues behind
// the read it was meant to beat and then runs that read again.
import { afterAll, afterEach, beforeEach, expect } from 'bun:test';
import { DB_READY, dbTest } from '../test/integration';
import { makeClient, url } from './client';
import { _setHedgeForTests, hedgeStats } from './readOnlyRetry';

const open: Array<{ end: (o?: any) => Promise<void> }> = [];
beforeEach(() => _setHedgeForTests({ ms: 30 }));
afterEach(() => _setHedgeForTests(null));
afterAll(async () => { if (DB_READY) await Promise.all(open.map((c) => c.end({ timeout: 1 }))); });

const slowRead = async (max: number) => {
  const c = makeClient(url, max, `platinum-cp-hedge-test-${max}-${process.pid}`);
  open.push(c.sql as any);
  const before = hedgeStats.fired;
  await c.sql`select pg_sleep(0.15)`;
  return hedgeStats.fired - before;
};

dbTest('a one-connection client sends a slow read once', async () => {
  expect(await slowRead(1)).toBe(0);
});

dbTest('a two-connection client still hedges it', async () => {
  expect(await slowRead(2)).toBe(1);
});
