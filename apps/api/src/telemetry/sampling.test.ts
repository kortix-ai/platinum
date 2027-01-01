// What makes sampling the same everywhere: the number of an id never changes, and the strict shares lie inside the loose.
import { expect, test } from 'bun:test';
import { MOST, keptTo, sampledOut } from './sampling';

const ids = Array.from({ length: 50_000 }, (_, i) => i.toString(16).padStart(32, '0'));

test('an id has the same share in every process and version: spans of one trace are spread over them', () => {
  expect(['0', '1', 'a', 'f'].map((c) => keptTo(c.repeat(32)))).toEqual([1, 32, 1, 2]);
});

test('of ids that only count up, the half is kept of 2, a quarter of 4 … and those of 4 are among those of 2', () => {
  for (let n = 1; n <= MOST; n *= 2) {
    const kept = ids.filter((t) => keptTo(t) >= n).length;
    expect([n, kept > 0.85 * ids.length / n, kept < 1.15 * ids.length / n]).toEqual([n, true, true]);
  }
  expect(new Set(ids.map(keptTo))).toEqual(new Set([1, 2, 4, 8, 16, 32, 64, 128]));
  expect(sampledOut(4)).toBe('sampled_4');
});
