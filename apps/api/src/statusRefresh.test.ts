// The status page's 7-day reads are refreshed at most once per 10 minutes,
// and a FAILED refresh counts. Prod 2026-11-04: the performance read timed out
// at 30 s from 04:00 on, and because only a success was remembered, the next
// status request started it again at once (39 timeouts by 10:30, each one a
// 463 MB read of host_commands on the request pool).
import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { staleWhileRevalidate } from './status';

const T0 = new Date('2026-11-04T10:00:00Z').getTime();
afterEach(() => { setSystemTime(); });

test('a refresh that failed is not started again by the next request', async () => {
  setSystemTime(T0);
  let calls = 0;
  const get = staleWhileRevalidate('t', async () => { calls++; throw new Error('canceling statement due to statement timeout'); });
  expect(await get()).toBeNull();
  for (let i = 0; i < 5; i++) {
    setSystemTime(T0 + 31_000 * (i + 1));
    expect(await get()).toBeNull();
  }
  expect(calls).toBe(1);
  setSystemTime(T0 + 10 * 60_000 + 1);
  await get();
  expect(calls).toBe(2);
});

test('a good result is served until the next refresh, and kept when that refresh fails', async () => {
  setSystemTime(T0);
  let calls = 0;
  const get = staleWhileRevalidate('t', async () => { if (++calls > 1) throw new Error('timeout'); return { v: 1 }; });
  expect(await get()).toEqual({ v: 1 });
  setSystemTime(T0 + 5 * 60_000);
  expect(await get()).toEqual({ v: 1 });
  expect(calls).toBe(1);
  setSystemTime(T0 + 10 * 60_000 + 1);
  expect(await get()).toEqual({ v: 1 });   // the refresh runs behind it
  await Bun.sleep(0);
  expect(calls).toBe(2);
  expect(await get()).toEqual({ v: 1 });   // failed: the last good result stays
  setSystemTime(T0 + 10 * 60_000 + 60_000);
  await get();
  expect(calls).toBe(2);                   // and is not retried a minute later
});

test('one refresh at a time', async () => {
  setSystemTime(T0);
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const get = staleWhileRevalidate('t', async () => { calls++; await gate; return 1; });
  const a = get();
  const b = get();
  release();
  expect(await a).toBe(1);
  expect(await b).toBe(1);
  expect(calls).toBe(1);
});
