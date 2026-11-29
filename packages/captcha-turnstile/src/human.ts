// Human-shaped pointer motion. Pure functions of a seeded RNG, so they are testable and replayable.

export interface Point { x: number; y: number }
/** One step of a path: where the pointer is, and how long to wait before the next step (ms). */
export interface Step extends Point { dt: number }

export type Rng = () => number;

/** mulberry32: small, fast, good enough for jitter. */
export function rng(seed = (Math.random() * 2 ** 32) >>> 0): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const gauss = (r: Rng) => {
  const u = Math.max(r(), 1e-9), v = r();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
};

/** Fitts's law movement time in ms for a target of `width` px at `dist` px (a=100, b=150 ms/bit). */
export function fittsMs(dist: number, width: number): number {
  return 100 + 150 * Math.log2(dist / Math.max(width, 1) + 1);
}

/** A point inside a box, biased toward its centre (people do not click the exact middle). */
export function aimPoint(box: { x: number; y: number; width: number; height: number }, r: Rng): Point {
  const clamp = (v: number) => Math.max(-0.35, Math.min(0.35, v));
  return {
    x: box.x + box.width * (0.5 + clamp(gauss(r) * 0.12)),
    y: box.y + box.height * (0.5 + clamp(gauss(r) * 0.12)),
  };
}

const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const easeOut = (t: number) => 1 - (1 - t) ** 3;

/**
 * A pointer path from `a` to `b`: a cubic Bezier with control points off the straight line, an
 * ease-in-out speed profile, sub-pixel tremor, and (on longer moves) a small overshoot and correction.
 * Steps are about 8-16 ms apart, the rate a real mouse reports at.
 */
export function movePath(a: Point, b: Point, r: Rng, opts: { targetWidth?: number } = {}): Step[] {
  const dx = b.x - a.x, dy = b.y - a.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 1) return [{ x: b.x, y: b.y, dt: 10 }];
  const total = fittsMs(dist, opts.targetWidth ?? 20) * (0.85 + r() * 0.3);
  const n = Math.max(6, Math.round(total / 12));
  // normal to the line, for the bow of the curve
  const nx = -dy / dist, ny = dx / dist;
  const bow = (r() - 0.5) * Math.min(dist * 0.3, 120);
  const c1 = { x: a.x + dx * 0.3 + nx * bow, y: a.y + dy * 0.3 + ny * bow };
  const c2 = { x: a.x + dx * 0.75 + nx * bow * 0.4, y: a.y + dy * 0.75 + ny * bow * 0.4 };
  const overshoot = dist > 150 && r() < 0.6;
  const end = overshoot ? { x: b.x + dx / dist * (2 + r() * 6), y: b.y + dy / dist * (2 + r() * 6) } : b;
  const out: Step[] = [];
  for (let i = 1; i <= n; i++) {
    const t = easeInOut(i / n), u = 1 - t;
    const x = u ** 3 * a.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t ** 3 * end.x;
    const y = u ** 3 * a.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t ** 3 * end.y;
    const tremor = i < n ? 0.6 : 0;
    out.push({ x: x + gauss(r) * tremor, y: y + gauss(r) * tremor, dt: 8 + r() * 8 });
  }
  if (overshoot) {
    const k = 3 + Math.floor(r() * 3);
    for (let i = 1; i <= k; i++) {
      const t = easeOut(i / k);
      out.push({ x: end.x + (b.x - end.x) * t, y: end.y + (b.y - end.y) * t, dt: 14 + r() * 12 });
    }
  }
  out[out.length - 1] = { ...out[out.length - 1], x: b.x, y: b.y };
  return out;
}

/**
 * A slider drag of `distance` px along x from `start`: fast start, slowing approach, a small overshoot
 * pulled back on most drags, vertical wobble of a pixel or two, and a short dwell before release.
 * The final x is exactly start.x + distance.
 */
export function dragPath(start: Point, distance: number, r: Rng): Step[] {
  const total = 600 + Math.abs(distance) * (2.2 + r() * 1.6);
  const n = Math.max(15, Math.round(total / 14));
  const over = Math.abs(distance) > 40 && r() < 0.7 ? Math.sign(distance) * (3 + r() * 7) : 0;
  const peak = distance + over;
  const out: Step[] = [];
  let wob = 0;
  for (let i = 1; i <= n; i++) {
    const t = easeOut(i / n);
    wob = Math.max(-2.5, Math.min(2.5, wob + gauss(r) * 0.35));
    out.push({ x: start.x + peak * t, y: start.y + wob, dt: 10 + r() * 10 });
  }
  if (over) {
    const k = 4 + Math.floor(r() * 4);
    for (let i = 1; i <= k; i++) {
      out.push({ x: start.x + peak - over * easeOut(i / k), y: start.y + wob * (1 - i / k), dt: 25 + r() * 25 });
    }
  }
  out.push({ x: start.x + distance, y: start.y + wob * 0.3, dt: 120 + r() * 200 }); // dwell before release
  return out;
}
