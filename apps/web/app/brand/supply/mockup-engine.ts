// Photo mockups: a print composited onto a real photograph of a blank
// (public/brand/supply/blanks, all CC0 / public domain, see LICENSES.md).
//
// Per placement:
//   1. perspective-warp the print into a hand-measured quad on the photo
//      (homography, drawn as a fine triangle mesh)
//   2. displace the mesh by the photo's blurred luminance, so the print bends
//      along folds instead of floating flat over them
//   3. shade it by the photo's normalised luminance: wrinkles and shadows
//      darken the ink, highlights lift it; ink also picks up the cotton grain
//   4. mode-specific finish: plotted ink on cotton, raised embroidery with a
//      tiny bevel, opaque vinyl stickers, or ink multiplied into paper
//   5. a 0.4 px blur so the print sits in the photo's focus, not on top of it

import { printCanvas, type PrintKey } from './prints';

export type P = [number, number];
/** TL, TR, BR, BL in blank pixels. */
export type Quad = [P, P, P, P];
export type Mode = 'ink' | 'embroidery' | 'sticker' | 'paper';

export type Placement = {
  print: PrintKey;
  quad: Quad;
  mode: Mode;
  /** vertical sag at the quad's middle as a fraction of its height (cap crowns) */
  bow?: number;
  /** displacement strength, fraction of quad width per unit luminance deviation */
  displace?: number;
  /** keep the print off pixels that aren't the surface (e.g. a pencil on paper) */
  surface?: (r: number, g: number, b: number) => number;
  /** 0–1: how much of the cloth's grain and wash the ink ignores. A small solid
   *  mark printed in plastisol sits on top of the fibres; default 0. */
  solid?: number;
};

export type Blank = { src: string; w: number; h: number; placements: Placement[] };

const imgCache = new Map<string, Promise<HTMLImageElement>>();
function loadImage(src: string) {
  let p = imgCache.get(src);
  if (!p) {
    p = new Promise((res, rej) => {
      const im = new Image();
      im.decoding = 'async';
      im.onload = () => res(im);
      im.onerror = rej;
      im.src = src;
    });
    imgCache.set(src, p);
  }
  return p;
}

// ── homography: unit square → quad ────────────────────────────────────────

function homography(q: Quad) {
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = q;
  const dx1 = x1 - x2, dx2 = x3 - x2, dy1 = y1 - y2, dy2 = y3 - y2;
  const sx = x0 - x1 + x2 - x3, sy = y0 - y1 + y2 - y3;
  const den = dx1 * dy2 - dx2 * dy1;
  const g = (sx * dy2 - dx2 * sy) / den, h = (dx1 * sy - sx * dy1) / den;
  const a = x1 - x0 + g * x1, b = x3 - x0 + h * x3, c = x0;
  const d = y1 - y0 + g * y1, e = y3 - y0 + h * y3, f = y0;
  return (u: number, v: number): P => {
    const w = g * u + h * v + 1;
    return [(a * u + b * v + c) / w, (d * u + e * v + f) / w];
  };
}

/** Draw image triangle (s0,s1,s2) onto destination triangle (d0,d1,d2). */
function tri(ctx: CanvasRenderingContext2D, img: CanvasImageSource, s: P[], d: P[]) {
  const [[u0, v0], [u1, v1], [u2, v2]] = s;
  const [[x0, y0], [x1, y1], [x2, y2]] = d;
  const den = (u1 - u0) * (v2 - v0) - (u2 - u0) * (v1 - v0);
  if (Math.abs(den) < 1e-9) return;
  const a = ((x1 - x0) * (v2 - v0) - (x2 - x0) * (v1 - v0)) / den;
  const b = ((y1 - y0) * (v2 - v0) - (y2 - y0) * (v1 - v0)) / den;
  const c = ((x2 - x0) * (u1 - u0) - (x1 - x0) * (u2 - u0)) / den;
  const dd = ((y2 - y0) * (u1 - u0) - (y1 - y0) * (u2 - u0)) / den;
  const e = x0 - a * u0 - c * v0, f = y0 - b * u0 - dd * v0;
  // expand the clip a hair outward so neighbouring triangles don't seam
  const cx = (x0 + x1 + x2) / 3, cy = (y0 + y1 + y2) / 3;
  const grow = (x: number, y: number): P => {
    const vx = x - cx, vy = y - cy, l = Math.hypot(vx, vy) || 1;
    return [x + (vx / l) * 0.6, y + (vy / l) * 0.6];
  };
  const [g0, g1, g2] = [grow(x0, y0), grow(x1, y1), grow(x2, y2)];
  ctx.save();
  ctx.beginPath(); ctx.moveTo(g0[0], g0[1]); ctx.lineTo(g1[0], g1[1]); ctx.lineTo(g2[0], g2[1]); ctx.closePath(); ctx.clip();
  ctx.transform(a, b, c, dd, e, f);
  ctx.drawImage(img, 0, 0);
  ctx.restore();
}

// ── luminance + shading ───────────────────────────────────────────────────

type Lum = { L: Float32Array; Lb: Float32Array; w: number; h: number };

function luminance(data: Uint8ClampedArray, w: number, h: number): Lum {
  const L = new Float32Array(w * h);
  for (let i = 0, j = 0; i < L.length; i++, j += 4) L[i] = 0.2126 * data[j] + 0.7152 * data[j + 1] + 0.0722 * data[j + 2];
  // box-blur twice (≈ gaussian) for the displacement map
  const blur = (src: Float32Array, r: number) => {
    const tmp = new Float32Array(src.length), out = new Float32Array(src.length);
    for (let y = 0; y < h; y++) {
      let acc = 0;
      for (let x = -r; x <= r; x++) acc += src[y * w + Math.min(w - 1, Math.max(0, x))];
      for (let x = 0; x < w; x++) {
        tmp[y * w + x] = acc / (2 * r + 1);
        acc += src[y * w + Math.min(w - 1, x + r + 1)] - src[y * w + Math.max(0, x - r)];
      }
    }
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let y = -r; y <= r; y++) acc += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (let y = 0; y < h; y++) {
        out[y * w + x] = acc / (2 * r + 1);
        acc += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
      }
    }
    return out;
  };
  const r = Math.max(2, Math.round(Math.min(w, h) / 220));
  return { L, Lb: blur(blur(L, r), r), w, h };
}

function median(L: Float32Array, w: number, x0: number, y0: number, x1: number, y1: number) {
  const vals: number[] = [];
  const step = Math.max(1, Math.round(Math.sqrt(((x1 - x0) * (y1 - y0)) / 4000)));
  for (let y = Math.max(0, y0 | 0); y < y1; y += step) for (let x = Math.max(0, x0 | 0); x < x1; x += step) vals.push(L[y * w + x]);
  vals.sort((a, b) => a - b);
  return vals[vals.length >> 1] || 1;
}

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);

// ── compose ───────────────────────────────────────────────────────────────

async function place(base: CanvasRenderingContext2D, lum: Lum, pl: Placement) {
  const { w, h } = lum;
  const q = pl.quad;
  const xs = q.map((p) => p[0]), ys = q.map((p) => p[1]);
  const pad = 12;
  const bx0 = Math.max(0, Math.floor(Math.min(...xs) - pad)), by0 = Math.max(0, Math.floor(Math.min(...ys) - pad));
  const bx1 = Math.min(w, Math.ceil(Math.max(...xs) + pad)), by1 = Math.min(h, Math.ceil(Math.max(...ys) + pad));
  const qw = Math.hypot(q[1][0] - q[0][0], q[1][1] - q[0][1]);
  const qh = Math.hypot(q[3][0] - q[0][0], q[3][1] - q[0][1]);

  // print at ~1.5× its on-photo size for clean resampling
  const spec = await printCanvas(pl.print, 1);
  const scale = Math.min(4, Math.max(0.5, (Math.max(qw, qh) * 1.5) / Math.max(spec.width, spec.height)));
  const art = scale === 1 ? spec : await printCanvas(pl.print, Math.round(scale * 4) / 4);

  const med = median(lum.L, w, bx0, by0, bx1, by1);
  const H = homography(q);
  const N = 36, amp = (pl.displace ?? 0.012) * qw, bow = (pl.bow ?? 0) * qh;

  // warp into a layer the size of the photo
  const layer = document.createElement('canvas');
  layer.width = w; layer.height = h;
  const lc = layer.getContext('2d')!;
  const grid: P[][] = [];
  for (let j = 0; j <= N; j++) {
    const row: P[] = [];
    for (let i = 0; i <= N; i++) {
      const u = i / N, v = j / N;
      let [x, y] = H(u, v);
      y += bow * Math.sin(Math.PI * u) * (1 - Math.abs(v - 0.5));
      const xi = clamp(Math.round(x), 0, w - 1), yi = clamp(Math.round(y), 0, h - 1);
      const dev = (lum.Lb[yi * w + xi] - med) / med;
      x += dev * amp * 0.6; y += dev * amp;
      row.push([x, y]);
    }
    grid.push(row);
  }
  const AW = art.width, AH = art.height;
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const s00: P = [(i / N) * AW, (j / N) * AH], s10: P = [((i + 1) / N) * AW, (j / N) * AH];
    const s01: P = [(i / N) * AW, ((j + 1) / N) * AH], s11: P = [((i + 1) / N) * AW, ((j + 1) / N) * AH];
    const d00 = grid[j][i], d10 = grid[j][i + 1], d01 = grid[j + 1][i], d11 = grid[j + 1][i + 1];
    tri(lc, art, [s00, s10, s11], [d00, d10, d11]);
    tri(lc, art, [s00, s11, s01], [d00, d11, d01]);
  }

  // shade the layer pixel by pixel inside the bounding box
  const bw = bx1 - bx0, bh = by1 - by0;
  const lay = lc.getImageData(bx0, by0, bw, bh);
  const ld = lay.data;
  const bd = base.getImageData(bx0, by0, bw, bh).data;
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
    const o = (y * bw + x) * 4;
    const a = ld[o + 3];
    if (!a) continue;
    const gi = (by0 + y) * w + (bx0 + x);
    const s = lum.L[gi] / med;
    const grain = (lum.L[gi] - lum.Lb[gi]) / med; // cotton texture, ≈ ±0.1
    let alpha = a / 255, k: number;
    switch (pl.mode) {
      case 'ink': {
        const so = pl.solid ?? 0;
        k = clamp(0.58 + 0.42 * (s + (1 - s) * so * 0.75), 0.4, 1.2);
        alpha *= clamp(0.93 + grain * 0.9 * (1 - so), 0.55, 1);
        break;
      }
      case 'embroidery':
        k = clamp(0.5 + 0.55 * s, 0.38, 1.25);
        break;
      case 'sticker':
        k = clamp(0.72 + 0.32 * s, 0.6, 1.15);
        break;
      case 'paper': {
        // ink multiplies into the paper: darken the photo instead of covering it
        const surf = pl.surface ? pl.surface(bd[o], bd[o + 1], bd[o + 2]) : 1;
        const m = alpha * 0.92 * surf;
        for (let c = 0; c < 3; c++) ld[o + c] = bd[o + c] * (1 - m + m * (ld[o + c] / 255));
        ld[o + 3] = 255;
        continue;
      }
    }
    ld[o] = clamp(ld[o] * k, 0, 255); ld[o + 1] = clamp(ld[o + 1] * k, 0, 255); ld[o + 2] = clamp(ld[o + 2] * k, 0, 255);
    ld[o + 3] = Math.round(alpha * 255);
  }
  lc.clearRect(0, 0, w, h);
  lc.putImageData(lay, bx0, by0);

  if (pl.mode === 'embroidery') {
    // raised thread: a dark under-edge and a light top-edge from the alpha
    const sh = document.createElement('canvas');
    sh.width = w; sh.height = h;
    const sc = sh.getContext('2d')!;
    const px = Math.max(1, qh / 90);
    sc.drawImage(layer, 0, px);
    sc.globalCompositeOperation = 'source-in';
    sc.fillStyle = 'rgba(0,0,0,0.55)'; sc.fillRect(0, 0, w, h);
    base.save(); base.filter = `blur(${px * 0.8}px)`; base.drawImage(sh, 0, 0); base.restore();
  }
  if (pl.mode === 'sticker') {
    base.save();
    base.filter = `blur(${Math.max(1.5, qw / 260)}px)`;
    base.globalAlpha = 0.45;
    base.globalCompositeOperation = 'multiply';
    const sh = document.createElement('canvas');
    sh.width = w; sh.height = h;
    const sc = sh.getContext('2d')!;
    sc.drawImage(layer, 0, Math.max(1, qw / 400));
    sc.globalCompositeOperation = 'source-in';
    sc.fillStyle = '#000'; sc.fillRect(0, 0, w, h);
    base.drawImage(sh, 0, 0);
    base.restore();
  }
  base.save();
  // paper sits in a shallow depth of field; cloth is in focus
  base.filter = pl.mode === 'paper' ? `blur(${Math.max(0.6, qw / 900)}px)` : 'blur(0.4px)';
  base.drawImage(layer, 0, 0);
  base.restore();
}

const outCache = new Map<string, Promise<string>>();

/** Compose a blank with its placements; resolves to an object URL (JPEG). */
export function composeMockup(id: string, blank: Blank): Promise<string> {
  let hit = outCache.get(id);
  if (!hit) {
    hit = (async () => {
      const img = await loadImage(blank.src);
      const c = document.createElement('canvas');
      c.width = blank.w; c.height = blank.h;
      const ctx = c.getContext('2d', { willReadFrequently: true })!;
      ctx.drawImage(img, 0, 0, blank.w, blank.h);
      const lum = luminance(ctx.getImageData(0, 0, blank.w, blank.h).data, blank.w, blank.h);
      for (const pl of blank.placements) await place(ctx, lum, pl);
      const blob = await new Promise<Blob | null>((r) => c.toBlob(r, 'image/jpeg', 0.9));
      return blob ? URL.createObjectURL(blob) : c.toDataURL('image/jpeg', 0.9);
    })();
    outCache.set(id, hit);
    hit.catch(() => outCache.delete(id));
  }
  return hit;
}
