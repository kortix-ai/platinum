// A real CONNECT_TIMEOUT, then a real write and a real transaction, against a
// real Postgres. A TCP relay in front of the database swallows the first
// connection (accepts it, never forwards) and relays every later one, so the
// driver times out once and the retry lands on a working connection. The row
// count proves each write was applied exactly once.

import { expect, afterAll } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql as dsql } from 'drizzle-orm';
import { url } from './client';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { withReadOnlyRetry, connectTimeoutRetryStats } from './readOnlyRetry';

const T = '_connect_timeout_retry_probe';
const pg = intPg(1);
const target = new URL(url);

let swallow = 0;
const relay = Bun.listen<{ up?: any; pending: Uint8Array[] }>({
  hostname: '127.0.0.1', port: 0,
  socket: {
    async open(client) {
      client.data = { pending: [] };
      if (swallow > 0) { swallow--; return; }
      client.data.up = await Bun.connect({
        hostname: target.hostname || '127.0.0.1', port: Number(target.port || 5432),
        socket: {
          data(_s, d) { client.write(d); },
          close() { client.end(); },
          error() { client.end(); },
        },
      });
      for (const p of client.data.pending) client.data.up.write(p);
      client.data.pending = [];
    },
    data(client, d) {
      if (client.data.up) client.data.up.write(d);
      else client.data.pending.push(new Uint8Array(d));
    },
    close(client) { client.data.up?.end(); },
  },
});

const relayed = new URL(url);
relayed.hostname = '127.0.0.1';
relayed.port = String(relay.port);

if (DB_READY) {
  await pg.unsafe(`DROP TABLE IF EXISTS ${T}`);
  await pg.unsafe(`CREATE TABLE ${T} (id int primary key)`);
}

afterAll(async () => {
  relay.stop(true);
  if (!DB_READY) return;
  await pg.unsafe(`DROP TABLE IF EXISTS ${T}`);
  await pg.end({ timeout: 5 });
});

const count = async () => Number((await pg.unsafe(`SELECT count(*)::int AS n FROM ${T}`))[0].n);

dbTest('a write and a transaction each succeed once after a real CONNECT_TIMEOUT', async () => {
  const raw = postgres(relayed.toString(), { max: 1, connect_timeout: 1, idle_timeout: 0, ssl: false });
  const sql: any = withReadOnlyRetry(raw);
  const db = drizzle(sql);
  const warn = console.warn; console.warn = () => {};
  try {
    const before = connectTimeoutRetryStats.recovered;

    swallow = 1;
    await db.execute(dsql.raw(`INSERT INTO ${T} VALUES (1)`));
    expect(await count()).toBe(1);

    // Force the next statement onto a NEW connection that is swallowed.
    await raw.end({ timeout: 1 });
    const raw2 = postgres(relayed.toString(), { max: 1, connect_timeout: 1, ssl: false });
    const db2 = drizzle(withReadOnlyRetry(raw2) as any);
    swallow = 1;
    await db2.transaction(async (tx) => { await tx.execute(dsql.raw(`INSERT INTO ${T} VALUES (2)`)); });
    expect(await count()).toBe(2);
    await raw2.end({ timeout: 1 });

    expect(connectTimeoutRetryStats.recovered - before).toBe(2);
  } finally {
    console.warn = warn;
  }
}, 20_000);
