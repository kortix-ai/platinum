// The Platinum Dev print: a 4 × 4 bento of the homepage's scenes, after the
// Platinum team's original tee design, redrawn for print. Photographic tiles
// are the team's renders of the landing journey (public/brand/supply/tiles);
// the small or flat ones (dither, prompt, grid, paper, lettering) are drawn
// here so the print file stays crisp at 3600 px.
//
//   ┌──────────┬──────────┬──────────┬──────────┐
//   │ compute  │ contour  │ molecules│ grid     │
//   │ unit     │ + circle │          │ one cell │
//   ├──────────┼──────────┼──────────┴──────────┤
//   │ atom     │ quarks   │ PLATINUM / DEV      │
//   ├──────────┼──────────┼──────────┬──────────┤
//   │ dither   │ >        │ Ж paper  │ Pt stone │
//   ├──────────┴──────────┼──────────┼──────────┤
//   │ compute unit, orbit │ plume    │ cube     │
//   └─────────────────────┴──────────┴──────────┘
//   > pt init

import { GENERATORS } from '../_kit/gen';
import { UNB_CAP, UNB_DEV, UNB_PLATINUM } from './unbounded-glyphs';
import { CUTS } from '../_kit/wordmark-geometry.mjs';
import type { Fonts } from './prints';

type C = CanvasRenderingContext2D;

const T = '/brand/supply/tiles';
export const DEV_ASSETS = ['contour', 'molecules', 'atom', 'quarks', 'plume', 'satellite', 'kortix', 'stone', 'cube'].map((n) => `${T}/${n}.jpg`);

/** How the grid is drawn: v1 (the face-centred mark, the drawn lettering) or
 *  the zip hoodie's (the plain filled square, PLATINUM DEV in Unbounded). */
type Style = { plain: boolean; unbounded: boolean };
const V1: Style = { plain: false, unbounded: false };
const ZIP: Style = { plain: true, unbounded: true };

// ── images, loaded once and read synchronously while drawing ─────────────

const loaded = new Map<string, HTMLImageElement>();
const pending = new Map<string, Promise<void>>();

export function loadAssets(srcs: string[]): Promise<void> {
  return Promise.all(srcs.map((src) => {
    let p = pending.get(src);
    if (!p) {
      p = new Promise<void>((res, rej) => {
        const im = new Image();
        im.decoding = 'async';
        im.onload = () => { loaded.set(src, im); res(); };
        im.onerror = rej;
        im.src = src;
      });
      pending.set(src, p);
      p.catch(() => pending.delete(src));
    }
    return p;
  })).then(() => undefined);
}

const tile = (n: string) => loaded.get(`${T}/${n}.jpg`);
/** An image loaded by loadAssets, by src (drop-003.ts reads its photos here). */
export const asset = (src: string) => loaded.get(src);

/** Draw `im` cropped to cover the box, centred on (fx, fy) in 0–1. */
function cover(ctx: C, im: HTMLImageElement | HTMLCanvasElement | undefined, x: number, y: number, w: number, h: number, fx = 0.5, fy = 0.5, zoom = 1) {
  if (!im) { ctx.fillStyle = '#16161a'; ctx.fillRect(x, y, w, h); return; }
  const s = Math.max(w / im.width, h / im.height) * zoom;
  const sw = w / s, sh = h / s;
  const sx = Math.min(im.width - sw, Math.max(0, im.width * fx - sw / 2));
  const sy = Math.min(im.height - sh, Math.max(0, im.height * fy - sh / 2));
  ctx.drawImage(im, sx, sy, sw, sh, x, y, w, h);
}

// ── lettering: PLATINUM / DEV in the drawn wordmark's construction ───────

// D, E, V on the drawn grid (cap 100, 10 u stroke on 5 u centrelines)
const DEV_GLYPHS: Record<string, [number, string]> = {
  D: [84, 'M5 -12V95H54A25 25 0 0 0 79 70V30A25 25 0 0 0 54 5H5'],
  E: [70, 'M70 5H5V95H70M5 50H60'],
  V: [92, 'M0 -14L46 112L92 -14'],
};

function drawn(ctx: C, word: string, x: number, y: number, cap: number, color: string, stroke = 14) {
  const glyphs = { ...CUTS.drawn.glyphs, ...DEV_GLYPHS } as unknown as Record<string, [number, string, [number, number, number, number][]?]>;
  const k = cap / 100, over = (stroke - 10) / 2;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(k, k);
  ctx.beginPath(); ctx.rect(-over, -over, 1e5, 100 + over * 2); ctx.clip();
  ctx.strokeStyle = color; ctx.fillStyle = color;
  ctx.lineWidth = stroke; ctx.lineCap = 'butt'; ctx.lineJoin = 'miter'; ctx.miterLimit = 10;
  let gx = 0;
  for (const ch of word) {
    const [w, d, rects] = glyphs[ch];
    ctx.save(); ctx.translate(gx, 0); ctx.stroke(new Path2D(d));
    for (const [rx, ry, rw, rh] of rects ?? []) ctx.fillRect(rx - over / 2, ry - over / 2, rw + over, rh + over);
    ctx.restore();
    gx += w + CUTS.drawn.gap;
  }
  ctx.restore();
}

function wordWidth(word: string) {
  const glyphs = { ...CUTS.drawn.glyphs, ...DEV_GLYPHS } as unknown as Record<string, [number, string]>;
  return [...word].reduce((s, ch) => s + glyphs[ch][0], 0) + (word.length - 1) * CUTS.drawn.gap;
}

// ── tiles ─────────────────────────────────────────────────────────────────

const INK = '#111114', PAPER = '#f4f4f2', VIOLET = '#8b7bff';

/** The mark: the plain filled square (`plain` kept for existing callers). */
function markAt(ctx: C, cx: number, cy: number, s: number, color: string, _plain = true) {
  ctx.fillStyle = color;
  ctx.fillRect(cx - s / 2, cy - s / 2, s, s);
}

function label(ctx: C, s: string, x: number, y: number, size: number, color: string, F: Fonts, weight = 500, align: CanvasTextAlign = 'left', base: CanvasTextBaseline = 'alphabetic') {
  ctx.font = `${weight} ${size}px ${F.mono}`;
  ctx.fillStyle = color; ctx.textAlign = align; ctx.textBaseline = base;
  (ctx as C & { letterSpacing: string }).letterSpacing = `${size * 0.04}px`;
  ctx.fillText(s, x, y);
  (ctx as C & { letterSpacing: string }).letterSpacing = '0px';
}

function crosshair(ctx: C, cx: number, cy: number, r: number, color: string, lw: number) {
  ctx.strokeStyle = color; ctx.lineWidth = lw;
  ctx.beginPath(); ctx.moveTo(cx - r, cy); ctx.lineTo(cx + r, cy); ctx.moveTo(cx, cy - r); ctx.lineTo(cx, cy + r); ctx.stroke();
}

function computeUnitTile(ctx: C, x: number, y: number, t: number, F: Fonts, plain = false) {
  ctx.fillStyle = PAPER; ctx.fillRect(x, y, t, t);
  markAt(ctx, x + t / 2, y + t * 0.44, t * 0.27, '#0b0b0d', plain);
  label(ctx, 'COMPUTE UNIT', x + t / 2, y + t * 0.74, t * 0.056, '#0b0b0d', F, 500, 'center');
}

function contourTile(ctx: C, x: number, y: number, t: number) {
  cover(ctx, tile('contour'), x, y, t, t, 0.5, 0.5, 1.6);
  ctx.strokeStyle = '#f4f4f7'; ctx.lineWidth = t * 0.008;
  ctx.beginPath(); ctx.arc(x + t * 0.52, y + t * 0.5, t * 0.255, 0, Math.PI * 2); ctx.stroke();
}

function gridTile(ctx: C, x: number, y: number, t: number) {
  ctx.fillStyle = PAPER; ctx.fillRect(x, y, t, t);
  const n = 12, s = t / n;
  ctx.strokeStyle = '#0b0b0d'; ctx.lineWidth = Math.max(1, t * 0.004);
  ctx.beginPath();
  for (let i = 1; i < n; i++) { ctx.moveTo(x + i * s, y); ctx.lineTo(x + i * s, y + t); ctx.moveTo(x, y + i * s); ctx.lineTo(x + t, y + i * s); }
  ctx.stroke();
  ctx.fillStyle = '#0b0b0d';
  ctx.fillRect(x + 7 * s, y + 6 * s, s, s);
}

function quarksTile(ctx: C, x: number, y: number, t: number) {
  cover(ctx, tile('quarks'), x, y, t, t, 0.5, 0.5, 1.05);
  // the original's scanned look: faint scanlines over the scene
  ctx.save();
  ctx.globalAlpha = 0.28; ctx.fillStyle = '#000';
  for (let yy = 0; yy < t; yy += t / 90) ctx.fillRect(x, y + yy, t, t / 180);
  ctx.restore();
}

/** PLATINUM / DEV in outlined Unbounded Light, fitted to the tile's width. */
function letteringUnbounded(ctx: C, x: number, y: number, w: number, t: number) {
  ctx.fillStyle = INK; ctx.fillRect(x, y, w, t);
  // fit the width, unless that would overflow the height (wide bands)
  const pad = t * 0.12, k = Math.min((w - pad * 2) / UNB_PLATINUM.w, (t - pad * 2) / (UNB_CAP * 2.55)), cap = UNB_CAP * k;
  const gap = cap * 0.55, top = y + (t - (cap * 2 + gap)) / 2;
  ctx.fillStyle = PAPER;
  for (const [g, gy] of [[UNB_PLATINUM, top], [UNB_DEV, top + cap + gap]] as const) {
    ctx.save(); ctx.translate(x + pad, gy); ctx.scale(k, k); ctx.fill(new Path2D(g.d)); ctx.restore();
  }
}

function lettering(ctx: C, x: number, y: number, w: number, t: number) {
  ctx.fillStyle = INK; ctx.fillRect(x, y, w, t);
  const pad = t * 0.13, cap = (w - pad * 2) / wordWidth('PLATINUM') * 100;
  const total = cap * 2 + cap * 0.62;
  const top = y + (t - total) / 2;
  drawn(ctx, 'PLATINUM', x + pad, top, cap, PAPER);
  drawn(ctx, 'DEV', x + pad, top + cap * 1.62, cap, PAPER);
}

function ditherTile(ctx: C, x: number, y: number, t: number) {
  ctx.save();
  ctx.translate(x, y);
  ctx.beginPath(); ctx.rect(0, 0, t, t); ctx.clip();
  GENERATORS.dither.draw({ ctx, w: t, h: t, seed: 2026, t: 6, accent: '#7fb7d9' });
  ctx.restore();
}

function promptTile(ctx: C, x: number, y: number, t: number, F: Fonts) {
  ctx.fillStyle = '#18181b'; ctx.fillRect(x, y, t, t);
  label(ctx, '>', x + t / 2, y + t / 2 + t * 0.02, t * 0.3, PAPER, F, 700, 'center', 'middle');
  crosshair(ctx, x + t * 0.86, y + t * 0.1, t * 0.035, PAPER, t * 0.008);
  crosshair(ctx, x + t * 0.11, y + t * 0.89, t * 0.035, PAPER, t * 0.008);
}

function kortixTile(ctx: C, x: number, y: number, t: number) {
  ctx.fillStyle = '#f1efe9'; ctx.fillRect(x, y, t, t);
  // printed-paper texture: a field of tiny ticks
  ctx.save();
  ctx.beginPath(); ctx.rect(x, y, t, t); ctx.clip();
  ctx.strokeStyle = 'rgba(80,76,68,.45)'; ctx.lineWidth = t * 0.0035;
  const s = t / 34;
  ctx.beginPath();
  for (let j = 0; j < 35; j++) for (let i = 0; i < 35; i++) {
    const px = x + i * s + (j % 2 ? s / 2 : 0), py = y + j * s;
    const a = ((i * 7 + j * 13) % 4) * (Math.PI / 4);
    ctx.moveTo(px - Math.cos(a) * s * 0.18, py - Math.sin(a) * s * 0.18);
    ctx.lineTo(px + Math.cos(a) * s * 0.18, py + Math.sin(a) * s * 0.18);
  }
  ctx.stroke();
  ctx.restore();
  const k = tile('kortix');
  if (k) {
    const m = t * 0.56;
    ctx.save();
    ctx.globalCompositeOperation = 'multiply';
    cover(ctx, k, x + (t - m) / 2, y + (t - m) / 2, m, m, 0.5, 0.5, 1.2);
    ctx.restore();
  }
}

function stoneTile(ctx: C, x: number, y: number, t: number, F: Fonts) {
  cover(ctx, darkStone(), x, y, t, t, 0.5, 0.5, 1.2);
  label(ctx, 'Pt', x + t / 2, y + t / 2, t * 0.1, PAPER, F, 700, 'center', 'middle');
}

let stone: HTMLCanvasElement | undefined;
/** The source is a pale, low-contrast stone: stretch its grain around a dark
 *  grey so it reads as a rough slab. Computed once. */
function darkStone() {
  const im = tile('stone');
  if (!im || stone) return stone ?? im;
  const c = document.createElement('canvas');
  c.width = im.width; c.height = im.height;
  const k = c.getContext('2d', { willReadFrequently: true })!;
  k.drawImage(im, 0, 0);
  const d = k.getImageData(0, 0, c.width, c.height);
  const px = d.data, n = px.length / 4;
  let sum = 0, sq = 0;
  for (let i = 0; i < px.length; i += 4) { const v = (px[i] + px[i + 1] + px[i + 2]) / 3; sum += v; sq += v * v; }
  const mean = sum / n, sd = Math.sqrt(Math.max(1, sq / n - mean * mean));
  for (let i = 0; i < px.length; i += 4) {
    const v = (px[i] + px[i + 1] + px[i + 2]) / 3;
    const o = Math.max(8, Math.min(120, 48 + ((v - mean) / sd) * 20));
    px[i] = o; px[i + 1] = o; px[i + 2] = o + 2;
  }
  k.putImageData(d, 0, 0);
  stone = c;
  return c;
}

/** The team's wireframe cube on the violet grain: one sandbox, drawn. */
function cubeTile(ctx: C, x: number, y: number, t: number) {
  cover(ctx, tile('cube'), x, y, t, t, 0.5, 0.5, 1.12);
}

/** The 4 × 4 grid, `size` wide, top-left at (x, y). Gutters stay transparent. */
export function devGrid(ctx: C, x: number, y: number, size: number, F: Fonts, st: Style = V1) {
  const g = size * 0.0025, t = (size - g * 3) / 4;
  const X = (c: number) => x + c * (t + g), Y = (r: number) => y + r * (t + g);
  computeUnitTile(ctx, X(0), Y(0), t, F, st.plain);
  contourTile(ctx, X(1), Y(0), t);
  cover(ctx, tile('molecules'), X(2), Y(0), t, t, 0.5, 0.5, 1.05);
  gridTile(ctx, X(3), Y(0), t);
  cover(ctx, tile('atom'), X(0), Y(1), t, t, 0.5, 0.5, 1.35);
  quarksTile(ctx, X(1), Y(1), t);
  if (st.unbounded) letteringUnbounded(ctx, X(2), Y(1), t * 2 + g, t);
  else lettering(ctx, X(2), Y(1), t * 2 + g, t);
  ditherTile(ctx, X(0), Y(2), t);
  promptTile(ctx, X(1), Y(2), t, F);
  kortixTile(ctx, X(2), Y(2), t);
  stoneTile(ctx, X(3), Y(2), t, F);
  cover(ctx, tile('satellite'), X(0), Y(3), t * 2 + g, t, 0.5, 0.52, 1.05);
  cover(ctx, tile('plume'), X(2), Y(3), t, t, 0.45, 0.6, 1.1);
  cubeTile(ctx, X(3), Y(3), t);
  return t;
}

/** Tee back: the grid edge to edge, `> pt init` beneath it. 1000 × 1130. */
export function devBack(ctx: C, W: number, _H: number, F: Fonts) {
  devGrid(ctx, 0, 0, W, F);
  label(ctx, '> pt init', W * 0.012, W + W * 0.088, W * 0.042, VIOLET, F, 500);
}

/** A2 poster: the grid on ink with a margin, title block below. 1000 × 1414. */
export function devPoster(ctx: C, W: number, H: number, F: Fonts) {
  ctx.fillStyle = '#0e0e10'; ctx.fillRect(0, 0, W, H);
  const m = W * 0.09, size = W - m * 2;
  devGrid(ctx, m, m, size, F);
  const base = m + size;
  label(ctx, '> pt init', m, base + W * 0.075, W * 0.036, VIOLET, F, 500);
  ctx.fillStyle = 'rgba(244,244,247,.18)'; ctx.fillRect(m, H - m * 1.05, size, Math.max(1, W * 0.0012));
  label(ctx, 'PLATINUM.DEV', m, H - m * 0.62, W * 0.016, 'rgba(244,244,247,.7)', F, 500);
  label(ctx, 'THE SANDBOX CLOUD FOR AI AGENTS', W / 2, H - m * 0.62, W * 0.016, 'rgba(244,244,247,.7)', F, 500, 'center');
  label(ctx, 'A2 · 2026', W - m, H - m * 0.62, W * 0.016, 'rgba(244,244,247,.7)', F, 500, 'right');
}

/** Zip hoodie back: the grid with plain squares and Unbounded lettering,
 *  `> pt init` beneath with a violet prompt. 1000 × 1120. */
export function devZipBack(ctx: C, W: number, _H: number, F: Fonts) {
  devGrid(ctx, 0, 0, W, F, ZIP);
  const size = W * 0.042, y = W + W * 0.082;
  label(ctx, '>', W * 0.004, y, size, VIOLET, F, 500);
  label(ctx, 'pt init', W * 0.004 + size * 1.25, y, size, PAPER, F, 500);
}

/** Zip hoodie left chest: the plain filled square alone, pure white, edge to
 *  edge (the print box on the garment sets its size). 400 × 400. */
export function plainChest(ctx: C, W: number) {
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, W);
}

// ── the tiles, one at a time (drop-004.ts recomposes the grid) ───────────

/** The grid's tiles by id, in the order the original reads. */
export const DEV_TILES = [
  'compute', 'contour', 'molecules', 'grid', 'atom', 'quarks', 'lettering', 'dither',
  'prompt', 'kortix', 'stone', 'satellite', 'plume', 'cube',
] as const;
export type DevTile = (typeof DEV_TILES)[number];

/** Draw one tile of the grid into any box: photographic tiles crop to cover
 *  it; drawn tiles render square at the box's larger side, clipped. */
export function devTile(ctx: C, id: DevTile, x: number, y: number, w: number, h: number, F: Fonts) {
  ctx.save();
  ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
  const s = Math.max(w, h), sx = x + (w - s) / 2, sy = y + (h - s) / 2;
  switch (id) {
    case 'compute': ctx.fillStyle = PAPER; ctx.fillRect(x, y, w, h); computeUnitTile(ctx, x + (w - Math.min(w, h)) / 2, y + (h - Math.min(w, h)) / 2, Math.min(w, h), F, true); break;
    case 'contour': contourTile(ctx, sx, sy, s); break;
    case 'molecules': cover(ctx, tile('molecules'), x, y, w, h, 0.5, 0.5, 1.05); break;
    case 'grid': gridTile(ctx, sx, sy, s); break;
    case 'atom': cover(ctx, tile('atom'), x, y, w, h, 0.5, 0.5, 1.35); break;
    case 'quarks': quarksTile(ctx, sx, sy, s); break;
    case 'lettering': letteringUnbounded(ctx, x, y, w, h); break;
    case 'dither': ditherTile(ctx, sx, sy, s); break;
    case 'prompt': ctx.fillStyle = '#18181b'; ctx.fillRect(x, y, w, h); promptTile(ctx, x + (w - Math.min(w, h)) / 2, y + (h - Math.min(w, h)) / 2, Math.min(w, h), F); break;
    case 'kortix': kortixTile(ctx, sx, sy, s); break;
    case 'stone': stoneTile(ctx, sx, sy, s, F); break;
    case 'satellite': cover(ctx, tile('satellite'), x, y, w, h, 0.5, 0.52, 1.05); break;
    case 'plume': cover(ctx, tile('plume'), x, y, w, h, 0.45, 0.6, 1.1); break;
    case 'cube': cubeTile(ctx, sx, sy, s); break;
  }
  ctx.restore();
}
