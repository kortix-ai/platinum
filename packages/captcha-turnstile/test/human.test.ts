import { describe, expect, test } from 'bun:test';
import { dragPath, movePath, rng, aimPoint } from '../src/human.ts';

describe('movePath', () => {
  test('ends exactly on the target and is not a straight line', () => {
    const r = rng(1);
    const p = movePath({ x: 100, y: 100 }, { x: 600, y: 400 }, r);
    expect(p.at(-1)).toMatchObject({ x: 600, y: 400 });
    // max distance from the straight line
    const dev = Math.max(...p.map((s) => Math.abs((s.x - 100) * 300 - (s.y - 100) * 500) / Math.hypot(500, 300)));
    expect(dev).toBeGreaterThan(1);
    expect(p.length).toBeGreaterThan(10);
  });

  test('takes a Fitts-plausible time (200-1200 ms for a 580 px move to a 24 px target)', () => {
    for (let s = 0; s < 20; s++) {
      const p = movePath({ x: 100, y: 100 }, { x: 600, y: 400 }, rng(s), { targetWidth: 24 });
      const ms = p.reduce((a, b) => a + b.dt, 0);
      expect(ms).toBeGreaterThan(200);
      expect(ms).toBeLessThan(1200);
    }
  });

  test('speed rises then falls (ease in-out), not constant', () => {
    const p = movePath({ x: 0, y: 0 }, { x: 800, y: 0 }, rng(3));
    const v = p.slice(1).map((s, i) => Math.hypot(s.x - p[i].x, s.y - p[i].y) / s.dt);
    const third = Math.floor(v.length / 3);
    const mid = v.slice(third, 2 * third).reduce((a, b) => a + b, 0) / third;
    expect(mid).toBeGreaterThan(v[0] * 1.5);
  });
});

describe('dragPath', () => {
  test('releases exactly at start + distance', () => {
    for (let s = 0; s < 20; s++) {
      const p = dragPath({ x: 50, y: 200 }, 173, rng(s));
      expect(p.at(-1)!.x).toBe(223);
      expect(Math.abs(p.at(-1)!.y - 200)).toBeLessThan(3);
    }
  });
  test('x never goes back past the start and wobble stays within 2.5 px', () => {
    const p = dragPath({ x: 0, y: 0 }, 150, rng(9));
    for (const s of p) { expect(s.x).toBeGreaterThanOrEqual(0); expect(Math.abs(s.y)).toBeLessThanOrEqual(2.5); }
  });
});

test('aimPoint stays inside the box', () => {
  const r = rng(5);
  for (let i = 0; i < 500; i++) {
    const a = aimPoint({ x: 10, y: 20, width: 24, height: 24 }, r);
    expect(a.x).toBeGreaterThan(10); expect(a.x).toBeLessThan(34);
    expect(a.y).toBeGreaterThan(20); expect(a.y).toBeLessThan(44);
  }
});
