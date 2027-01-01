// Driver-owned post-COMMIT tail: never changes transaction success and never
// lends its checkout while a cold Describe leaves the tail in the JS queue.
import { afterAll, beforeAll, expect } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { dbTest, DB_READY } from '../test/integration';
import { url } from './client';
import { pipelinedTransaction } from './pipeline';
import { withPreparedStatements } from './prepare';

let admin: ReturnType<typeof postgres>;
const table = `commit_tail_${process.pid}`;
beforeAll(async () => {
  if (!DB_READY) return;
  admin = postgres(url, { max: 2, onnotice() {} });
  await admin.unsafe(`CREATE TABLE ${table} (id int PRIMARY KEY, kind text)`);
});
afterAll(async () => {
  if (!DB_READY) return;
  await admin.unsafe(`DROP TABLE IF EXISTS ${table}`);
  await admin.end({ timeout: 2 });
});
let seq = 0;
const ins = (id: number, kind = 'body') => sql`INSERT INTO ${sql.identifier(table)} VALUES (${id}, ${kind})`;
const guarded = (id: number, token: string) => sql`INSERT INTO ${sql.identifier(table)}
 SELECT ${id}, 'tail' WHERE current_setting('pt.committed_audit', true) = ${token}`;
async function fixture(run: (db: any, pg: ReturnType<typeof postgres>) => Promise<void>, prepare = true) {
  const pg = postgres(url, { max: 1, prepare, onnotice() {} });
  try { await run(drizzle(withPreparedStatements(pg, prepare)), pg); }
  finally { await pg.end({ timeout: 2 }); }
}
const exists = async (id: number) => (await admin.unsafe(`SELECT * FROM ${table} WHERE id=$1`, [id])).length === 1;
const bounded = <T>(p: Promise<T>) => Promise.race([p, new Promise<never>((_, reject) => {
  const t = setTimeout(() => reject(new Error('tail checkout stuck')), 4000); t.unref();
})]);

for (const prepare of [true, false]) {
  dbTest(`cold tail commits durably with prepare=${prepare}`, async () => fixture(async (db, pg) => {
    const id = ++seq * 10, token = crypto.randomUUID();
    let done!: Promise<PromiseSettledResult<any>[]>;
    await pipelinedTransaction(db, async tx => {
      done = tx.setCommitTail(token, [guarded(id + 1, token)]);
      await tx.send([ins(id)], { commit: true });
    });
    expect((await done)[0]?.status).toBe('fulfilled');
    expect(await exists(id)).toBe(true); expect(await exists(id + 1)).toBe(true);
    expect((await pg`SELECT 123 AS n`)[0]?.n).toBe(123);
  }, prepare));
}

dbTest('tail SQL errors cannot fail or roll back an acknowledged COMMIT', async () => fixture(async (db, pg) => {
  const id = ++seq * 10;
  let done!: Promise<PromiseSettledResult<any>[]>;
  const out = await pipelinedTransaction(db, async tx => {
    done = tx.setCommitTail(crypto.randomUUID(), [sql`SELECT 1/0`]);
    await tx.send([ins(id)], { commit: true });
    return 'created';
  });
  expect(out).toBe('created'); expect(await exists(id)).toBe(true);
  expect((await done)[0]?.status).toBe('rejected');
  await bounded(pg.begin(tx => tx`SELECT 1`));
}));

dbTest('tail serialization errors are isolated and drain before checkout reuse', async () => fixture(async (db, pg) => {
  const id = ++seq * 10;
  let done!: Promise<PromiseSettledResult<any>[]>;
  await pipelinedTransaction(db, async tx => {
    done = tx.setCommitTail(crypto.randomUUID(), [sql`SELECT ${pg.typed('bad-date' as any, 1184)}::timestamptz`]);
    await tx.send([ins(id)], { commit: true });
  });
  expect(await exists(id)).toBe(true);
  expect((await done)[0]?.status).toBe('rejected');
  expect((await bounded(pg`SELECT 777 AS n`))[0]?.n).toBe(777);
}));

dbTest('a cold described sleeping tail owns its checkout across queued transactions', async () => fixture(async (db, pg) => {
  const id = ++seq * 10, token = crypto.randomUUID();
  const first = pipelinedTransaction(db, async tx => {
    tx.setCommitTail(token, [sql`SELECT pg_sleep(${0.08}::float8)`, guarded(id + 1, token)]);
    await tx.send([ins(id)], { commit: true });
  });
  const others = Array.from({ length: 16 }, (_, n) => pg.begin(async tx => {
    const [r] = await tx`SELECT ${n}::int AS n, txid_current()::text AS xid`;
    const [r2] = await tx`SELECT ${n}::int AS n, txid_current()::text AS xid`;
    expect(r!.n).toBe(n); expect(r2!.n).toBe(n); expect(r2!.xid).toBe(r!.xid);
  }));
  await bounded(Promise.all([first, ...others]));
  expect(await exists(id + 1)).toBe(true);
}));

dbTest('failed body batch cannot write a success tail, even after a prior successful marker', async () => fixture(async (db, pg) => {
  const id = ++seq * 10, firstToken = crypto.randomUUID(), secondToken = crypto.randomUUID();
  await pipelinedTransaction(db, async tx => {
    tx.setCommitTail(firstToken, [guarded(id + 1, firstToken)]);
    await tx.send([ins(id)], { commit: true });
  });
  let done!: Promise<PromiseSettledResult<any>[]>;
  await expect(pipelinedTransaction(db, async tx => {
    done = tx.setCommitTail(secondToken, [guarded(id + 2, secondToken)]);
    await tx.send([ins(id), ins(id + 3)], { commit: true });
  })).rejects.toThrow();
  await done;
  expect(await exists(id + 1)).toBe(true); expect(await exists(id + 2)).toBe(false);
  expect(await exists(id + 3)).toBe(false);
  await bounded(pg.begin(tx => tx`SELECT 1`));
}));

dbTest('deferred constraint failure at COMMIT cannot authorize the tail', async () => fixture(async (db, pg) => {
  const child = `${table}_child`, parent = `${table}_parent`;
  await admin.unsafe(`CREATE TABLE ${parent} (id int PRIMARY KEY)`);
  await admin.unsafe(`CREATE TABLE ${child} (id int REFERENCES ${parent}(id) DEFERRABLE INITIALLY DEFERRED)`);
  try {
    const id = ++seq * 10, token = crypto.randomUUID();
    let done!: Promise<PromiseSettledResult<any>[]>;
    await expect(pipelinedTransaction(db, async tx => {
      done = tx.setCommitTail(token, [guarded(id, token)]);
      await tx.send([sql`INSERT INTO ${sql.identifier(child)} VALUES (999)`], { commit: true });
    })).rejects.toThrow();
    await done;
    expect(await exists(id)).toBe(false);
    await bounded(pg.begin(tx => tx`SELECT 1`));
  } finally {
    await admin.unsafe(`DROP TABLE ${child}`); await admin.unsafe(`DROP TABLE ${parent}`);
  }
}));

dbTest('connection loss in tail preserves COMMIT success, but not a fake tail acknowledgement', async () => fixture(async (db, pg) => {
  const id = ++seq * 10, token = crypto.randomUUID();
  let done!: Promise<PromiseSettledResult<any>[]>;
  await pipelinedTransaction(db, async tx => {
    done = tx.setCommitTail(token, [sql`SELECT pg_terminate_backend(pg_backend_pid())`, guarded(id + 1, token)]);
    await tx.send([ins(id)], { commit: true });
  });
  expect(await exists(id)).toBe(true); expect(await exists(id + 1)).toBe(false);
  expect((await done).some(r => r.status === 'rejected')).toBe(true);
  await bounded(pg.begin(tx => tx`SELECT 1`));
}));

dbTest('connection loss before COMMIT still rejects and keeps nothing', async () => fixture(async (db, pg) => {
  const id = ++seq * 10, token = crypto.randomUUID();
  await expect(pipelinedTransaction(db, async tx => {
    tx.setCommitTail(token, [guarded(id + 1, token)]);
    await tx.send([ins(id), sql`SELECT pg_terminate_backend(pg_backend_pid())`], { commit: true });
  })).rejects.toThrow();
  expect(await exists(id)).toBe(false); expect(await exists(id + 1)).toBe(false);
  await bounded(pg.begin(tx => tx`SELECT 1`));
}));

dbTest('tail timeout is an audit failure, not a creation failure', async () => fixture(async (db, pg) => {
  const id = ++seq * 10;
  await pg`SET statement_timeout = '80ms'`;
  let done!: Promise<PromiseSettledResult<any>[]>;
  await pipelinedTransaction(db, async tx => {
    done = tx.setCommitTail(crypto.randomUUID(), [sql`SELECT pg_sleep(1)`]);
    await tx.send([ins(id)], { commit: true });
  });
  expect(await exists(id)).toBe(true); expect((await done)[0]?.status).toBe('rejected');
  await bounded(pg.begin(tx => tx`SELECT 1`));
}));
