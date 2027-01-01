// Builder mapping in a post-COMMIT tail: keep row decoding failures separate.
import { beforeAll, afterAll, expect } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { dbTest, DB_READY } from '../test/integration';
import { url } from '../db/client';
import { pipelinedTransaction } from '../db/pipeline';
import { withPreparedStatements } from '../db/prepare';
let admin: ReturnType<typeof postgres>;
const table = `mount_tail_${process.pid}`;
let seq = 0;
beforeAll(async () => { if (DB_READY) { admin = postgres(url, { max: 2, onnotice() {} }); await admin.unsafe(`CREATE TABLE ${table} (id int PRIMARY KEY, kind text)`); } });
afterAll(async () => { if (DB_READY) { await admin.unsafe(`DROP TABLE IF EXISTS ${table}`); await admin.end({ timeout: 2 }); } });
const ins = (id: number, kind = 'body') => sql`INSERT INTO ${sql.identifier(table)} VALUES (${id}, ${kind})`;
const exists = async (id: number) => (await admin.unsafe(`SELECT * FROM ${table} WHERE id=$1`, [id])).length === 1;
const bounded = <T>(p: Promise<T>) => Promise.race([p, new Promise<never>((_, reject) => {
  const t = setTimeout(() => reject(new Error('tail mapping stuck')), 2000); t.unref();
})]);
async function fixture(run: (db: any, pg: ReturnType<typeof postgres>) => Promise<void>, prepare: boolean) {
  const pg = postgres(url, { max: 1, prepare, onnotice() {} });
  try { await run(drizzle(withPreparedStatements(pg, prepare)), pg); }
  finally { await pg.end({ timeout: 2 }); }
}

for (const prepare of [true, false]) dbTest(`tail builders map rows and isolate synchronous decoder failure prepare=${prepare}`, async () => fixture(async (db, pg) => {
  const id = ++seq * 10;
  let done!: Promise<PromiseSettledResult<any>[]>;
  const throwingDecoder = { mapFromDriverValue() { throw new Error('tail decoder failed'); } };
  await pipelinedTransaction(db, async tx => {
    done = tx.setCommitTail(crypto.randomUUID(), [
      ins(id + 1, 'audit'),
      tx.select({ nested: { value: sql<number>`42::int` }, at: sql`now()`.mapWith((v: string) => new Date(v)) }).from(sql`${sql.identifier(table)}`).limit(1),
      tx.select({ value: sql`43::int`.mapWith(throwingDecoder) }).from(sql`${sql.identifier(table)}`).limit(1),
      tx.select({ value: sql<number>`44::int` }).from(sql`${sql.identifier(table)}`).limit(1),
    ]);
    await tx.send([ins(id)], { commit: true });
  });
  const results = await bounded(done);
  expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled', 'rejected', 'fulfilled']);
  expect((results[1] as PromiseFulfilledResult<any>).value[0].nested.value).toBe(42);
  expect((results[1] as PromiseFulfilledResult<any>).value[0].at).toBeInstanceOf(Date);
  expect((results[2] as PromiseRejectedResult).reason.message).toContain('tail decoder failed');
  expect((results[3] as PromiseFulfilledResult<any>).value[0].value).toBe(44);
  expect(await exists(id)).toBe(true); expect(await exists(id + 1)).toBe(true);
  expect((await pg`SELECT 99::int AS n`)[0]?.n).toBe(99);
}, prepare));
