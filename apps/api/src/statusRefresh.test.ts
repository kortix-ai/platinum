// The status page's 7-day reads are refreshed at most once per 10 minutes,
// and a FAILED refresh counts. Prod 2026-11-04: the performance read timed out
// at 30 s from 04:00 on, and because only a success was remembered, the next
// status request started it again at once (39 timeouts by 10:30, each one a
// 463 MB read of host_commands on the request pool).
import { afterAll, afterEach, expect, setSystemTime, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STATUS_SNAPSHOT_MAX_AGE_MS, staleWhileRevalidate, statusSnapshotPath } from './status';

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

// A BLUE-GREEN SWAP STARTS A PROCESS WITH NOTHING. Prod 2026-11-06: its first
// performance read hit the statement timeout on a slow database, and the page
// served `performance: null` until the next read, 10 minutes later. The deploy's
// smoke failed on that with both control planes already live.
const dir = mkdtempSync(join(tmpdir(), 'status-snapshot-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const timedOut = async (): Promise<{ v: number }> => { throw new Error('canceling statement due to statement timeout'); };

test('the new colour serves what the old one last loaded while its own first read fails', async () => {
  setSystemTime(T0);
  const path = join(dir, 'swap.json');
  const oldColour = staleWhileRevalidate('t', async () => ({ v: 1 }), path);
  expect(await oldColour()).toEqual({ v: 1 });

  setSystemTime(T0 + 5 * 60_000);
  const newColour = staleWhileRevalidate('t', timedOut, path);
  expect(await newColour()).toEqual({ v: 1 });
});

test('a new colour replaces the saved result with its own load, and saves that', async () => {
  setSystemTime(T0);
  const path = join(dir, 'replace.json');
  await staleWhileRevalidate('t', async () => ({ v: 1 }), path)();

  const next = staleWhileRevalidate('t', async () => ({ v: 2 }), path);
  expect(await next()).toEqual({ v: 1 });  // served at once, the load runs behind it
  await Bun.sleep(0);
  expect(await next()).toEqual({ v: 2 });
  expect(await staleWhileRevalidate('t', timedOut, path)()).toEqual({ v: 2 });
});

test('a result saved before a quiet night is still served by the next colour', async () => {
  // Prod 2026-11-12 01:59: no visitor since 23:36, so the old colour never refreshed it.
  setSystemTime(T0);
  const path = join(dir, 'night.json');
  await staleWhileRevalidate('t', async () => ({ v: 1 }), path)();

  setSystemTime(T0 + 150 * 60_000);
  expect(await staleWhileRevalidate('t', timedOut, path)()).toEqual({ v: 1 });
});

test('a saved result past the age limit is not served', async () => {
  setSystemTime(T0);
  const path = join(dir, 'old.json');
  await staleWhileRevalidate('t', async () => ({ v: 1 }), path)();

  setSystemTime(T0 + STATUS_SNAPSHOT_MAX_AGE_MS + 1);
  expect(await staleWhileRevalidate('t', timedOut, path)()).toBeNull();
});

test('a damaged or absent snapshot is a cold start, not a failure', async () => {
  setSystemTime(T0);
  const path = join(dir, 'torn.json');
  writeFileSync(path, '{"at":17');
  expect(await staleWhileRevalidate('t', timedOut, path)()).toBeNull();
  expect(await staleWhileRevalidate('t', timedOut, join(dir, 'absent.json'))()).toBeNull();
  expect(await staleWhileRevalidate('t', async () => ({ v: 3 }), join(dir, 'no-such-dir', 'x.json'))()).toEqual({ v: 3 });
});

test('the snapshot lives in the state directory, one file per section, and off without one', () => {
  expect(statusSnapshotPath('performance', { STATE_DIRECTORY: '/var/lib/platinum' })).toBe('/var/lib/platinum/status-performance.json');
  expect(statusSnapshotPath('volumes', { STATE_DIRECTORY: '/var/lib/platinum/:/other' })).toBe('/var/lib/platinum/status-volumes.json');
  expect(statusSnapshotPath('performance', {})).toBeNull();
});
