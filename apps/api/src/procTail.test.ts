// The pace of a process-output tail (procTail.ts). The route-level proof that a
// 1 MB/s process streams byte-exact is in api/sandboxes.processes.test.ts; this
// pins the arithmetic, so a later "simplification" back to a fixed interval and
// window fails here with a number instead of in a load run with a lost megabyte.
//
// Run: cd apps/api && bun test src/procTail.test.ts

import { test, expect } from 'bun:test';
import {
  PROC_TAIL_WINDOW, PROC_TAIL_TARGET_BYTES, PROC_TAIL_FLOOR_MS, PROC_TAIL_MIN_MS, PROC_TAIL_MAX_MS,
  nextTailNapMs,
} from './procTail';

const nap = (bytes: number, sinceLastReadMs: number, stderr = 0) =>
  nextTailNapMs({ stdout: bytes, stderr, window: PROC_TAIL_WINDOW, sinceLastReadMs, quietReads: 0 });
const quiet = (quietReads: number) =>
  nextTailNapMs({ stdout: 0, stderr: 0, window: PROC_TAIL_WINDOW, sinceLastReadMs: 100, quietReads });

test('the window empties a default 256 KiB guest ring in one read', () => {
  expect(PROC_TAIL_WINDOW).toBeGreaterThanOrEqual(256 * 1024);
  // The guest refuses more than 4 MiB per stream per read.
  expect(PROC_TAIL_WINDOW).toBeLessThanOrEqual(4 * 1024 * 1024);
});

test('a stream at or under the old 640 KB/s ceiling polls every 100 ms, exactly as before', () => {
  expect(nap(1, 100)).toBe(PROC_TAIL_MIN_MS);
  expect(nap(20_000, 100)).toBe(PROC_TAIL_MIN_MS);          // 200 KB/s
  expect(nap(PROC_TAIL_TARGET_BYTES, 100)).toBe(PROC_TAIL_MIN_MS);  // 655 KB/s
});

test('a faster stream polls sooner, in proportion to its rate', () => {
  // 1 MB/s: ~65 ms, so ~64 KiB is waiting at each read and 3/4 of the ring is slack.
  expect(nap(100_000, 100)).toBe(66);
  // 2 MB/s: ~33 ms.
  expect(nap(200_000, 100)).toBe(33);
  // The busier of the two streams sets the pace: each has its own ring.
  expect(nap(1_000, 100, 100_000)).toBe(66);
});

test('a pouring stream is held to the floor, so one stream cannot spend the sandbox RPC budget', () => {
  expect(nap(900_000, 100)).toBe(PROC_TAIL_FLOOR_MS);       // 9 MB/s
  expect(1000 / PROC_TAIL_FLOOR_MS).toBeLessThan(50);       // PT_SBX_RPC_RATE default
});

test('a read that filled its window means more is waiting: read again at once', () => {
  expect(nap(PROC_TAIL_WINDOW, 100)).toBe(0);
  expect(nap(0, 100, PROC_TAIL_WINDOW)).toBe(0);
});

test('a quiet stream decays 1.5x per empty read to one read a second, from the SECOND empty read', () => {
  const seen = [1, 2, 3, 4, 5, 6, 7, 8].map(quiet);
  // The first empty read keeps the flowing pace: it is usually the one that raced
  // a process that had not printed yet, and a 150 ms wait there let a 2 MB/s
  // process overflow the 256 KiB ring before the second read.
  expect(seen).toEqual([100, 150, 225, 338, 506, 759, 1000, 1000]);
  expect(PROC_TAIL_MAX_MS).toBe(1000);
});

test('a read right after the last one (a 0 ms span) does not divide by zero', () => {
  expect(nap(10_000, 0)).toBe(PROC_TAIL_FLOOR_MS);
});
