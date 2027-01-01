// Slider puzzles: find where the piece fits in the background, then drag the handle there like a hand.
//
// Three ways to find the gap, best first:
//  - findGapByDiff: the widget also gives the background without the gap (GeeTest v3 does). Exact.
//  - findGapWithPiece: the piece image has an alpha channel. Match the piece outline against the
//    background's edges (normalized cross-correlation), the classic edge + template-match method.
//  - findGapNoPiece: only the background. The gap's left and right sides are strong vertical edges
//    one piece-width apart.
import { sobel, toGray, alphaMask, maskBounds, type Gray, type Rgba } from './image.ts';
import type { Pointer } from './input.ts';
import { aimPoint, rng, type Point } from './human.ts';

export interface Gap {
  /** Left edge of the gap in background pixels. */
  x: number;
  y: number;
  /** Match quality, method-specific (NCC in [-1,1] for the template method). */
  score: number;
  /** best score minus the best score at least a piece-width away: how unambiguous the match is. */
  margin: number;
}

/** NCC of template t (tw x th) against image g at (ox, oy). Template mean/norm precomputed. */
function nccAt(g: Gray, t: Float32Array, tw: number, th: number, tMean: number, tNorm: number, ox: number, oy: number): number {
  let s = 0, ss = 0, st = 0;
  const n = tw * th;
  for (let y = 0; y < th; y++) {
    const row = (oy + y) * g.width + ox;
    for (let x = 0; x < tw; x++) { const v = g.data[row + x]; s += v; ss += v * v; st += v * t[y * tw + x]; }
  }
  const mean = s / n, varI = ss - n * mean * mean;
  if (varI <= 1e-6 || tNorm <= 1e-6) return 0;
  return (st - n * mean * tMean) / Math.sqrt(varI * tNorm);
}

/**
 * Matches the piece's outline against the background's edge map.
 * `yRange` limits the vertical search (many widgets place the piece at the gap's row already).
 */
export function findGapWithPiece(bg: Rgba, piece: Rgba, opts: { yRange?: [number, number]; minX?: number } = {}): Gap {
  const mask = alphaMask(piece);
  const b = maskBounds(mask, 0.5);
  if (!b) throw new Error('piece has no opaque pixels');
  // outline of the piece = edges of its alpha mask, plus its own image edges inside, weighted lower
  const outline = sobel(mask);
  const inner = sobel(toGray(piece));
  const tw = b.width, th = b.height;
  const t = new Float32Array(tw * th);
  for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
    const i = (b.y + y) * piece.width + b.x + x;
    t[y * tw + x] = outline.data[i] * 255 + 0.15 * inner.data[i] * (mask.data[i] > 0.9 ? 1 : 0);
  }
  let tm = 0; for (const v of t) tm += v; tm /= t.length;
  let tn = 0; for (const v of t) tn += (v - tm) ** 2;
  const e = sobel(toGray(bg));
  const y0 = Math.max(0, opts.yRange?.[0] ?? 0), y1 = Math.min(bg.height - th, opts.yRange?.[1] ?? bg.height - th);
  const x0 = Math.max(0, opts.minX ?? 0), x1 = bg.width - tw;
  const colBest = new Float32Array(Math.max(0, x1 + 1)).fill(-Infinity);
  const colY = new Int32Array(Math.max(0, x1 + 1));
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
    const s = nccAt(e, t, tw, th, tm, tn, x, y);
    if (s > colBest[x]) { colBest[x] = s; colY[x] = y; }
  }
  return pick(colBest, colY, x0, tw, (x) => x - b.x, (y) => y - b.y);
}

function pick(col: Float32Array, colY: Int32Array, x0: number, width: number, mapX: (x: number) => number, mapY: (y: number) => number): Gap {
  let bx = x0;
  for (let x = x0; x < col.length; x++) if (col[x] > col[bx]) bx = x;
  let second = -Infinity;
  for (let x = x0; x < col.length; x++) if (Math.abs(x - bx) >= width * 0.6 && col[x] > second) second = col[x];
  return { x: mapX(bx), y: mapY(colY[bx]), score: col[bx], margin: Number.isFinite(second) ? col[bx] - second : col[bx] };
}

/**
 * Background only: the gap is the window where vertical edges a piece-width apart are strongest.
 * `band` is the piece's rows when known; `minX` skips the piece's start position on the left.
 */
export function findGapNoPiece(bg: Rgba, pieceWidth: number, opts: { band?: [number, number]; minX?: number } = {}): Gap {
  const ex = sobel(toGray(bg), 'x');
  const [r0, r1] = opts.band ?? [0, bg.height];
  const col = new Float32Array(bg.width);
  for (let x = 0; x < bg.width; x++) { let s = 0; for (let y = Math.max(1, r0); y < Math.min(bg.height - 1, r1); y++) s += ex.data[y * bg.width + x]; col[x] = s; }
  // smooth a little: real gap sides are 1-3 px wide after anti-aliasing
  const sm = new Float32Array(bg.width);
  for (let x = 1; x < bg.width - 1; x++) sm[x] = (col[x - 1] + 2 * col[x] + col[x + 1]) / 4;
  const w = Math.round(pieceWidth);
  const score = new Float32Array(Math.max(0, bg.width - w)).fill(-Infinity);
  const ys = new Int32Array(score.length).fill(r0);
  let mean = 0; for (const v of sm) mean += v; mean /= sm.length || 1;
  for (let x = Math.max(1, opts.minX ?? 0); x < score.length - 1; x++) {
    // allow +-2 px on the right side for rounding of the piece width
    let right = 0; for (let d = -2; d <= 2; d++) right = Math.max(right, sm[x + w + d] ?? 0);
    score[x] = (Math.min(sm[x], right) / (mean || 1));
  }
  return pick(score, ys, Math.max(1, opts.minX ?? 0), w, (x) => x, (y) => y);
}

/** Two renders of the same background, one with the gap cut: the gap is where they differ most. */
export function findGapByDiff(full: Rgba, withGap: Rgba, opts: { threshold?: number; minX?: number } = {}): Gap {
  if (full.width !== withGap.width || full.height !== withGap.height) throw new Error('images differ in size');
  const t = opts.threshold ?? 60;
  const col = new Float32Array(full.width);
  for (let y = 0; y < full.height; y++) for (let x = opts.minX ?? 0; x < full.width; x++) {
    const i = (y * full.width + x) * 4;
    const d = Math.abs(full.data[i] - withGap.data[i]) + Math.abs(full.data[i + 1] - withGap.data[i + 1]) + Math.abs(full.data[i + 2] - withGap.data[i + 2]);
    if (d > t) col[x]++;
  }
  const peak = Math.max(...col);
  // left edge: first column with a substantial share of the peak count
  let x = opts.minX ?? 0; while (x < col.length && col[x] < peak * 0.3) x++;
  return { x, y: 0, score: peak, margin: peak };
}

/**
 * Drags a slider handle `distance` CSS px to the right with a human profile.
 * `handle` is the handle's box in page viewport CSS px.
 */
export async function dragSlider(pointer: Pointer, handle: { x: number; y: number; width: number; height: number }, distance: number, seed?: number): Promise<Point> {
  const r = rng(seed);
  const at = aimPoint({ x: handle.x + handle.width * 0.25, y: handle.y + handle.height * 0.25, width: handle.width * 0.5, height: handle.height * 0.5 }, r);
  await pointer.moveTo(at, { targetWidth: handle.width });
  await new Promise((res) => setTimeout(res, 120 + r() * 250));
  await pointer.drag(distance);
  return pointer.position;
}
