// pipelinedTransaction (db/pipeline.ts): BEGIN travels with the first batch and
// COMMIT with the last, and nothing is kept that the transaction did not
// finish: a statement failing at any position, a statement timeout, a dropped
// connection, an error thrown after a batch, a refused COMMIT.
import { afterAll, beforeAll, expect } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { dbTest, DB_READY } from '../test/integration';
import { url } from './client';
import { pipelinedTransaction, refusalDetail, refuseWhen } from './pipeline';
import { withPreparedStatements } from './prepare';

let pg: ReturnType<typeof postgres>;
let other: ReturnType<typeof postgres>;
let db: ReturnType<typeof drizzle>;
const wire: string[] = [];
const notices: string[] = [];

const ids = async () => (await other`SELECT id FROM pipelined_tx_probe ORDER BY id`).map((r) => r.id as number);
const ins = (id: number) => sql`INSERT INTO pipelined_tx_probe (id) VALUES (${id})`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = postgres(url, { max: 2, prepare: true, onnotice: (n) => { notices.push(String(n.code)); }, debug: (_c: number, q: string) => { wire.push(q); } });
  other = postgres(url, { max: 2, onnotice() {} });
  db = drizzle(withPreparedStatements(pg, true));
  await other`CREATE TABLE IF NOT EXISTS pipelined_tx_probe (id int PRIMARY KEY)`;
  await other`TRUNCATE pipelined_tx_probe`;
});
afterAll(async () => {
  if (!DB_READY) return;
  await other`DROP TABLE IF EXISTS pipelined_tx_probe`;
  await pg.end({ timeout: 2 });
  await other.end({ timeout: 2 });
});

dbTest('one batch carries BEGIN, the statements and COMMIT, and answers theirs rows', async () => {
  await other`TRUNCATE pipelined_tx_probe`;
  wire.length = 0;
  const out = await pipelinedTransaction(db, async (tx) => {
    const r = await tx.send([ins(1), sql`SELECT count(*)::int AS n FROM pipelined_tx_probe`, ins(2)] as any[], { commit: true });
    return r;
  });
  expect(out).toHaveLength(3);
  expect(out[1]).toEqual([{ n: 1 }]);
  expect(await ids()).toEqual([1, 2]);
  const sent = wire.filter((q) => /pipelined_tx_probe|^(begin|commit)$/i.test(q.trim()));
  expect(sent.map((q) => q.trim().split(/\s/)[0]!.toLowerCase())).toEqual(['begin', 'insert', 'select', 'insert', 'commit']);
});

dbTest('two batches: BEGIN with the first, COMMIT with the last; the first one sees its own writes', async () => {
  await other`TRUNCATE pipelined_tx_probe`;
  await pipelinedTransaction(db, async (tx) => {
    await tx.send([ins(1)]);
    expect(await ids()).toEqual([]); // not committed yet
    const [rows] = await tx.send([sql`SELECT count(*)::int AS n FROM pipelined_tx_probe`, ins(2)] as any[], { commit: true });
    expect(rows[0]).toEqual({ n: 1 });
  });
  expect(await ids()).toEqual([1, 2]);
});

dbTest('a statement failing at any position keeps nothing, and rejects with its own error', async () => {
  for (let at = 0; at < 4; at++) {
    await other`TRUNCATE pipelined_tx_probe`;
    await other`INSERT INTO pipelined_tx_probe VALUES (100)`;
    const batch = [ins(1), ins(2), ins(3), ins(4)].map((q, i) => (i === at ? ins(100) : q));
    const err: any = await pipelinedTransaction(db, (tx) => tx.send(batch, { commit: true })).then(() => null, (e) => e);
    expect(err?.code).toBe('23505'); // the duplicate itself, not 25P02 from a statement behind it
    expect(await ids()).toEqual([100]);
  }
  expect(notices).toEqual([]); // no ROLLBACK of a transaction COMMIT had already ended
});

dbTest('a statement failing in the first of two batches (no COMMIT yet) rolls back and frees the connection', async () => {
  await other`TRUNCATE pipelined_tx_probe`;
  await other`INSERT INTO pipelined_tx_probe VALUES (100)`;
  const err: any = await pipelinedTransaction(db, async (tx) => {
    await tx.send([ins(1), ins(100), ins(2)]);
    await tx.send([ins(3)], { commit: true });
  }).then(() => null, (e) => e);
  expect(err?.code).toBe('23505');
  expect(await ids()).toEqual([100]);
  // The pooled connection is not left inside the aborted transaction.
  for (let i = 0; i < 4; i++) expect([...(await pg`SELECT 1 AS one`)]).toEqual([{ one: 1 }]);
  await pipelinedTransaction(db, (tx) => tx.send([ins(5)], { commit: true }));
  expect(await ids()).toEqual([5, 100].sort((a, b) => a - b));
});

dbTest('an error thrown after a batch rolls it back', async () => {
  await other`TRUNCATE pipelined_tx_probe`;
  await expect(pipelinedTransaction(db, async (tx) => {
    await tx.send([ins(1)]);
    throw new Error('refused');
  })).rejects.toThrow('refused');
  expect(await ids()).toEqual([]);
  for (let i = 0; i < 4; i++) expect([...(await pg`SELECT 1 AS one`)]).toEqual([{ one: 1 }]);
});

dbTest('a callback that returns without committing is committed', async () => {
  await other`TRUNCATE pipelined_tx_probe`;
  await pipelinedTransaction(db, async (tx) => { await tx.send([ins(1)]); });
  expect(await ids()).toEqual([1]);
  // And one that sent nothing opens nothing.
  await pipelinedTransaction(db, async () => {});
});

dbTest('a statement timeout inside the batch, at any position, keeps nothing', async () => {
  for (let at = 1; at <= 3; at++) {
    await other`TRUNCATE pipelined_tx_probe`;
    const batch: any[] = [sql`SET LOCAL statement_timeout = 150`, ins(1), ins(2)];
    batch.splice(at, 0, sql`SELECT pg_sleep(2)`);
    const t0 = Date.now();
    const err: any = await pipelinedTransaction(db, (tx) => tx.send(batch, { commit: true })).then(() => null, (e) => e);
    expect(err?.code).toBe('57014');
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(await ids()).toEqual([]);
  }
  // The timeout does not outlive the transaction on the pooled connection.
  const [r] = await pg`SELECT current_setting('statement_timeout') AS t`;
  expect(r!.t).not.toBe('150ms');
});

dbTest('a connection dropped mid-batch keeps nothing, and the pool recovers', async () => {
  await other`TRUNCATE pipelined_tx_probe`;
  const pending = pipelinedTransaction(db, async (tx) => {
    // Tagged so the killer can find this backend.
    return tx.send([sql`SELECT set_config('application_name', 'pipelined_tx_victim', true)`, ins(1), sql`SELECT pg_sleep(3)`, ins(2)] as any[], { commit: true });
  }).then(() => null, (e) => e);
  for (let i = 0; i < 50; i++) {
    const k = await other`SELECT pg_terminate_backend(pid) AS t FROM pg_stat_activity WHERE query LIKE '%pg_sleep(3)%' AND pid <> pg_backend_pid()`;
    if (k.some((r) => r.t)) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  const err: any = await pending;
  expect(err).toBeTruthy();
  expect(await ids()).toEqual([]);
  await pipelinedTransaction(db, (tx) => tx.send([ins(9)], { commit: true }));
  expect(await ids()).toEqual([9]);
});

dbTest('a COMMIT that did not commit is an error, not an answer', async () => {
  await other`TRUNCATE pipelined_tx_probe`;
  // The statement is swallowed in a savepoint-free way: the transaction is aborted by an error the
  // callback cannot see (raised in a DO block), so COMMIT answers ROLLBACK.
  const err: any = await pipelinedTransaction(db, (tx) => tx.send([ins(1), sql`DO $$ BEGIN RAISE EXCEPTION 'boom'; END $$`] as any[], { commit: true })).then(() => null, (e) => e);
  expect(err?.message).toContain('boom');
  expect(await ids()).toEqual([]);
});

// refuseWhen: a check statement that fails when it refuses, so a batch can
// carry its writes and COMMIT behind it. Prepared statements run with custom
// plans first and a generic plan from the sixth run: a cast of a constant
// folded while planning would fail every run, refused or not.
dbTest('refuseWhen fails its statement only when it refuses, the batch behind it keeps nothing, and check gets the refusal', async () => {
  await other`TRUNCATE pipelined_tx_probe`;
  await other`INSERT INTO pipelined_tx_probe (id) VALUES (1), (2)`;
  const probe = (cap: number) => sql`SELECT c.n, ${refuseWhen(sql`c.n >= ${cap}`, sql`c.n`)} AS refused FROM (SELECT count(*)::int AS n FROM pipelined_tx_probe) c`;
  for (let i = 0; i < 8; i++) {
    const [rows] = await pipelinedTransaction(db, (tx) => tx.send([probe(3), ins(100 + i)], { commit: true }));
    expect((rows as any[])[0]).toMatchObject({ n: 2, refused: null });
    await other`DELETE FROM pipelined_tx_probe WHERE id = ${100 + i}`;
  }
  for (let i = 0; i < 8; i++) {
    let judged: { answers: number; detail: string | null } | null = null;
    const e = await pipelinedTransaction(db, (tx) => tx.send([sql`SELECT 1`, probe(2), ins(200 + i)], {
      commit: true, check: (answers, failed) => { judged = { answers: answers.length, detail: refusalDetail(failed) }; },
    })).catch((x) => x);
    expect(refusalDetail(e)).toBe('2');
    expect(judged!).toEqual({ answers: 1, detail: '2' });
  }
  expect(await ids()).toEqual([1, 2]);
  // Any other error is not a refusal.
  const other22 = await pipelinedTransaction(db, (tx) => tx.send([sql`SELECT 'x'::int`])).catch((x) => x);
  expect(refusalDetail(other22)).toBeNull();
  expect(refusalDetail(new Error('boom'))).toBeNull();
}, 30_000);
