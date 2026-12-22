// The pool floor (PT_DB_POOL_MIN, db/client.ts) keeps the REQUEST pool's connections open. It pings from a
// timer, outside any request, where the lane router sends statements to the background lane: from
// db.background_pool on, the floor warmed the background lane and the request pool stayed at the few
// connections its traffic kept (us-east 2026-12-22: 4 open against a floor of 16).
import { afterAll, afterEach, expect } from 'bun:test';
import postgres from 'postgres';
import { dbTest, DB_READY } from '../test/integration';
import { makeClient, url } from './client';
import { laneRouted, setBackgroundLane, warmRequestPool } from './lane';

const REQ = `platinum-cp-floor-req-${process.pid}`;
const BG = `platinum-cp-floor-bg-${process.pid}`;
const request = DB_READY ? makeClient(url, 6, REQ) : null;
const background = DB_READY ? makeClient(url, 2, BG) : null;
const mon = DB_READY ? postgres(url, { max: 1 }) : null;
const open = async (app: string) => (await mon!`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = ${app}`)[0]!.n as number;

afterEach(() => setBackgroundLane(null, () => true));
afterAll(async () => {
  await request?.sql.end({ timeout: 2 });
  await background?.sql.end({ timeout: 2 });
  await mon?.end({ timeout: 2 });
});

dbTest('the floor opens its connections on the request pool, with a background lane on and outside any request', async () => {
  const routed = laneRouted(request!.sql);
  setBackgroundLane(background!.sql, () => false); // a timer: not in any request
  // What the floor did before: its pings, routed from outside a request, all went to the background lane.
  await Promise.all(Array.from({ length: 6 }, () => routed`select 1`));
  expect(await open(REQ)).toBe(0);
  expect(await open(BG)).toBeGreaterThan(0);
  await warmRequestPool(routed, 6);
  expect(await open(REQ)).toBe(6);
});

dbTest('a failed ping never throws out of the floor', async () => {
  const failing = (() => Promise.reject(new Error('down'))) as unknown as Parameters<typeof warmRequestPool>[0];
  await expect(warmRequestPool(failing, 3)).resolves.toBeUndefined();
});
