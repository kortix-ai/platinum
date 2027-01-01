// Cancelling a statement in the patched driver (patches/postgres@3.4.9.patch).
// db/breaker.ts and db/lane.ts withStatementDeadline cancel statements that are
// late; two of the driver's cancel paths broke the pool doing it, and one left a
// rejection unhandled (#5590 follow-up review):
//   - a statement cancelled while it waited behind another on its connection had
//     already been written, but the driver skipped it, so its reply went to the
//     statement behind it, and every later reply one caller late;
//   - a statement cancelled while it opened a new connection was skipped when the
//     connection came up, and the connection never went back to the pool: a slot
//     lost until max_lifetime;
//   - Query.cancel() dropped the cancel's own promise: a CancelRequest that could
//     not connect was an unhandled rejection.
//   - a statement cancelled while it waited in its transaction's own queue (behind
//     a statement of the same transaction that needs a describe round trip) was
//     skipped by that queue as if it had been written: nothing more of the
//     transaction was ever sent, its ROLLBACK included, so begin() never settled
//     and its connection never went back to the pool (#5602).
import { expect } from 'bun:test';
import net from 'node:net';
import postgres from 'postgres';
import { dbTest } from '../test/integration';
import { url } from './client';

/** A TCP proxy to the test database whose new connections are forwarded after `delayMs`. */
async function proxy(delayMs: () => number) {
  const target = new URL(url);
  const sockets = new Set<net.Socket>();
  const server = net.createServer((c) => {
    sockets.add(c);
    c.on('close', () => sockets.delete(c));
    c.on('error', () => {});
    c.pause();
    setTimeout(() => {
      const up = net.connect(Number(target.port || 5432), target.hostname);
      sockets.add(up);
      up.on('error', () => c.destroy());
      up.on('close', () => { sockets.delete(up); c.destroy(); });
      c.on('close', () => up.destroy());
      c.pipe(up);
      up.pipe(c);
      c.resume();
    }, delayMs());
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const via = new URL(url);
  via.hostname = '127.0.0.1';
  via.port = String((server.address() as net.AddressInfo).port);
  return { url: via.toString(), stopListening: () => server.close(), close() { server.close(); for (const x of sockets) x.destroy(); } };
}

const answer = (p: PromiseLike<unknown>, ms = 4_000) => Promise.race([
  Promise.resolve(p).then((v) => JSON.stringify(v), (e: any) => `error ${e?.code ?? e?.message}`),
  Bun.sleep(ms).then(() => 'no answer'),
]);

dbTest('a statement cancelled while it waited behind another keeps its own reply: the callers behind it get theirs', async () => {
  const pg = postgres(url, { max: 1, prepare: false, onnotice() {} });
  try {
    await pg`select 1`;                                                   // one open connection
    const head = answer(pg.unsafe(`select 'head' as head, pg_sleep(1)::text as s`));
    // Slow itself, so the CancelRequest (sent once it is in flight, aimed at the
    // backend) lands on it and never on a caller behind it.
    const mine = pg.unsafe(`select 'two' as two, pg_sleep(0.5)::text as s`);
    const minesAnswer = answer(mine);                                     // pipelined behind the head: taken, not running
    await Bun.sleep(100);
    expect((mine as any).state).not.toBeNull();
    void (mine as any).cancel();
    const third = answer(pg.unsafe(`select 'three' as three`));
    const fourth = answer(pg.unsafe(`select 'four' as four`));
    expect(await head).toBe('[{"head":"head","s":""}]');
    // Its own reply, or its own cancel: never another caller's.
    expect(['[{"two":"two","s":""}]', 'error 57014']).toContain(await minesAnswer);
    expect(await third).toBe('[{"three":"three"}]');                      // stock driver: the cancelled statement's reply
    expect(await fourth).toBe('[{"four":"four"}]');                       // stock driver: [{"three":"three"}]
    expect(await answer(pg`select 5 as five`)).toBe('[{"five":5}]');
  } finally { await pg.end({ timeout: 1 }); }
}, 30_000);

dbTest('a statement cancelled while it opened a connection hands the connection to the pool', async () => {
  let delay = 1_500;
  const p = await proxy(() => delay);
  const pg = postgres(p.url, { max: 1, connect_timeout: 5, prepare: false, onnotice() {} });
  try {
    const opening = pg.unsafe('select 1 as one');
    const openingAnswer = answer(opening);
    await Bun.sleep(300);                                                 // its connection is still being opened
    expect((opening as any).state ?? null).toBeNull();
    void (opening as any).cancel();
    expect(await openingAnswer).toBe('error 57014');
    await Bun.sleep(1_700);                                               // the connection has come up meanwhile
    delay = 0;
    // The only slot in the pool answers: stock driver, no answer (the slot was never handed back).
    expect(await answer(pg`select 2 as two`, 4_000)).toBe('[{"two":2}]');
  } finally { p.close(); await pg.end({ timeout: 1 }); }
}, 30_000);

dbTest('a cancel whose CancelRequest cannot connect is not an unhandled rejection', async () => {
  const p = await proxy(() => 0);
  const pg = postgres(p.url, { max: 1, prepare: false, onnotice() {} });
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => { unhandled.push(e); };
  process.on('unhandledRejection', onUnhandled);
  try {
    await pg`select 1`;
    const running = pg.unsafe(`select pg_sleep(1)`);
    const runningAnswer = answer(running);
    await Bun.sleep(200);
    p.stopListening();                                                    // the CancelRequest's own connection is refused
    const c = (running as any).cancel();
    expect(typeof c?.then).toBe('function');                              // the cancel's promise is handed back
    await Bun.sleep(500);
    expect(unhandled).toEqual([]);
    expect(await runningAnswer).toBe('[{"pg_sleep":""}]');                // the statement itself finished
  } finally {
    process.off('unhandledRejection', onUnhandled);
    p.close();
    await pg.end({ timeout: 1 });
  }
}, 30_000);

// A statement with a parameter that this client has not described yet waits for
// its describe round trip (prepare: false: every one does), and the statements
// its transaction sends behind it wait in begin()'s own queue, not on the wire.
const behindDescribe = (tx: any, s: number) => tx`select pg_sleep(${s})::text as s`;

/** A table for one test, made and dropped on a client of its own: the client under test may be stuck. */
async function scratchTable(name: string) {
  const admin = postgres(url, { max: 1, prepare: false, onnotice() {} });
  const table = `${name}_${process.pid}`;
  await admin.unsafe(`create table ${table} (v int)`);
  return {
    table,
    values: async () => (await admin.unsafe(`select coalesce(array_agg(v order by v), '{}')::text as v from ${table}`))[0]!.v as string,
    async drop() { await admin.unsafe(`drop table if exists ${table}`).catch(() => {}); await admin.end({ timeout: 1 }); },
  };
}

dbTest('a statement cancelled while it waited in its transaction\'s queue fails the transaction, and the connection goes back to the pool', async () => {
  const pg = postgres(url, { max: 1, prepare: false, onnotice() {} });
  try {
    await pg`select 1`;                                                   // one open connection: the pool's only slot
    let queued: any;
    let behind: any;
    const tx = pg.begin((tx) => {
      const head = behindDescribe(tx, 0.5);
      queued = tx`select 2 as two`;
      behind = tx`select 3 as three`;
      return Promise.all([head, queued, behind]);
    });
    const txAnswer = answer(tx);
    await Bun.sleep(150);
    expect(queued.state ?? null).toBeNull();                              // no connection has taken it
    const behindAnswer = answer(behind);
    void queued.cancel();
    expect(await answer(queued, 100)).toBe('error 57014');
    // What a cancel the server sees does to a transaction: the statement behind
    // it fails as a statement of an aborted transaction does, and the
    // transaction rolls back with the cancel's error.
    expect(await behindAnswer).toBe('error 25P02');                       // revision 22: no answer
    expect(await txAnswer).toBe('error 57014');                           // revision 22: no answer (begin never settles)
    expect(await answer(pg`select 5 as five`)).toBe('[{"five":5}]');      // revision 22: no answer (the slot is never handed back)
  } finally { await pg.end({ timeout: 1 }); }
}, 30_000);

dbTest('a transaction whose queued statement was cancelled never commits, even with its COMMIT queued behind that statement', async () => {
  const pg = postgres(url, { max: 1, prepare: false, onnotice() {} });
  const t = await scratchTable('pt_cancel_queued');
  try {
    await pg`select 1`;                                                 // the connection is open: the body runs at once
    let queued: any;
    // The body does not wait for its statements: COMMIT goes into the queue
    // right behind them, before the cancel.
    const tx = pg.begin((tx) => {
      tx`insert into ${tx(t.table)} select ${1}::int from pg_sleep(0.5)`.catch(() => {});
      queued = tx`insert into ${tx(t.table)} values (2)`;
      queued.catch(() => {});
    });
    const txAnswer = answer(tx);
    await Bun.sleep(150);
    expect(queued.state ?? null).toBeNull();
    void queued.cancel();
    // Dropping the cancelled statement alone would let that COMMIT commit 1 without 2.
    expect(await txAnswer).toBe('error 57014');                           // revision 22: no answer
    expect(await t.values()).toBe('{}');
    expect(await answer(pg`select 5 as five`)).toBe('[{"five":5}]');
  } finally {
    await pg.end({ timeout: 1 });
    await t.drop();
  }
}, 30_000);

dbTest('a savepoint whose queued statement was cancelled rolls back to its savepoint, and the transaction carries on, as with a cancel the server sees', async () => {
  const pg = postgres(url, { max: 1, prepare: false, onnotice() {} });
  const t = await scratchTable('pt_cancel_savepoint');
  try {
    let inner = '';
    const tx = pg.begin(async (tx) => {
      await tx`insert into ${tx(t.table)} values (1)`;
      await tx.savepoint((sp) => {
        const head = sp`insert into ${sp(t.table)} select ${2}::int from pg_sleep(0.5)`;
        const queued: any = sp`insert into ${sp(t.table)} values (3)`;
        setTimeout(() => { void queued.cancel(); }, 150);
        return Promise.all([head, queued]);
      }).catch((e: any) => { inner = e?.code; });
      await tx`insert into ${tx(t.table)} values (4)`;
      return 'committed';
    });
    expect(await answer(tx)).toBe('"committed"');                         // revision 22: no answer
    expect(inner).toBe('57014');
    expect(await t.values()).toBe('{1,4}');
  } finally {
    await pg.end({ timeout: 1 });
    await t.drop();
  }
}, 30_000);

dbTest('a transaction ending in commitWithTail whose queued statement was cancelled rolls back, runs no tail, and hands its connection back', async () => {
  const pg = postgres(url, { max: 1, prepare: false, onnotice() {} });
  const t = await scratchTable('pt_cancel_before_tail');
  try {
    await pg`select 1`;                                                 // the connection is open: the body runs at once
    let queued: any;
    const tx = pg.begin((tx: any) => {
      tx`insert into ${tx(t.table)} select ${1}::int from pg_sleep(0.5)`.catch(() => {});
      queued = tx`insert into ${tx(t.table)} values (2)`;
      queued.catch(() => {});
      return tx.commitWithTail((tail: any) => [tail`insert into ${tail(t.table)} values (3)`]).commit;
    });
    const txAnswer = answer(tx);
    await Bun.sleep(150);
    expect(queued.state ?? null).toBeNull();
    void queued.cancel();
    expect(await txAnswer).toBe('error 57014');                           // revision 22: no answer
    expect(await t.values()).toBe('{}');                                  // no COMMIT, no tail
    expect(await answer(pg`select 5 as five`)).toBe('[{"five":5}]');
  } finally {
    await pg.end({ timeout: 1 });
    await t.drop();
  }
}, 30_000);

dbTest('a tail statement cancelled while it waited after COMMIT fails alone: the commit stands and the rest of the tail runs', async () => {
  const pg = postgres(url, { max: 1, prepare: false, onnotice() {} });
  const t = await scratchTable('pt_cancel_in_tail');
  try {
    await pg`select 1`;                                                 // the connection is open: the body runs at once
    let queued: any;
    let done: any;
    const tx = pg.begin(async (tx: any) => {
      await tx`insert into ${tx(t.table)} values (1)`;
      const out = tx.commitWithTail((tail: any) => [
        behindDescribe(tail, 0.5),                                        // the tail statements behind it wait in the queue
        (queued = tail`insert into ${tail(t.table)} values (2)`),
        tail`insert into ${tail(t.table)} values (3)`,
      ]);
      done = out.done;
      return out.commit;
    });
    const txAnswer = answer(tx);
    await Bun.sleep(150);
    expect(queued.state ?? null).toBeNull();
    void queued.cancel();
    expect(await txAnswer).toBe('[]');                                    // COMMIT's own (empty) result: committed
    expect((await done).map((r: PromiseSettledResult<any>) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect(await t.values()).toBe('{1,3}');
    expect(await answer(pg`select 5 as five`)).toBe('[{"five":5}]');
  } finally {
    await pg.end({ timeout: 1 });
    await t.drop();
  }
}, 30_000);
