// A pipelined transaction whose committing batch fails gives its connection
// back to the pool and leaves no backend idle in an aborted transaction.
//
// A first batch of prepared statements rides in the pipelined BEGIN's group:
// one Sync for BEGIN, the statements and COMMIT. When a statement in the group
// fails, the server skips everything up to that Sync, COMMIT included, and
// answers ReadyForQuery 'E': the transaction is still open, aborted. The pool
// takes a reserved connection back only on a ReadyForQuery 'I', so the
// transaction must still be rolled back: a COMMIT that never ran ended nothing.
import { afterAll, beforeAll, expect } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql, type SQL } from 'drizzle-orm';
import { dbTest, DB_READY } from '../test/integration';
import { url } from './client';
import { pipelinedTransaction } from './pipeline';
import { withPreparedStatements } from './prepare';
import { startQuery } from './startQuery';

const APP = `pt_leak_probe_${process.pid}`;
let other: ReturnType<typeof postgres>;

const ins = (id: number) => sql`INSERT INTO pipelined_leak_probe (id) VALUES (${id})`;
const timeout = (ms: number) => sql`SELECT set_config('statement_timeout', ${String(ms)}, true)`;
const sleep = (s: number) => sql`SELECT pg_sleep(${s})`;
const within = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`no answer in ${ms} ms`)), ms))]);
const stuck = async () =>
  (await other`SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE application_name = ${APP} AND state LIKE 'idle in transaction%'`)[0]!.n as number;

beforeAll(async () => {
  if (!DB_READY) return;
  other = postgres(url, { max: 1, onnotice() {} });
  await other`CREATE TABLE IF NOT EXISTS pipelined_leak_probe (id int PRIMARY KEY)`;
});
afterAll(async () => {
  if (!DB_READY) return;
  await other`DROP TABLE IF EXISTS pipelined_leak_probe`;
  await other.end({ timeout: 2 });
});

// A one-connection pool built as client.ts builds it (drizzle's statements
// prepared). `warm` runs once and commits, so its statements are prepared on
// the connection and the failing batch needs no describe round trip.
async function failedBatch(warm: SQL[], batch: SQL[]) {
  const pg = postgres(url, { max: 1, prepare: true, onnotice() {}, connection: { application_name: APP } });
  const db = drizzle(withPreparedStatements(pg, true));
  try {
    await pipelinedTransaction(db, (tx) => tx.send(warm, { commit: true }));
    const err: any = await within(
      pipelinedTransaction(db, (tx) => tx.send(batch, { commit: true })).then(() => null, (e) => e),
      5000,
    );
    const left = await stuck();
    const next = await within(pg`SELECT 1 AS one`, 2000).then((r) => r, (e) => e);
    return { err, left, next };
  } finally {
    await pg.end({ timeout: 0 }).catch(() => {});
  }
}

dbTest('a unique violation in the committing batch releases the connection, no backend idle in transaction', async () => {
  await other`TRUNCATE pipelined_leak_probe`;
  await other`INSERT INTO pipelined_leak_probe VALUES (100)`;
  const { err, left, next } = await failedBatch([ins(1)], [ins(2), ins(100), ins(3)]);
  expect(err?.code).toBe('23505');
  expect(left).toBe(0);
  expect(next).toEqual([{ one: 1 }]);
  expect((await other`SELECT id FROM pipelined_leak_probe ORDER BY id`).map((r) => r.id)).toEqual([1, 100]);
});

dbTest('a statement_timeout in the committing batch releases the connection too', async () => {
  const { err, left, next } = await failedBatch(
    [timeout(5000), sleep(0)],
    [timeout(50), sleep(1)],
  );
  expect(err?.code).toBe('57014');
  expect(left).toBe(0);
  expect(next).toEqual([{ one: 1 }]);
});

dbTest('a committing batch that succeeds sends no ROLLBACK behind its COMMIT and frees the connection', async () => {
  await other`TRUNCATE pipelined_leak_probe`;
  const notices: string[] = [];
  const pg = postgres(url, { max: 1, prepare: true, onnotice: (n) => { notices.push(String(n.code)); }, connection: { application_name: APP } });
  const db = drizzle(withPreparedStatements(pg, true));
  try {
    for (let i = 1; i <= 3; i++) await pipelinedTransaction(db, (tx) => tx.send([ins(i)], { commit: true }));
    expect([...(await within(pg`SELECT 1 AS one`, 2000))]).toEqual([{ one: 1 }]);
  } finally {
    await pg.end({ timeout: 0 }).catch(() => {});
  }
  expect(notices).toEqual([]); // 25P01 would mean a ROLLBACK after the COMMIT
  expect(await stuck()).toBe(0);
});

// A body that returns without waiting for its statements, as a drive log append
// does: the driver's own COMMIT goes out right behind them, in the same group.
// When one fails the server skips that COMMIT too, so the transaction is open and
// aborted though the caller already has its error. Prod 2026-11-06: backends idle
// in aborted transactions for 122-140 s on the append's advisory lock, each a pool
// connection gone until the reaper ended it.
async function unwaitedBody(statementTimeoutMs: number, statements: () => SQL[]) {
  const pg = postgres(url, {
    max: 1, prepare: true, onnotice() {},
    connection: { application_name: APP, statement_timeout: statementTimeoutMs } as any,
  });
  const db = drizzle(withPreparedStatements(pg, true));
  // Not yet prepared, a statement's describe ends the group and COMMIT gets its own
  // Sync, so it runs in the aborted transaction and answers ROLLBACK, not an error:
  // the failure is then only on the statement, where appendFresh awaits it.
  const failures: any[] = [];
  const run = () => db.transaction(async (tx: any) => {
    for (const q of statements()) startQuery(tx.execute(q)).catch((e) => failures.push(e));
  });
  return { pg, run, failures };
}

async function afterFailure(h: Awaited<ReturnType<typeof unwaitedBody>>) {
  try {
    const thrown: any = await within(h.run().then(() => null, (e) => e), 5000);
    const err = thrown ?? h.failures[0] ?? null;
    const left = await stuck();
    const next = await within(h.pg`SELECT 1 AS one`, 2000).then((r) => r, (e) => e);
    return { err, left, next };
  } finally {
    await h.pg.end({ timeout: 0 }).catch(() => {});
  }
}

for (const [shape, prepareFirst] of [['prepared', true], ['not yet prepared', false]] as const) {
  dbTest(`a body that does not wait, ${shape}: a statement timeout behind a held lock leaves no aborted transaction`, async () => {
    const key = `pt_leak_lock_${process.pid}_${prepareFirst}`;
    const lock = () => sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
    const h = await unwaitedBody(300, () => [lock(), sql`SELECT ${1}::int AS n`]);
    if (prepareFirst) await h.run();
    const holder = postgres(url, { max: 1, onnotice() {} });
    await holder`SELECT pg_advisory_lock(hashtext(${key}))`;
    try {
      const { err, left, next } = await afterFailure(h);
      expect(err?.code).toBe('57014');
      expect(left).toBe(0);
      expect((next as any)[0]?.one).toBe(1);
    } finally {
      await holder.end({ timeout: 1 }).catch(() => {});
    }
  });
}

dbTest('a body that does not wait: a constraint failure leaves no aborted transaction, and nothing it did is kept', async () => {
  await other`DELETE FROM pipelined_leak_probe`;
  await other`INSERT INTO pipelined_leak_probe (id) VALUES (7001)`;
  const h = await unwaitedBody(5000, () => [ins(7002), ins(7001), ins(7003)]);
  const { err, left, next } = await afterFailure(h);
  expect(err?.code).toBe('23505');
  expect(left).toBe(0);
  expect((next as any)[0]?.one).toBe(1);
  const rows = await other`SELECT id FROM pipelined_leak_probe ORDER BY id`;
  expect(rows.map((r: any) => r.id)).toEqual([7001]);
});

dbTest('a body that does not wait and whose statements work still commits', async () => {
  await other`DELETE FROM pipelined_leak_probe`;
  const h = await unwaitedBody(5000, () => [ins(7101), ins(7102)]);
  const { err, left, next } = await afterFailure(h);
  expect(err).toBeNull();
  expect(left).toBe(0);
  expect((next as any)[0]?.one).toBe(1);
  const rows = await other`SELECT id FROM pipelined_leak_probe ORDER BY id`;
  expect(rows.map((r: any) => r.id)).toEqual([7101, 7102]);
});
