// A CONNECTION THE CLIENT RETIRES LOSES NOTHING.
//
// The request pool ends its own connections before the database's edge does
// (db/poolSize.ts requestLifetimeS). That is only better than the edge if a
// connection ended with statements in flight finishes them: this runs the real
// (patched) driver through several lifetimes under steady concurrent load, with
// prepared statements and pipelining as prod has them.
import { afterAll, beforeAll, expect } from 'bun:test';
import postgres from 'postgres';
import { dbTest, DB_READY } from '../test/integration';
import { url } from './client';

let pg: ReturnType<typeof postgres>;
beforeAll(() => {
  if (!DB_READY) return;
  pg = postgres(url, { max: 3, prepare: true, onnotice() {}, max_lifetime: () => 0.4 + Math.random() * 0.2 } as any);
});
afterAll(async () => {
  if (!DB_READY) return;
  await pg.end({ timeout: 2 });
});

dbTest('statements in flight when a lifetime ends all answer, on connections that were replaced', async () => {
  const pids = new Set<number>();
  const until = Date.now() + 3_000;
  let answered = 0;
  const worker = async () => {
    while (Date.now() < until) {
      const [r] = await pg`select pg_backend_pid() as pid, pg_sleep(0.01)`;
      pids.add(r.pid as number);
      answered++;
    }
  };
  // Twice the pool: statements pipeline onto busy connections, as they do on prod.
  await Promise.all(Array.from({ length: 6 }, worker));
  expect(answered).toBeGreaterThan(100);
  expect(pids.size).toBeGreaterThan(3);
}, 30_000);

dbTest('a transaction open when its lifetime ends commits, and its rows are there', async () => {
  await pg`create table if not exists lifetime_retire_probe (v int)`;
  await pg`truncate lifetime_retire_probe`;
  const until = Date.now() + 3_000;
  let committed = 0;
  const worker = async () => {
    while (Date.now() < until) {
      await pg.begin(async (tx) => {
        await tx`insert into lifetime_retire_probe values (1)`;
        await tx`select pg_sleep(0.05)`;
        await tx`insert into lifetime_retire_probe values (2)`;
      });
      committed++;
    }
  };
  await Promise.all(Array.from({ length: 3 }, worker));
  const [r] = await pg`select count(*)::int as n from lifetime_retire_probe`;
  expect(committed).toBeGreaterThan(20);
  expect(r.n).toBe(committed * 2);
  await pg`drop table lifetime_retire_probe`;
}, 30_000);

// One connection whose lifetime ends inside each transaction, and what it reports as lost.
function retiring() {
  const lost: unknown[] = [];
  const one = postgres(url, { max: 1, prepare: true, onnotice() {}, max_lifetime: 0.15, onbackendlost: (_pid: number, on: unknown) => { lost.push(on); } } as any);
  return { one, lost };
}

dbTest('a body still working after its own COMMIT keeps its result when its connection is retired', async () => {
  const { one, lost } = retiring();
  try {
    for (let i = 0; i < 3; i++) {
      const got = await one.begin(async (tx) => {
        await tx`select pg_sleep(0.2)`; // the lifetime ends here
        await Promise.all([tx`select 1`, tx`commit`]);
        await Bun.sleep(50); // the connection closes here
        return i;
      });
      expect(got).toBe(i);
    }
    expect(lost).toEqual([]); // nothing was on it: no backend to look for
  } finally { await one.end({ timeout: 2 }); }
}, 30_000);

dbTest('a statement that fails ahead of the body\'s own COMMIT is what the caller sees when the connection is retired', async () => {
  const { one } = retiring();
  try {
    const failed = one.begin(async (tx) => {
      await tx`select pg_sleep(0.2)`;
      const [bad] = await Promise.allSettled([tx`select 1 / (select 0)`, tx`commit`]);
      throw (bad as PromiseRejectedResult).reason;
    });
    expect((await failed.catch((e) => e)).code).toBe('22012');
  } finally { await one.end({ timeout: 2 }); }
}, 30_000);

dbTest('a transaction whose backend ends before its COMMIT still fails', async () => {
  const { one } = retiring();
  try {
    const failed = one.begin(async (tx) => {
      const [{ pid }] = await tx`select pg_backend_pid() as pid` as any;
      await pg`select pg_terminate_backend(${pid})`;
      await Bun.sleep(300);
      return 'kept';
    });
    expect(['CONNECTION_CLOSED', '57P01']).toContain((await failed.then((v) => ({ code: v }), (e) => e)).code);
  } finally { await one.end({ timeout: 2 }); }
}, 30_000);
