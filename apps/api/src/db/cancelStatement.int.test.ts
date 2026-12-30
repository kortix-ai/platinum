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
