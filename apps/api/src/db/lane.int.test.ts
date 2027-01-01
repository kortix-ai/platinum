// Background work in a lane (db/lane.ts) never touches the request pool. The
// volume reapers ran on it and, during a database stall on prod, held its
// connections for 40-48 s while user requests queued. Driven against the real
// clients: every way code reaches `db`/`sql` from db/client (raw tagged
// template, drizzle, drizzle transaction, unawaited follow-up) lands on the
// lane's connections, and the lane's statement deadline cancels a stalled one.
import { afterAll, expect } from 'bun:test';
import { sql as drizzleSql } from 'drizzle-orm';
import { dbTest } from '../test/integration';
import { db, makeClient, sql, url } from './client';
import { runInLane } from './lane';

const APP = `platinum-cp-lane-test-${process.pid}`;
const lane = makeClient(url, 2, APP, { statementDeadlineMs: 400 });
afterAll(() => lane.sql.end({ timeout: 2 }));

const appOf = async (run: () => Promise<any>) => {
  const rows = await run();
  return (Array.isArray(rows) ? rows[0] : rows?.rows?.[0])?.app as string;
};

dbTest('a lane sends raw, drizzle, transaction and unawaited statements to its own pool', async () => {
  const q = () => drizzleSql`SELECT current_setting('application_name') AS app`;
  expect(await appOf(() => sql`SELECT current_setting('application_name') AS app`)).not.toBe(APP);
  await runInLane(lane.sql, async () => {
    expect(await appOf(() => sql`SELECT current_setting('application_name') AS app`)).toBe(APP);
    expect(await appOf(() => db.execute(q()))).toBe(APP);
    expect(await appOf(() => db.transaction((tx) => tx.execute(q())))).toBe(APP);
    let later: Promise<string> | null = null;
    setTimeout(() => { later = appOf(() => db.execute(q())); }, 0);
    await Bun.sleep(20);
    expect(await later!).toBe(APP);
  });
  // Outside it again, the request pool.
  expect(await appOf(() => db.execute(q()))).not.toBe(APP);
});

dbTest('a statement past the lane\'s deadline is cancelled, in or out of a transaction', async () => {
  const t0 = Date.now();
  await runInLane(lane.sql, async () => {
    await expect((async () => sql`SELECT pg_sleep(5)`)()).rejects.toMatchObject({ code: '57014' });
    await expect(db.transaction((tx) => tx.execute(drizzleSql`SELECT pg_sleep(5)`))).rejects.toBeDefined();
    // The pool is usable after.
    expect((await sql`SELECT 1 AS one`)[0]!.one).toBe(1);
  });
  expect(Date.now() - t0).toBeLessThan(4_000);
});

dbTest('a deadline that fires on a statement queued behind another in its transaction fails the transaction and frees its connection (#5602)', async () => {
  // One connection, so a connection the transaction kept would leave nothing to
  // answer the statement after it. A fresh client: the first statement has a
  // parameter this client never described, so it needs a describe round trip and
  // the transaction's next statement waits in the transaction's own queue.
  const one = makeClient(url, 1, `${APP}-one`, { statementDeadlineMs: 400 });
  const answer = (p: PromiseLike<unknown>, ms = 4_000) => Promise.race([
    Promise.resolve(p).then(() => 'ok', (e: any) => `error ${e?.code ?? e?.message}`),
    Bun.sleep(ms).then(() => 'no answer'),
  ]);
  try {
    const t0 = Date.now();
    // Both deadlines fire together: the head's cancel goes to the server, the
    // queued one's is the driver's own.
    const tx = (one.sql as any).begin((tx: any) => Promise.all([tx`SELECT pg_sleep(${5})`, tx`SELECT 2 AS two`]));
    expect(await answer(tx)).toBe('error 57014');                          // revision 22: no answer
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(await answer((one.sql as any)`SELECT 1 AS one`)).toBe('ok');    // revision 22: no answer
  } finally { await one.sql.end({ timeout: 1 }); }
}, 30_000);
