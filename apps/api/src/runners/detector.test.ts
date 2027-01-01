import { expect, test } from 'bun:test';
import { CPU_WINDOW_MS, evaluateCpu, prune, type Point } from './detector';

const series = (minutes: number, f: (i: number) => Partial<Point>, stepS = 30): Point[] =>
  Array.from({ length: Math.floor((minutes * 60) / stepS) + 1 }, (_, i) => ({ t: i * stepS * 1000, cpu: 99, ...f(i) }));

test('flat pinned CPU over the window with disk and memory still is mining', () => {
  const v = evaluateCpu(series(21, () => ({ diskMb: 10_000, memMb: 2048 })));
  expect(v.mining).toBe(true);
});

test('without disk or memory, CPU alone must hold twice as long', () => {
  expect(evaluateCpu(series(21, () => ({}))).mining).toBe(false);
  expect(evaluateCpu(series(41, () => ({}))).mining).toBe(true);
});

test('a build is not: a link-phase dip, a growing disk, moving memory, or too short a history', () => {
  expect(evaluateCpu(series(21, (i) => ({ cpu: i % 10 === 9 ? 40 : 99, diskMb: 10_000 }))).why).toBe('cpu not pinned');
  expect(evaluateCpu(series(21, (i) => ({ diskMb: 10_000 + i * 10 }))).why).toBe('busy but build-like: disk growing');
  expect(evaluateCpu(series(21, (i) => ({ memMb: 2048 + (i % 2) * 600 }))).why).toBe('busy but build-like: memory moving');
  expect(evaluateCpu(series(10, () => ({ diskMb: 1 }))).why).toBe('not sustained long enough');
  expect(evaluateCpu(series(1, () => ({}), 30)).why).toBe('too few samples');
});

test('prune keeps what the longest window can look at', () => {
  const pts = series(90, () => ({}));
  const kept = prune(pts);
  expect(kept[0]!.t).toBeGreaterThanOrEqual(pts[pts.length - 1]!.t - CPU_WINDOW_MS * 2 - 60_000);
  expect(evaluateCpu(kept).mining).toBe(true);
});
