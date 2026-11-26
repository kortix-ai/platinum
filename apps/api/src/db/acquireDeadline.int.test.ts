// A request does not queue behind a stalled pool (db/acquireDeadline.ts).
// Driven against a real Postgres with a one-connection pool held by a slow
// statement, the shape of prod's replication stalls: every connection busy,
// nothing answering, new statements pipelined behind.
import { afterAll, expect } from 'bun:test';
import postgres from 'postgres';
import { dbTest } from '../test/integration';
import { url } from './client';
import { requestScope } from './backgroundStatements';
import { PoolStalledError, withAcquireDeadline } from './acquireDeadline';
import { isDatabaseUnavailableError } from '../dbErrors';

const raw = postgres(url, { max: 1, connect_timeout: 5, idle_timeout: 5 });
const sql: any = withAcquireDeadline(raw, 300);
afterAll(() => raw.end({ timeout: 2 }));
const inRequest = <T>(fn: () => Promise<T>): Promise<T> => requestScope.run(true, fn);

dbTest('while the pool answers nothing, a request statement fails at once and is never sent', async () => {
  const slow = sql`SELECT pg_sleep(1.2) AS slow`.then(() => 'slow');
  await Bun.sleep(20);
  // Waiting for the pool's one connection: never sent, so failed at the deadline.
  const behind = inRequest(async () => sql`SELECT 1 AS behind`).catch((e) => e);
  await Bun.sleep(400);
  const t0 = Date.now();
  const err = await inRequest(async () => sql`SELECT 2 AS shed`).catch((e) => e);
  expect(err).toBeInstanceOf(PoolStalledError);
  expect(err.code).toBe('53300');
  // apiOnError answers this class 503 with Retry-After.
  expect(isDatabaseUnavailableError(err)).toBe(true);
  expect(Date.now() - t0).toBeLessThan(100);
  // A transaction is refused the same way, its body never run.
  let ran = false;
  await expect(inRequest(() => sql.begin(async () => { ran = true; }))).rejects.toBeInstanceOf(PoolStalledError);
  expect(ran).toBe(false);
  expect(await slow).toBe('slow');
  expect(await behind).toBeInstanceOf(PoolStalledError);
  // Answering again: requests go through.
  expect((await inRequest(async () => sql`SELECT 3 AS after`))[0].after).toBe(3);
});

dbTest('a request transaction already sent behind a busy connection is left to finish; background work is never refused', async () => {
  // The driver pipelines BEGIN behind the busy connection's statement: it is
  // sent, may run yet, and so is not failed.
  const slow = sql`SELECT pg_sleep(0.6)`.then(() => 0);
  await Bun.sleep(20);
  let ran = false;
  await inRequest(() => sql.begin(async (tx: any) => { ran = true; await tx`SELECT 1`; }));
  expect(ran).toBe(true);
  await slow;
  // Background work is never refused or cut short.
  expect((await sql`SELECT pg_sleep(0.5), 4 AS bg`)[0].bg).toBe(4);
});
