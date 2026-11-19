// The read-only retry against a REAL Postgres, with real drizzle on top.
//
// The unit suite proves the control flow with an injected fake. This proves the
// two things a fake cannot: that PostgreSQL really answers SQLSTATE 25006 with
// the message we match on, and that the wrapper is transparent enough for
// drizzle to keep working through it (statements, .values() mapping, and
// transactions). `SET default_transaction_read_only = on` reproduces exactly
// what a standby/misrouted pooler backend does to a write.
//
// Pinned to a single connection (intPg(1)) so "the session" and "the backend"
// are the same thing and the flip back to writable is ordered, not raced.

import { expect, afterAll } from 'bun:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql as dsql, eq } from 'drizzle-orm';
import { pgTable, integer } from 'drizzle-orm/pg-core';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { withReadOnlyRetry, readOnlyRetryStats , ATTEMPTS } from './readOnlyRetry';

const pg = intPg(1);
const sql: any = withReadOnlyRetry(pg);
const db = drizzle(sql as any);
const T = '_ro_retry_probe';
const probe = pgTable(T, { id: integer('id').primaryKey(), n: integer('n') });

if (DB_READY) {
  await pg.unsafe(`CREATE TABLE IF NOT EXISTS ${T} (id int primary key, n int)`);
  await pg.unsafe(`INSERT INTO ${T} VALUES (1, 0) ON CONFLICT (id) DO NOTHING`);
}

const readOnly = (on: boolean) => pg.unsafe(`SET default_transaction_read_only = ${on ? 'on' : 'off'}`);

afterAll(async () => {
  if (!DB_READY) return;
  await readOnly(false);
  await pg.unsafe(`DROP TABLE IF EXISTS ${T}`);
  await pg.end({ timeout: 5 });
});

dbTest('PostgreSQL really answers 25006 with the message we match on', async () => {
  await readOnly(true);
  let caught: any;
  try { await pg.unsafe(`UPDATE ${T} SET n = 1 WHERE id = 1`); } catch (e) { caught = e; }
  await readOnly(false);
  // Unwrapped client on purpose: this pins the DRIVER's contract, which is what
  // dbErrors.isReadOnlyDbError keys on.
  expect(caught.code).toBe('25006');
  expect(caught.message).toBe('cannot execute UPDATE in a read-only transaction');
});

dbTest('a write recovers once the backend goes writable again', async () => {
  const retriesBefore = readOnlyRetryStats.retries;
  const recoveredBefore = readOnlyRetryStats.recovered;
  await readOnly(true);

  // The incident in miniature. Synchronised on the retry COUNTER rather than on
  // timing or queue order, both of which proved unreliable here: a postgres.js
  // query does nothing until awaited or executed, and `await` on a Promise
  // subclass defers .then() by an extra microtask job, so a flip enqueued
  // "after" the write actually reached the server first and the write passed on
  // attempt 1 — a green test that proved nothing. Waiting for a real refusal
  // makes the sequence observable instead of assumed.
  const write = sql.unsafe(`UPDATE ${T} SET n = n + 1 WHERE id = 1 RETURNING n`);
  write.execute();
  while (readOnlyRetryStats.retries === retriesBefore) await new Promise((r) => setTimeout(r, 2));
  await readOnly(false);

  expect((await write).length).toBe(1);
  expect(readOnlyRetryStats.recovered).toBeGreaterThan(recoveredBefore);
});

dbTest('drizzle MAPPED selects/updates work through the wrapper', async () => {
  // Deliberately a real pgTable rather than db.execute(). Only the mapped path
  // goes through client.unsafe(...).values(), and when the chain replay was
  // mutated away, a db.execute()-based test stayed green while the unit suite
  // caught it — so this is the assertion that makes the integration suite
  // sensitive to that break too.
  await db.update(probe).set({ n: 7 }).where(eq(probe.id, 1));
  const rows = await db.select().from(probe).where(eq(probe.id, 1));
  expect(rows).toEqual([{ id: 1, n: 7 }]);
});

dbTest('reads are unaffected: SELECT works read-only and is never retried', async () => {
  const before = readOnlyRetryStats.retries;
  await readOnly(true);
  const rows = await sql.unsafe(`SELECT n FROM ${T} WHERE id = 1`);
  await readOnly(false);
  expect(rows.length).toBe(1);
  expect(readOnlyRetryStats.retries).toBe(before);
});

dbTest('a backend that never recovers exhausts with the distinguishing message', async () => {
  await readOnly(true);
  let caught: any;
  try { await sql.unsafe(`UPDATE ${T} SET n = n + 1 WHERE id = 1`); } catch (e) { caught = e; }
  await readOnly(false);
  expect(caught.message).toContain('EXHAUSTED after ' + ATTEMPTS + ' attempts');
  expect(caught.message).toContain('NOT CONNECTION SATURATION');
  expect(caught.poolerReadOnlyExhausted).toBe(true);
  expect(caught.cause.code).toBe('25006');
});

dbTest('a real constraint violation is NOT retried', async () => {
  let caught: any;
  try { await sql.unsafe(`INSERT INTO ${T} VALUES (1, 0)`); } catch (e) { caught = e; }
  expect(caught.code).toBe('23505');
});

dbTest('drizzle transactions still commit through the wrapper', async () => {
  await db.transaction(async (tx) => {
    await tx.execute(dsql`UPDATE ${dsql.raw(T)} SET n = 100 WHERE id = 1`);
  });
  const [row]: any = await pg.unsafe(`SELECT n FROM ${T} WHERE id = 1`);
  expect(Number(row.n)).toBe(100);
});

// Prod 2026-10-31: GET /v1/sandboxes?paginated=true answered 503 whenever its
// read-only snapshot lost its connection. A real termination mid-body, waited
// on (pg_terminate_backend's timeout) so the next statement cannot win the race.
const terminatedMidBody = async (accessMode: 'read only' | 'read write', body: (tx: any) => Promise<unknown>) => {
  const raw = intPg(1);
  const tdb = drizzle(withReadOnlyRetry(raw) as any);
  let bodies = 0;
  const warn = console.warn; console.warn = () => {};
  try {
    const out = await tdb.transaction(async (tx) => {
      bodies++;
      const [{ pid }]: any = await tx.execute(dsql`SELECT pg_backend_pid() AS pid`);
      const early = await body(tx);
      if (bodies === 1) await pg.unsafe('SELECT pg_terminate_backend($1, 5000)', [pid]);
      return [early, (await tx.execute(dsql`SELECT n FROM ${dsql.raw(T)} WHERE id = 1`)).length];
    }, { isolationLevel: 'repeatable read', accessMode });
    return { out, bodies };
  } catch (e) {
    return { err: e as any, bodies };
  } finally {
    console.warn = warn;
    await raw.end({ timeout: 1 });
  }
};

dbTest('a read-only drizzle transaction is re-run after its backend is terminated mid-body', async () => {
  const r = await terminatedMidBody('read only', async () => 'read');
  expect(r.err).toBeUndefined();
  expect(r.out).toEqual(['read', 1]);
  expect(r.bodies).toBe(2);
});

dbTest('a read-write transaction terminated mid-body is not re-run, and its write is gone', async () => {
  const [before]: any = await pg.unsafe(`SELECT n FROM ${T} WHERE id = 1`);
  const r = await terminatedMidBody('read write', (tx) => tx.execute(dsql`UPDATE ${dsql.raw(T)} SET n = n + 1 WHERE id = 1`));
  expect(['57P01', 'CONNECTION_CLOSED', 'CONNECTION_ENDED']).toContain(r.err?.code);
  expect(r.bodies).toBe(1);
  const [after]: any = await pg.unsafe(`SELECT n FROM ${T} WHERE id = 1`);
  expect(Number(after.n)).toBe(Number(before.n));
});
