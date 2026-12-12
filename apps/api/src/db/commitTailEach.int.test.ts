// pipelinedTransaction's `answerAtCommit` and setCommitTailEach (db/pipeline.ts), against a real
// PostgreSQL: the caller gets its result at its acknowledged COMMIT and each tail statement's answer
// as it arrives, while the tail behind it (here held by another connection's row lock) still runs on
// the checkout the transaction owns. That checkout goes back to the pool only once the tail drains.
// Without the option the promise waits for the whole tail, as before. Used by DELETE
// /v1/sandboxes/:id under flags.delete_settle_after_answer.
//
// Run: cd apps/api && DATABASE_URL=postgres://…/platinum_test bun test ./src/db/commitTailEach.int.test.ts
import { beforeAll, afterAll, expect } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { DB_READY, dbTest, isDisposableTestDatabaseUrl } from '../test/integration';
import { url } from './client';
import { pipelinedTransaction } from './pipeline';
import { withPreparedStatements } from './prepare';

let admin: ReturnType<typeof postgres>;
const table = `commit_tail_each_${process.pid}`;
let seq = 0;
beforeAll(async () => {
  if (!DB_READY) return;
  if (!isDisposableTestDatabaseUrl(url)) throw new Error('commit tail test requires disposable PostgreSQL');
  admin = postgres(url, { max: 3, onnotice() {} });
  await admin.unsafe(`CREATE TABLE ${table} (id int PRIMARY KEY, deleted bool DEFAULT false, audited int DEFAULT 0, settled int DEFAULT 0)`);
});
afterAll(async () => {
  if (!admin) return;
  await admin.unsafe(`DROP TABLE IF EXISTS ${table}`); await admin.end();
});
const t = sql.identifier(table);
const pending = (p: Promise<unknown>, ms = 300) => Promise.race([
  p.then(() => false, () => false), new Promise<boolean>((r) => setTimeout(() => r(true), ms)),
]);

/** Another connection holds row `id` FOR UPDATE until release(). */
async function hold(id: number) {
  let release!: () => void, taken!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const ready = new Promise<void>((r) => { taken = r; });
  const tx = admin.begin(async (x) => { await x.unsafe(`SELECT id FROM ${table} WHERE id=$1 FOR UPDATE`, [id]); taken(); await held; });
  await ready;
  return async () => { release(); await tx; };
}

for (const prepare of [false, true]) {
  dbTest(`answerAtCommit resolves at COMMIT and each tail reply as it lands, prepare=${prepare}`, async () => {
    const peer = postgres(url, { max: 1, prepare, onnotice() {} });
    const db = drizzle(withPreparedStatements(peer, prepare));
    const id = ++seq, other = ++seq, token = crypto.randomUUID();
    await admin.unsafe(`INSERT INTO ${table}(id) VALUES ($1), ($2)`, [id, other]);
    const guard = sql`current_setting('pt.committed_audit', true) = ${token}`;
    const release = await hold(other);
    let replies!: Promise<PromiseSettledResult<any>>[];
    try {
      const result = pipelinedTransaction(db, async (tx) => {
        replies = tx.setCommitTailEach(token, [
          sql`UPDATE ${t} SET audited=audited+1 WHERE id=${id} AND ${guard} RETURNING id`,
          sql`BEGIN`,
          sql`SELECT id FROM ${t} WHERE id=${other} AND ${guard} FOR UPDATE`,
          sql`UPDATE ${t} SET settled=settled+1 WHERE id=${other} AND ${guard}`,
          sql`COMMIT`,
        ]);
        await tx.send([sql`UPDATE ${t} SET deleted=true WHERE id=${id}`], { commit: true });
        return 'answered';
      }, { answerAtCommit: true });
      expect(await pending(result, 3_000), 'answerAtCommit waited for the held tail').toBe(false);
      expect(await result).toBe('answered');
      const first = await replies[0]!;
      expect(first.status).toBe('fulfilled');
      expect((first as PromiseFulfilledResult<any>).value.length).toBe(1);
      expect(await pending(replies[2]!), 'the held statement answered while its row was locked').toBe(true);
      const [row] = await admin.unsafe(`SELECT * FROM ${table} WHERE id=$1`, [id]);
      expect(row.deleted).toBe(true); expect(row.audited).toBe(1);
      // The checkout is still the tail's: the one-connection pool cannot start anything else.
      const next = peer`SELECT 42 AS n`;
      expect(await pending(next), 'the checkout went back to the pool before its tail drained').toBe(true);
      await release();
      const all = await Promise.all(replies);
      expect(all.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);
      expect((all[4] as PromiseFulfilledResult<any>).value.command).toBe('COMMIT');
      expect((await next)[0]?.n).toBe(42);
      const [o] = await admin.unsafe(`SELECT * FROM ${table} WHERE id=$1`, [other]);
      expect(o.settled).toBe(1);
    } finally { await peer.end({ timeout: 2 }); }
  });

  dbTest(`without answerAtCommit the transaction waits for its whole tail, prepare=${prepare}`, async () => {
    const peer = postgres(url, { max: 1, prepare, onnotice() {} });
    const db = drizzle(withPreparedStatements(peer, prepare));
    const id = ++seq, other = ++seq, token = crypto.randomUUID();
    await admin.unsafe(`INSERT INTO ${table}(id) VALUES ($1), ($2)`, [id, other]);
    const guard = sql`current_setting('pt.committed_audit', true) = ${token}`;
    const release = await hold(other);
    try {
      const result = pipelinedTransaction(db, async (tx) => {
        tx.setCommitTailEach(token, [sql`BEGIN`, sql`SELECT id FROM ${t} WHERE id=${other} AND ${guard} FOR UPDATE`, sql`COMMIT`]);
        await tx.send([sql`UPDATE ${t} SET deleted=true WHERE id=${id}`], { commit: true });
        return 'answered';
      });
      expect(await pending(result), 'answered before the tail drained without the option').toBe(true);
      await release();
      expect(await result).toBe('answered');
    } finally { await peer.end({ timeout: 2 }); }
  });

  dbTest(`a failing tail statement fails only its own reply; a body that does not commit is not answered early, prepare=${prepare}`, async () => {
    const peer = postgres(url, { max: 1, prepare, onnotice() {} });
    const db = drizzle(withPreparedStatements(peer, prepare));
    const id = ++seq, token = crypto.randomUUID();
    await admin.unsafe(`INSERT INTO ${table}(id) VALUES ($1)`, [id]);
    const guard = sql`current_setting('pt.committed_audit', true) = ${token}`;
    try {
      let replies!: Promise<PromiseSettledResult<any>>[];
      const ok = await pipelinedTransaction(db, async (tx) => {
        replies = tx.setCommitTailEach(token, [
          sql`UPDATE ${t} SET audited=audited+1 WHERE id=${id} AND ${guard}`,
          sql`BEGIN`, sql`SELECT 1/0`, sql`UPDATE ${t} SET settled=1 WHERE id=${id}`, sql`COMMIT`,
        ]);
        await tx.send([sql`UPDATE ${t} SET deleted=true WHERE id=${id}`], { commit: true });
        return 'answered';
      }, { answerAtCommit: true });
      expect(ok).toBe('answered');
      const all = await Promise.all(replies);
      expect(all[0]!.status).toBe('fulfilled');
      expect(all[2]!.status).toBe('rejected');
      const [row] = await admin.unsafe(`SELECT * FROM ${table} WHERE id=$1`, [id]);
      expect(row.audited).toBe(1); expect(row.settled).toBe(0);
      // A body that fails before its COMMIT rejects as it always did.
      const failed = pipelinedTransaction(db, async (tx) => {
        await tx.send([sql`UPDATE ${t} SET deleted=false WHERE id=${id}`, sql`SELECT 1/0`], { commit: true });
        return 'never';
      }, { answerAtCommit: true });
      await expect(failed).rejects.toMatchObject({ code: '22012' });
      const [after] = await admin.unsafe(`SELECT deleted FROM ${table} WHERE id=$1`, [id]);
      expect(after.deleted).toBe(true);
      await peer.begin(async (x) => { expect((await x`SELECT 42 AS n`)[0]?.n).toBe(42); });
    } finally { await peer.end({ timeout: 2 }); }
  });
}
