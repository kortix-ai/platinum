// inOrder (db/pipeline.ts): statements go out on the transaction's connection
// in the order given, whatever mix of raw sql and query builders, and each
// answers what awaiting it would have.
import { afterAll, beforeAll, expect } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { eq, sql } from 'drizzle-orm';
import { integer, pgTable, text } from 'drizzle-orm/pg-core';
import { dbTest, DB_READY } from '../test/integration';
import { url } from './client';
import { inOrder } from './pipeline';
import { withPreparedStatements } from './prepare';

const probe = pgTable('pipeline_order_probe', { id: integer('id').primaryKey(), stepName: text('step_name').notNull(), at: integer('at').notNull() });

// postgres.js calls `debug` as it builds each statement for the socket, in
// the order it writes them.
const wire: string[] = [];
let pg: ReturnType<typeof postgres>;
let db: ReturnType<typeof drizzle>;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = postgres(url, { max: 1, prepare: true, onnotice() {}, debug: (_c: number, q: string) => { wire.push(q); } });
  db = drizzle(withPreparedStatements(pg, true));
  await pg`create table if not exists pipeline_order_probe (id int primary key, step_name text not null, at int not null)`;
  await pg`create sequence if not exists pipeline_order_seq`;
  await pg`truncate pipeline_order_probe`;
});
afterAll(async () => {
  if (!DB_READY) return;
  await pg`drop table if exists pipeline_order_probe`;
  await pg`drop sequence if exists pipeline_order_seq`;
  await pg.end({ timeout: 2 });
});

dbTest('raw sql and builders go out, and run, in the order given', async () => {
  wire.length = 0;
  const out = await db.transaction(async (tx) => Promise.all(inOrder(tx, [
    sql`insert into pipeline_order_probe (id, step_name, at) values (1, 'raw', nextval('pipeline_order_seq'))`,
    tx.insert(probe).values({ id: 2, stepName: 'builder', at: sql`nextval('pipeline_order_seq')` }).returning(),
    sql`insert into pipeline_order_probe (id, step_name, at) values (3, 'raw again', nextval('pipeline_order_seq')) returning id`,
    tx.select().from(probe).where(eq(probe.id, 2)),
    tx.select({ n: sql<number>`count(*)::int` }).from(probe),
  ])));
  const sent = wire.filter((q) => /pipeline_order_probe/.test(q));
  expect(sent.map((q) => q.match(/^(insert|select)/i)?.[0]?.toLowerCase())).toEqual(['insert', 'insert', 'insert', 'select', 'select']);
  expect(sent[1]).toContain('"pipeline_order_probe"'); // the builder's insert went second
  const rows = await pg`select id, at from pipeline_order_probe order by at`;
  expect(rows.map((r) => r.id)).toEqual([1, 2, 3]); // the server ran them in that order too
  // Each answers what awaiting it would: rows for raw sql, mapped rows for a builder.
  expect(out[1]).toEqual([{ id: 2, stepName: 'builder', at: rows[1].at }]);
  expect(out[2].map((r: any) => r.id)).toEqual([3]);
  expect(out[3]).toEqual([{ id: 2, stepName: 'builder', at: rows[1].at }]);
  expect(out[4]).toEqual([{ n: 3 }]);
});

dbTest('a failing statement fails the transaction and leaves nothing behind', async () => {
  await pg`truncate pipeline_order_probe`;
  await expect(db.transaction(async (tx) => Promise.all(inOrder(tx, [
    tx.insert(probe).values({ id: 10, stepName: 'a', at: 0 }),
    sql`insert into pipeline_order_probe (id, step_name, at) values (10, 'dup', 0)`,
    tx.insert(probe).values({ id: 11, stepName: 'b', at: 0 }),
  ])))).rejects.toThrow();
  const [{ n }] = await pg`select count(*)::int as n from pipeline_order_probe`;
  expect(n).toBe(0);
});
