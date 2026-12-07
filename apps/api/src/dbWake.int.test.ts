// Cross-process wakes (dbWake.ts) against real Postgres: a notification from
// another process reaches its handlers and one of this process's own does
// not; a publish goes out through the ordinary pool; the listener proves
// itself with its own ping; a host's held poll here is woken by another
// process's enqueue; and with no listener nothing is sent, so every wait
// keeps its poll.

import { expect, afterAll, afterEach } from 'bun:test';
import postgres from 'postgres';
import { dbTest, DB_READY } from './test/integration';
import { url } from './db/client';
import {
  HOST_WAKE_CHANNEL, dbWakeHealthy, dbWakeOn, dbWakeStats, installHostDbWake, listenUrl, onDbWake, publishDbWake,
  resetDbWakeForTests, selfForTests, startDbWake,
} from './dbWake';
import { armWork, setCrossProcessWakeHook, wakeHost } from './commandWake';

const raw = DB_READY ? postgres(url, { max: 2, idle_timeout: 1 }) : null;
const notifyAs = (from: string, channel: string, d: unknown) => raw!`SELECT pg_notify(${channel}::text, ${JSON.stringify({ from, d })}::text)`;
/** Sent now, unawaited (a postgres.js query runs only once something waits on it). */
const fire = (from: string, channel: string, d: unknown) => { notifyAs(from, channel, d).catch(() => {}); };
const until = async (ok: () => boolean, ms = 3_000) => { const t0 = Date.now(); while (!ok() && Date.now() - t0 < ms) await Bun.sleep(10); return ok(); };

afterEach(async () => { setCrossProcessWakeHook(null); await resetDbWakeForTests(null); });
afterAll(async () => { await raw?.end({ timeout: 2 }); });

dbTest('where the listener connects: PT_DB_LISTEN_URL, else Postgres itself, never a transaction pooler', () => {
  expect(listenUrl({}, 'postgres://u@db:5432/x')).toBe('postgres://u@db:5432/x');
  expect(listenUrl({}, 'postgres://u@pooler:6432/x')).toBeNull();
  expect(listenUrl({ PT_DB_LISTEN_URL: 'postgres://u@db:5432/x' }, 'postgres://u@pooler:6432/x')).toBe('postgres://u@db:5432/x');
  expect(listenUrl({ PT_DB_LISTEN_URL: 'off' }, 'postgres://u@db:5432/x')).toBeNull();
});

dbTest("another process's notification reaches the handlers; this process's own and a malformed one do not", async () => {
  await resetDbWakeForTests(url);
  const got: unknown[] = [];
  onDbWake('pt_test_wake', (d) => got.push(d));
  startDbWake();
  expect(dbWakeOn()).toBe(true);
  // The LISTEN goes out asynchronously: notify until it is up.
  expect(await until(() => { if (!got.length) fire('another-process', 'pt_test_wake', { n: 1 }); return got.length > 0; })).toBe(true);
  await Bun.sleep(100);
  got.length = 0;
  const skipped = dbWakeStats.ownSkipped;
  await notifyAs(selfForTests, 'pt_test_wake', { n: 2 });
  await raw!`SELECT pg_notify('pt_test_wake', 'not json')`;
  await notifyAs('another-process', 'pt_test_wake', { n: 3 });
  expect(await until(() => got.length >= 1)).toBe(true);
  await Bun.sleep(100);
  expect(got).toEqual([{ n: 3 }]);
  expect(dbWakeStats.ownSkipped).toBe(skipped + 1);
  expect(dbWakeStats.badPayload).toBe(1);
});

dbTest('a publish goes out through the pool, and the listener hears its own ping', async () => {
  const heard: string[] = [];
  const l = await raw!.listen('pt_test_pub', (x) => heard.push(x));
  await resetDbWakeForTests(url);
  startDbWake();
  publishDbWake('pt_test_pub', { hello: 'there' });
  expect(await until(() => heard.length > 0)).toBe(true);
  expect(JSON.parse(heard[0]!)).toEqual({ from: selfForTests, d: { hello: 'there' } });
  // The first ping goes 500 ms after the start.
  expect(await until(() => dbWakeHealthy(), 4_000)).toBe(true);
  await l.unlisten();
});

dbTest("a host's held poll here is woken by another process's enqueue; an enqueue with no poll here is handed on", async () => {
  await resetDbWakeForTests(url);
  installHostDbWake();
  startDbWake();
  const hostId = `host_dbwake_${Date.now()}`;
  // Held here; the command was enqueued by another process, whose wakeHost found no waiter of its own.
  const armed = armWork(hostId);
  const woken = armed.wait(8_000);
  const t0 = Date.now();
  let done = false;
  void woken.then(() => { done = true; });
  expect(await until(() => { if (!done) fire('another-process', HOST_WAKE_CHANNEL, hostId); return done; })).toBe(true);
  expect(await woken).toBe(true);
  expect(Date.now() - t0).toBeLessThan(3_000);
  // No poll held here: this process's enqueue goes to the others.
  const heard: string[] = [];
  const l = await raw!.listen(HOST_WAKE_CHANNEL, (x) => heard.push(x));
  wakeHost(`${hostId}-elsewhere`);
  expect(await until(() => heard.length > 0)).toBe(true);
  expect(JSON.parse(heard[0]!).d).toBe(`${hostId}-elsewhere`);
  // A poll held here: the enqueue wakes it in process and sends nothing.
  heard.length = 0;
  const armed2 = armWork(hostId);
  wakeHost(hostId);
  expect(await armed2.wait(1_000)).toBe(true);
  await Bun.sleep(200);
  expect(heard).toEqual([]);
  await l.unlisten();
});

dbTest('with no listener nothing is sent and nothing is healthy: every wait keeps its poll', async () => {
  await resetDbWakeForTests(null);
  installHostDbWake();
  startDbWake();
  expect(dbWakeOn()).toBe(false);
  publishDbWake('pt_test_pub', { x: 1 });
  wakeHost('host_nobody');
  await Bun.sleep(50);
  expect(dbWakeStats.sent).toBe(0);
  expect(dbWakeHealthy()).toBe(false);
});
