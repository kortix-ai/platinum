// The default background lane (db/lane.ts setBackgroundLane, db/client.ts syncBackgroundPool, flag
// db.background_pool): with it on, what is sent from OUTSIDE any request scope (a timer, a sweeper, a leader loop)
// runs on the background pool, and everything a request sends stays on the request pool. Driven against the real
// clients, telling the pools apart by application_name, as lane.int.test.ts does.
import { afterAll, expect } from 'bun:test';
import { sql as drizzleSql } from 'drizzle-orm';
import { dbTest } from '../test/integration';
import { db, makeClient, sql, syncBackgroundPool, url } from './client';
import { requestScope } from './backgroundStatements';
import { backgroundLaneOn, runInLane } from './lane';

const BG = `platinum-cp-bg-${process.pid}`;
const LANE_APP = `platinum-cp-bglane-test-${process.pid}`;
const explicit = makeClient(url, 1, LANE_APP);
afterAll(async () => { syncBackgroundPool(false); await explicit.sql.end({ timeout: 2 }); });

const q = () => drizzleSql`SELECT current_setting('application_name') AS app`;
const appOf = async (run: () => Promise<any>) => {
  const rows = await run();
  return (Array.isArray(rows) ? rows[0] : rows?.rows?.[0])?.app as string;
};
const inRequest = <T>(fn: () => Promise<T>) => requestScope.run(true, fn);

dbTest('switched off (the default): background and request statements share the request pool', async () => {
  syncBackgroundPool(false);
  expect(backgroundLaneOn()).toBe(false);
  expect(await appOf(() => sql`SELECT current_setting('application_name') AS app`)).not.toBe(BG);
  expect(await appOf(() => db.execute(q()))).not.toBe(BG);
});

dbTest('switched on: statements from outside any request go to the background pool, a request\'s stay', async () => {
  syncBackgroundPool(true);
  expect(backgroundLaneOn()).toBe(true);
  // Outside any request: raw, drizzle, a transaction, and work it does not await.
  expect(await appOf(() => sql`SELECT current_setting('application_name') AS app`)).toBe(BG);
  expect(await appOf(() => db.execute(q()))).toBe(BG);
  expect(await appOf(() => db.transaction((tx) => tx.execute(q())))).toBe(BG);
  let later: Promise<string> | null = null;
  setTimeout(() => { later = appOf(() => db.execute(q())); }, 0);
  await Bun.sleep(20);
  expect(await later!).toBe(BG);
  // Inside a request: the request pool, including work the request starts and does not await.
  await inRequest(async () => {
    expect(await appOf(() => sql`SELECT current_setting('application_name') AS app`)).not.toBe(BG);
    expect(await appOf(() => db.execute(q()))).not.toBe(BG);
    expect(await appOf(() => db.transaction((tx) => tx.execute(q())))).not.toBe(BG);
    let fromRequest: Promise<string> | null = null;
    setTimeout(() => { fromRequest = appOf(() => db.execute(q())); }, 0);
    await Bun.sleep(20);
    expect(await fromRequest!).not.toBe(BG);
  });
  // An explicit lane still wins over the background lane.
  await runInLane(explicit.sql, async () => {
    expect(await appOf(() => db.execute(q()))).toBe(LANE_APP);
  });
  // Off again: back on the request pool, no restart.
  syncBackgroundPool(false);
  expect(await appOf(() => db.execute(q()))).not.toBe(BG);
});
