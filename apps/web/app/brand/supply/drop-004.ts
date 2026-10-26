// PLATINUM Supply, more designs: (A) the Platinum Dev grid family — the
// team's original 4 × 4 bento recomposed (macro, micro, film strip, spine,
// sleeve, negative on bone, halftone, sixteen single-tile FIGs, posters,
// stickers, cap) — and (B) new dense pieces in the same spirit (changelog,
// status page, model card, the bill, kernel panic). Drawn like prints.ts, on
// transparent canvases, from our own material: the team's tiles
// (dev-print.ts), the kit's generators and hardware images. The specs
// register into prints.ts PRINTS on import, like drop-003.ts.
//
// Every mark is the plain filled square. Light ink for black cotton; `-ink`
// keys for bone and heather.

import { GENERATORS, type GenId } from '../_kit/gen';
import { HARDWARE_IMAGES } from '../_kit/imagery/hardware';
import { IMAGES } from '../_kit/imagery/images';
import { DEV_ASSETS, devGrid, devTile, type DevTile } from './dev-print';
import { PRINTS, type Fonts } from './prints';
import { UNB_CAP, UNB_DEV, UNB_PLATINUM } from './unbounded-glyphs';

type C = CanvasRenderingContext2D;
type LS = C & { letterSpacing: string };

type Pal = { fg: string; dim: string; faint: string; accent: string; ok: string; warn: string; bad: string };
const LIGHT: Pal = { fg: '#ededf0', dim: 'rgba(237,237,240,.62)', faint: 'rgba(237,237,240,.24)', accent: '#8b7bff', ok: '#4dff9a', warn: '#ffb02e', bad: '#ff5b35' };
const DARK: Pal = { fg: '#141416', dim: 'rgba(20,20,22,.66)', faint: 'rgba(20,20,22,.26)', accent: '#4f3fd6', ok: '#127a44', warn: '#a85f00', bad: '#c2361a' };
const PAPER = '#f2f0ea';

// ── small kit ─────────────────────────────────────────────────────────────

const dpu = (ctx: C) => Math.max(1, Math.abs(ctx.getTransform().a));
const off = (w: number, h: number) => {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h));
  return c;
};

function txt(ctx: C, s: string, x: number, y: number, font: string, color: string, align: CanvasTextAlign = 'left', ls = 0, base: CanvasTextBaseline = 'alphabetic') {
  ctx.font = font; ctx.fillStyle = color; ctx.textAlign = align; ctx.textBaseline = base;
  (ctx as LS).letterSpacing = `${ls}px`;
  ctx.fillText(s, x, y);
  (ctx as LS).letterSpacing = '0px';
}

/** Fit `s` into maxW by shrinking the font size; returns the size used. */
function fitTxt(ctx: C, s: string, x: number, y: number, size: number, maxW: number, family: string, weight: number, color: string, align: CanvasTextAlign = 'left', ls = 0) {
  let sz = size;
  for (;;) {
    ctx.font = `${weight} ${sz}px ${family}`;
    (ctx as LS).letterSpacing = `${ls * sz / size}px`;
    if (ctx.measureText(s).width <= maxW || sz < 6) break;
    sz *= 0.95;
  }
  txt(ctx, s, x, y, `${weight} ${sz}px ${family}`, color, align, ls * sz / size);
  return sz;
}

function square(ctx: C, x: number, y: number, s: number, color: string) { ctx.fillStyle = color; ctx.fillRect(x, y, s, s); }

function rule(ctx: C, x0: number, x1: number, y: number, color: string, lw = 1.4) { ctx.fillStyle = color; ctx.fillRect(x0, y - lw / 2, x1 - x0, lw); }

/** PLATINUM / DEV (or one word) in outlined Unbounded Light, cap height `cap`. */
function unb(ctx: C, which: 'PLATINUM' | 'DEV', x: number, y: number, cap: number, color: string) {
  const g = which === 'PLATINUM' ? UNB_PLATINUM : UNB_DEV, k = cap / UNB_CAP;
  ctx.save(); ctx.fillStyle = color; ctx.translate(x, y); ctx.scale(k, k); ctx.fill(new Path2D(g.d)); ctx.restore();
  return g.w * k;
}

const HW = Object.fromEntries(HARDWARE_IMAGES.map((x) => [x.id, x.draw]));
const IMG = Object.fromEntries(IMAGES.map((x) => [x.id, x.draw]));

/** A cell source: a team tile, a kit generator, a hardware or flat image. */
type Cell = { dev: DevTile } | { gen: GenId; seed: number; accent: string } | { hw: string; seed?: number; accent: string } | { img: string; seed?: number; accent: string };

function cell(ctx: C, c: Cell, x: number, y: number, w: number, h: number, F: Fonts) {
  if ('dev' in c) { devTile(ctx, c.dev, x, y, w, h, F); return; }
  const k = dpu(ctx), cw = Math.round(w * k), ch = Math.round(h * k);
  const o = off(cw, ch), g = o.getContext('2d')!;
  if ('gen' in c) GENERATORS[c.gen].draw({ ctx: g, w: cw, h: ch, seed: c.seed, t: 4, accent: c.accent });
  else if ('hw' in c) HW[c.hw]?.(g, cw, ch, c.accent, c.seed ?? 1);
  else IMG[c.img]?.(g, cw, ch, c.accent, c.seed ?? 1);
  ctx.drawImage(o, x, y, w, h);
}

const V = '#8b7bff', CO = '#3d6bff', PH = '#4dff9a';

// ══ A. THE PLATINUM DEV GRID FAMILY ══════════════════════════════════════

// The sixteen FIGs: the grid's fourteen tiles plus two of ours.
export const FIGS: { cell: Cell; name: string; note: string }[] = [
  { cell: { dev: 'compute' }, name: 'Compute unit', note: 'One square, one sandbox.' },
  { cell: { dev: 'contour' }, name: 'Load field', note: 'Where the work piles up.' },
  { cell: { dev: 'molecules' }, name: 'Molecules', note: 'Shared state, bonded.' },
  { cell: { dev: 'grid' }, name: 'One cell', note: 'Of a billion, this one.' },
  { cell: { dev: 'atom' }, name: 'The atom', note: 'Platinum, 78 protons.' },
  { cell: { dev: 'quarks' }, name: 'Quarks', note: 'Below the atom, still computing.' },
  { cell: { dev: 'lettering' }, name: 'Platinum Dev', note: 'The name, in Unbounded.' },
  { cell: { dev: 'dither' }, name: 'Dither', note: 'A planet, sampled.' },
  { cell: { dev: 'prompt' }, name: 'Prompt', note: 'Where every agent starts.' },
  { cell: { dev: 'kortix' }, name: 'Kortix', note: 'The company behind it.' },
  { cell: { dev: 'stone' }, name: 'Pt', note: 'Element 78, as stone.' },
  { cell: { dev: 'satellite' }, name: 'Compute unit, orbit', note: 'The homepage, in orbit.' },
  { cell: { dev: 'plume' }, name: 'Plume', note: 'The engine, firing.' },
  { cell: { dev: 'cube' }, name: 'Cube', note: 'A sandbox on the grain.' },
  { cell: { gen: 'swarm', seed: 16, accent: V }, name: 'Swarm', note: 'Every agent, its own box.' },
  { cell: { hw: 'die-shot', seed: 7, accent: V }, name: 'Die', note: 'One core lit, one sandbox.' },
];

/** 2 × 2 macro: four tiles, huge, PLATINUM DEV and the prompt beneath. 1000 × 1110. */
function macroBack(ctx: C, W: number, _H: number, F: Fonts, p: Pal) {
  const g = W * 0.006, t = (W - g) / 2;
  const four: DevTile[] = ['compute', 'atom', 'plume', 'cube'];
  four.forEach((id, i) => devTile(ctx, id, (i % 2) * (t + g), Math.floor(i / 2) * (t + g), t, t, F));
  const y = W + W * 0.03, cap = W * 0.038;
  const w = unb(ctx, 'PLATINUM', 0, y, cap, p.fg);
  unb(ctx, 'DEV', w + cap * 0.9, y, cap, p.fg);
  ctx.font = `500 ${cap * 1.05}px ${F.mono}`;
  const pw = ctx.measureText('pt init').width, sp = ctx.measureText('> ').width;
  txt(ctx, 'pt init', W, y + cap, `500 ${cap * 1.05}px ${F.mono}`, p.fg, 'right');
  txt(ctx, '>', W - pw - sp, y + cap, `500 ${cap * 1.05}px ${F.mono}`, p.accent);
}

/** 8 × 8 micro grid: sixty-four tiles — the team's, our generators and hardware. 1000 × 1060. */
const MICRO: Cell[] = (() => {
  const devs: DevTile[] = ['compute', 'contour', 'molecules', 'grid', 'atom', 'quarks', 'dither', 'prompt', 'kortix', 'stone', 'satellite', 'plume', 'cube'];
  const gens: [GenId, string][] = [['satellite', V], ['swarm', V], ['lattice', CO], ['boot', PH], ['globe', V], ['contour', PH], ['dither', CO], ['circuit', V], ['ridges', PH], ['streaks', CO], ['rocket', V], ['grain', V]];
  const hw = ['die-shot', 'floorplan', 'traces', 'wafer', 'heatmap', 'exploded'];
  const pool: Cell[] = [
    ...devs.map((d) => ({ dev: d }) as Cell), ...devs.map((d) => ({ dev: d }) as Cell),
    ...gens.map(([g, a], i) => ({ gen: g, seed: 40 + i, accent: a }) as Cell),
    ...gens.map(([g, a], i) => ({ gen: g, seed: 90 + i, accent: a === V ? CO : V }) as Cell),
    ...hw.map((h, i) => ({ hw: h, seed: i + 3, accent: [V, PH, CO][i % 3] }) as Cell),
    ...IMAGES.slice(0, 8).map((x, i) => ({ img: x.id, seed: i + 5, accent: [V, PH, CO, V][i % 4] }) as Cell),
  ];
  // a fixed shuffle so neighbours differ and the print is stable
  let s = 78;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
  return pool.slice(0, 64);
})();
function microBack(ctx: C, W: number, _H: number, F: Fonts, p: Pal) {
  const n = 8, g = W * 0.003, t = (W - g * (n - 1)) / n;
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    const x = c * (t + g), y = r * (t + g);
    if (r === 3 && c >= 2 && c <= 5) { if (c === 2) devTile(ctx, 'lettering', x, y, t * 4 + g * 3, t, F); continue; }
    cell(ctx, MICRO[r * n + c], x, y, t, t, F);
  }
  const y = W + W * 0.045;
  txt(ctx, '64 TILES · ONE GRID', 0, y, `500 ${W * 0.018}px ${F.mono}`, p.dim, 'left', W * 0.003);
  txt(ctx, '> pt init', W, y, `500 ${W * 0.024}px ${F.mono}`, p.accent, 'right');
}

/** A single row across the chest: six tiles. 1000 × 167. */
function stripChest(ctx: C, W: number, H: number, F: Fonts) {
  const ids: DevTile[] = ['compute', 'contour', 'molecules', 'atom', 'plume', 'cube'];
  const g = W * 0.004, t = (W - g * 5) / 6;
  ids.forEach((id, i) => devTile(ctx, id, i * (t + g), 0, t, Math.min(t, H), F));
}

/** Down the spine: seven tiles. 200 × 1430. */
function spineBack(ctx: C, W: number, _H: number, F: Fonts) {
  const ids: DevTile[] = ['compute', 'contour', 'atom', 'quarks', 'dither', 'plume', 'cube'];
  const g = W * 0.02;
  ids.forEach((id, i) => devTile(ctx, id, 0, i * (W + g), W, W, F));
}

/** A sleeve: four tiles and the prompt. 200 × 900. */
function sleeveStrip(ctx: C, W: number, H: number, F: Fonts, p: Pal) {
  const ids: DevTile[] = ['grid', 'molecules', 'stone', 'satellite'];
  const g = W * 0.02;
  ids.forEach((id, i) => devTile(ctx, id, 0, i * (W + g), W, W, F));
  ctx.save(); ctx.translate(W * 0.5, H - W * 0.02); ctx.rotate(-Math.PI / 2);
  txt(ctx, '> pt init', 0, 0, `500 ${W * 0.2}px ${F.mono}`, p.accent, 'left', 0, 'middle');
  ctx.restore();
}

/** The whole grid, offscreen at device resolution (zip style: plain squares, Unbounded). */
function gridCanvas(ctx: C, size: number, F: Fonts) {
  const k = dpu(ctx), px = Math.round(size * k);
  const o = off(px, px), g = o.getContext('2d', { willReadFrequently: true })!;
  g.scale(k, k);
  devGrid(g, 0, 0, size, F, { plain: true, unbounded: true });
  return o;
}

/** The grid as a negative, one ink on bone: light prints, dark drops out. 1000 × 1110. */
function negativeBack(ctx: C, W: number, _H: number, F: Fonts, p: Pal) {
  const o = gridCanvas(ctx, W, F);
  const g = o.getContext('2d', { willReadFrequently: true })!;
  const d = g.getImageData(0, 0, o.width, o.height), px = d.data;
  const ink = p.fg === DARK.fg ? [20, 20, 22] : [237, 237, 240];
  for (let i = 0; i < px.length; i += 4) {
    if (px[i + 3] === 0) continue;
    const L = (0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]) / 255;
    px[i] = ink[0]; px[i + 1] = ink[1]; px[i + 2] = ink[2];
    px[i + 3] = Math.round(255 * Math.pow(L, 1.15) * (px[i + 3] / 255));
  }
  g.putImageData(d, 0, 0);
  ctx.drawImage(o, 0, 0, W, W);
  const y = W + W * 0.075;
  txt(ctx, '> pt init', 0, y, `500 ${W * 0.042}px ${F.mono}`, p.fg);
  txt(ctx, 'NEGATIVE', W, y, `500 ${W * 0.018}px ${F.mono}`, p.dim, 'right', W * 0.004);
}

/** The grid as a one-colour halftone: dots sized by light. 1000 × 1110. */
function halftoneBack(ctx: C, W: number, _H: number, F: Fonts, p: Pal) {
  const cols = 120, s = W / cols;
  const o = off(cols, cols), g = o.getContext('2d', { willReadFrequently: true })!;
  const big = gridCanvas(ctx, W, F);
  g.drawImage(big, 0, 0, cols, cols);
  const px = g.getImageData(0, 0, cols, cols).data;
  // the PLATINUM DEV tile stays type, not dots (devGrid's geometry)
  const gg = W * 0.0025, t = (W - gg * 3) / 4, lx = 2 * (t + gg), ly = t + gg, lw = t * 2 + gg;
  ctx.fillStyle = p.fg;
  ctx.beginPath();
  for (let j = 0; j < cols; j++) for (let i = 0; i < cols; i++) {
    const cx = i * s + s / 2, cy = j * s + s / 2;
    if (cx > lx && cx < lx + lw && cy > ly && cy < ly + t) continue;
    const o4 = (j * cols + i) * 4;
    if (px[o4 + 3] < 40) continue;
    const L = (0.2126 * px[o4] + 0.7152 * px[o4 + 1] + 0.0722 * px[o4 + 2]) / 255;
    const r = s * 0.56 * Math.sqrt(L);
    if (r < s * 0.06) continue;
    ctx.moveTo(i * s + s / 2 + r, j * s + s / 2);
    ctx.arc(i * s + s / 2, j * s + s / 2, r, 0, Math.PI * 2);
  }
  ctx.fill();
  const pad = t * 0.12, k = Math.min((lw - pad * 2) / UNB_PLATINUM.w, (t - pad * 2) / (UNB_CAP * 2.55)), cap = UNB_CAP * k, top = ly + (t - cap * 2.55) / 2;
  unb(ctx, 'PLATINUM', lx + pad, top, cap, p.fg);
  unb(ctx, 'DEV', lx + pad, top + cap * 1.55, cap, p.fg);
  const y = W + W * 0.075;
  txt(ctx, '> pt init', 0, y, `500 ${W * 0.042}px ${F.mono}`, p.fg);
  txt(ctx, `HALFTONE · ${cols} × ${cols}`, W, y, `500 ${W * 0.018}px ${F.mono}`, p.dim, 'right', W * 0.004);
}

/** One FIG, big: the tile, its number and caption. 1000 × 1170. */
const figBack = (n: number) => (ctx: C, W: number, _H: number, F: Fonts, p: Pal) => {
  const f = FIGS[n];
  cell(ctx, f.cell, 0, 0, W, W, F);
  const y = W + W * 0.07;
  square(ctx, 0, y - W * 0.034, W * 0.034, p.fg);
  txt(ctx, `FIG. ${String(n + 1).padStart(2, '0')} / 16`, W * 0.055, y, `600 ${W * 0.034}px ${F.mono}`, p.fg, 'left', W * 0.003);
  txt(ctx, f.name.toUpperCase(), W, y, `500 ${W * 0.026}px ${F.mono}`, p.fg, 'right', W * 0.004);
  txt(ctx, f.note, W, y + W * 0.05, `400 ${W * 0.024}px ${F.mono}`, p.dim, 'right');
  txt(ctx, 'PLATINUM DEV · COLLECT ALL 16', 0, y + W * 0.05, `400 ${W * 0.02}px ${F.mono}`, p.dim, 'left', W * 0.003);
};

/** The index: all sixteen FIGs with numbers and captions. A2, 1000 × 1414. */
function indexPoster(ctx: C, W: number, H: number, F: Fonts) {
  ctx.fillStyle = '#0e0e10'; ctx.fillRect(0, 0, W, H);
  const m = W * 0.07, size = W - m * 2, gap = W * 0.014, t = (size - gap * 3) / 4;
  const cap = W * 0.042;
  const w = unb(ctx, 'PLATINUM', m, m, cap, '#ededf0');
  unb(ctx, 'DEV', m + w + cap * 0.9, m, cap, '#ededf0');
  txt(ctx, 'THE INDEX · SIXTEEN FIGURES', m, m + cap + W * 0.04, `500 ${W * 0.015}px ${F.mono}`, 'rgba(237,237,240,.62)', 'left', W * 0.003);
  const top = m + cap + W * 0.085, row = t + W * 0.052;
  FIGS.forEach((f, i) => {
    const x = m + (i % 4) * (t + gap), y = top + Math.floor(i / 4) * row;
    cell(ctx, f.cell, x, y, t, t, F);
    txt(ctx, `${String(i + 1).padStart(2, '0')}`, x, y + t + W * 0.022, `600 ${W * 0.014}px ${F.mono}`, V);
    fitTxt(ctx, f.name.toUpperCase(), x + W * 0.03, y + t + W * 0.022, W * 0.0125, t - W * 0.03, F.mono, 500, '#ededf0', 'left', W * 0.0015);
  });
  rule(ctx, m, W - m, H - m * 1.05, 'rgba(237,237,240,.18)', Math.max(1, W * 0.0012));
  txt(ctx, '> pt init', m, H - m * 0.6, `500 ${W * 0.018}px ${F.mono}`, V);
  txt(ctx, 'PLATINUM.DEV', W - m, H - m * 0.6, `500 ${W * 0.016}px ${F.mono}`, 'rgba(237,237,240,.7)', 'right', W * 0.003);
}

/** A poster of one design on ink with a title block. 1000 × 1414. */
const posterOf = (art: (ctx: C, W: number, H: number, F: Fonts, p: Pal) => void, artH: number, title: string) => (ctx: C, W: number, H: number, F: Fonts) => {
  ctx.fillStyle = '#0e0e10'; ctx.fillRect(0, 0, W, H);
  const m = W * 0.09, size = W - m * 2, artH2 = artH * size / 1000;
  const top = m + Math.max(0, (H - m * 1.05 - m - artH2) / 2);
  ctx.save(); ctx.translate(m, top); ctx.scale(size / 1000, size / 1000);
  art(ctx, 1000, artH, F, LIGHT);
  ctx.restore();
  rule(ctx, m, W - m, H - m * 1.05, 'rgba(237,237,240,.18)', Math.max(1, W * 0.0012));
  txt(ctx, title, m, H - m * 0.62, `500 ${W * 0.016}px ${F.mono}`, 'rgba(237,237,240,.7)', 'left', W * 0.003);
  txt(ctx, 'PLATINUM.DEV · A2', W - m, H - m * 0.62, `500 ${W * 0.016}px ${F.mono}`, 'rgba(237,237,240,.7)', 'right', W * 0.003);
};

/** A die-cut square sticker of one FIG: white border, tile inside. */
function figSticker(ctx: C, n: number, x: number, y: number, s: number, F: Fonts) {
  const b = s * 0.06;
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,.28)'; ctx.shadowBlur = s * 0.04; ctx.shadowOffsetY = s * 0.015;
  ctx.fillStyle = '#ffffff'; ctx.fillRect(x, y, s, s);
  ctx.restore();
  cell(ctx, FIGS[n].cell, x + b, y + b, s - b * 2, s - b * 2, F);
}

/** A sheet of all sixteen FIG stickers. 1000 × 1100. */
function stickerSheet16(ctx: C, W: number, _H: number, F: Fonts) {
  const s = W * 0.21, gap = (W - s * 4) / 5, r = [0.04, -0.05, 0.02, -0.03, 0.06, -0.02, 0.03, -0.06, 0.05, -0.04, 0.01, -0.05, 0.04, -0.02, 0.06, -0.03];
  for (let i = 0; i < 16; i++) {
    const x = gap + (i % 4) * (s + gap), y = gap + Math.floor(i / 4) * (s + gap * 1.15);
    ctx.save(); ctx.translate(x + s / 2, y + s / 2); ctx.rotate(r[i]);
    figSticker(ctx, i, -s / 2, -s / 2, s, F);
    ctx.restore();
  }
}

/** Nine stickers as they'd land on a laptop lid. 1000 × 1000. */
function laptopFigs(ctx: C, W: number, _H: number, F: Fonts) {
  const lay: [number, number, number, number][] = [
    [0, 90, 120, 0.06], [6, 360, 70, -0.05], [14, 640, 110, 0.04], [4, 120, 420, -0.03],
    [12, 430, 380, 0.07], [3, 700, 430, -0.06], [10, 160, 700, 0.05], [8, 470, 700, -0.04], [15, 730, 720, 0.03],
  ];
  for (const [n, x, y, rot] of lay) {
    const s = W * 0.22;
    ctx.save(); ctx.translate(x * W / 1000 + s / 2, y * W / 1000 + s / 2); ctx.rotate(rot);
    figSticker(ctx, n, -s / 2, -s / 2, s, F);
    ctx.restore();
  }
}

/** Cap front: the plain square, in thread. 400 × 400. */
function capSquare(ctx: C, W: number) { square(ctx, 0, 0, W, '#ffffff'); }

/** Small chest caption: the square and PLATINUM DEV. 400 × 80. */
function chestDev(ctx: C, W: number, H: number, _F: Fonts, p: Pal) {
  square(ctx, 0, 12, 52, p === LIGHT ? '#ffffff' : p.fg);
  const cap = 26, y = (H - cap) / 2;
  const w = unb(ctx, 'PLATINUM', 74, y, cap, p.fg);
  unb(ctx, 'DEV', 74 + w + cap * 0.7, y, cap, p.fg);
  void W;
}

// ══ B. NEW CONCEPTS ═══════════════════════════════════════════════════════

// Changelog: real titles from Platinum's history (git log, Oct 2026), trimmed.
const CHANGES: [string, string, string][] = [
  ['10-22', 'fix', 'build-scratch GC never deletes through a leaked mount'],
  ['10-22', 'fix', 'single-use claims for edge TCP tunnels; 30 s replay windows'],
  ['10-22', 'fix', 'a revoked credential stops working everywhere in about a second'],
  ['10-22', 'fix', 'a sandbox-scoped key can manage its own forks and clones'],
  ['10-22', 'fix', 'template builds cannot reach host-internal addresses'],
  ['10-22', 'fix', 'pin and verify cloud-hypervisor and its build'],
  ['10-22', 'fix', 'keep the platform session out of sandbox previews'],
  ['10-21', 'feat', 'inference on for every org, charged to credits'],
  ['10-21', 'fix', 'inference billed by the same system as every meter'],
  ['10-21', 'fix', 'a breaker opens on a failure rate, not five unlucky 429s'],
  ['10-21', 'perf', 'warm upstream connections; circuit breakers'],
  ['10-21', 'feat', 'record where time-to-first-token goes'],
  ['10-21', 'feat', 'every inference request recorded; capacity-first routing'],
  ['10-21', 'fix', 'aborted streams billed from an estimate'],
  ['10-21', 'feat', 'Inference opens on a usage dashboard'],
  ['10-21', 'fix', 'nothing a caller receives names an upstream'],
  ['10-21', 'feat', 'the model maker’s standard price, all hours, zero retention'],
  ['10-21', 'feat', 'one fixed price per model'],
  ['10-21', 'feat', '/models marks each model zdr: true'],
  ['10-20', 'fix', 'a stranded host fences its old data mount'],
  ['10-20', 'fix', 'domain allowlists start on hosts with no input chain'],
  ['10-20', 'fix', 'a secret bound to a sandbox is trusted by what it runs'],
  ['10-20', 'fix', 'keystrokes typed the instant a terminal opens reach the shell'],
  ['10-19', 'feat', 'curated stateful workflows'],
  ['10-18', 'fix', 'a failed restore falls back to one cold boot'],
  ['10-15', 'fix', 'bake only in pools a template’s sandboxes can land in'],
  ['10-02', 'feat', 'one volume type: commit, pull, file access with no sandbox'],
  ['06-11', 'refactor', 'delete the warm pool: snapshots are files, nothing idles'],
];

function changelogBack(ctx: C, W: number, H: number, F: Fonts, p: Pal) {
  const cap = W * 0.05;
  txt(ctx, 'CHANGELOG', 0, cap, `600 ${cap}px ${F.mono}`, p.fg, 'left', W * 0.004);
  txt(ctx, 'platinum · main · 2026', W, cap, `400 ${W * 0.018}px ${F.mono}`, p.dim, 'right');
  rule(ctx, 0, W, cap + W * 0.025, p.faint, 2);
  const top = cap + W * 0.07, lh = (H - top - W * 0.08) / CHANGES.length, sz = Math.min(W * 0.0215, lh * 0.62);
  const tag = (t: string) => (t === 'feat' ? p.accent : t === 'fix' ? p.fg : p.dim);
  CHANGES.forEach(([d, t, s], i) => {
    const y = top + i * lh + sz;
    txt(ctx, d, 0, y, `400 ${sz}px ${F.mono}`, p.dim);
    txt(ctx, t, W * 0.09, y, `600 ${sz}px ${F.mono}`, tag(t));
    fitTxt(ctx, s, W * 0.21, y, sz, W * 0.79, F.mono, 400, p.fg);
  });
  rule(ctx, 0, W, H - W * 0.05, p.faint, 2);
  square(ctx, 0, H - W * 0.03, W * 0.022, p.fg);
  txt(ctx, 'SHIPPED, NOT ANNOUNCED.', W * 0.035, H - W * 0.011, `500 ${W * 0.018}px ${F.mono}`, p.fg, 'left', W * 0.003);
  txt(ctx, `${CHANGES.length} CHANGES`, W, H - W * 0.011, `400 ${W * 0.018}px ${F.mono}`, p.dim, 'right');
}

// Status page: ninety days of bars per component. Illustrative, no numbers.
const COMPONENTS = ['API', 'Sandboxes · eu-west', 'Templates & builds', 'Volumes', 'Snapshots & forks', 'Egress proxy', 'Inference · DeepSeek', 'Inference · GLM', 'Dashboard', 'Edge & previews'];

function statusBack(ctx: C, W: number, H: number, F: Fonts, p: Pal) {
  square(ctx, 0, 0, W * 0.05, p.ok);
  fitTxt(ctx, 'ALL SYSTEMS OPERATIONAL', W * 0.075, W * 0.042, W * 0.05, W * 0.925, F.mono, 600, p.fg, 'left', W * 0.002);
  txt(ctx, 'ninety days, one bar a day', 0, W * 0.1, `400 ${W * 0.02}px ${F.mono}`, p.dim);
  const top = W * 0.16, rowH = (H - top - W * 0.12) / COMPONENTS.length, days = 90, bw = W / days;
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  COMPONENTS.forEach((c, i) => {
    const y = top + i * rowH;
    txt(ctx, c, 0, y + W * 0.024, `500 ${W * 0.02}px ${F.mono}`, p.fg);
    txt(ctx, 'operational', W, y + W * 0.024, `400 ${W * 0.017}px ${F.mono}`, p.ok, 'right');
    const by = y + W * 0.036, bh = rowH - W * 0.06;
    for (let d = 0; d < days; d++) {
      const r = rnd();
      ctx.fillStyle = r > 0.985 ? p.bad : r > 0.955 ? p.warn : p.ok;
      ctx.fillRect(d * bw + bw * 0.12, by, bw * 0.76, bh);
    }
  });
  const ly = H - W * 0.05;
  [[p.ok, 'operational'], [p.warn, 'degraded'], [p.bad, 'down']].forEach(([col, l], i) => {
    square(ctx, i * W * 0.2, ly - W * 0.018, W * 0.018, col);
    txt(ctx, l, i * W * 0.2 + W * 0.03, ly, `400 ${W * 0.018}px ${F.mono}`, p.dim);
  });
  txt(ctx, 'api.platinum.dev/status.json', W, ly, `400 ${W * 0.018}px ${F.mono}`, p.dim, 'right');
}

// Model card: the two models Platinum Inference serves (inferenceModels.ts).
const MODELS = [
  { name: 'DeepSeek V4.1 Flash', id: 'deepseek-v4.1-flash', maker: 'DeepSeek', reasoning: 'none · low · high · max', price: ['$0.30', '$0.006', '$1.20'] },
  { name: 'GLM 5.3 Flash', id: 'glm-5.3-flash', maker: 'Z.ai', reasoning: 'low · high · max', price: ['$0.15', '$0.03', '$0.50'] },
];

function modelBack(ctx: C, W: number, H: number, F: Fonts, p: Pal) {
  txt(ctx, 'MODEL CARD', 0, W * 0.05, `600 ${W * 0.05}px ${F.mono}`, p.fg, 'left', W * 0.004);
  txt(ctx, 'platinum inference', W, W * 0.05, `400 ${W * 0.02}px ${F.mono}`, p.dim, 'right');
  rule(ctx, 0, W, W * 0.075, p.faint, 2);
  const colW = W / 2 - W * 0.025;
  MODELS.forEach((m, i) => {
    const x = i * (colW + W * 0.05);
    let y = W * 0.15;
    fitTxt(ctx, m.name, x, y, W * 0.04, colW, F.sans, 500, p.fg);
    y += W * 0.04;
    txt(ctx, `${m.maker} · China`, x, y, `400 ${W * 0.019}px ${F.mono}`, p.dim);
    y += W * 0.06;
    const rows: [string, string][] = [
      ['id', m.id], ['context', '1,000,000'], ['max output', '65,536'], ['vision', 'yes'], ['tools', 'yes'],
      ['reasoning', m.reasoning], ['input / 1M', m.price[0]], ['cached / 1M', m.price[1]], ['output / 1M', m.price[2]], ['retention', 'zero'],
    ];
    rows.forEach(([k, v]) => {
      rule(ctx, x, x + colW, y - W * 0.03, p.faint, 1.2);
      txt(ctx, k.toUpperCase(), x, y, `500 ${W * 0.016}px ${F.mono}`, p.dim, 'left', W * 0.002);
      fitTxt(ctx, v, x + colW, y, W * 0.022, colW * 0.62, F.mono, 500, k === 'retention' ? p.accent : p.fg, 'right');
      y += W * 0.068;
    });
  });
  const by = H - W * 0.17;
  rule(ctx, 0, W, by, p.faint, 2);
  txt(ctx, 'base_url = "https://api.platinum.dev/v1/inference"', 0, by + W * 0.05, `400 ${W * 0.021}px ${F.mono}`, p.fg);
  txt(ctx, 'one OpenAI-compatible API · one price per model, at every hour', 0, by + W * 0.09, `400 ${W * 0.018}px ${F.mono}`, p.dim);
  txt(ctx, 'prompts and outputs are never stored or used for training', 0, by + W * 0.125, `400 ${W * 0.018}px ${F.mono}`, p.accent);
}

// The Bill: one agent, two hours, at Platinum's published rates.
// vCPU 9 µ$/s · memory 3 µ$/GiB·s · disk 72 µ$/GB·h · DeepSeek V4.1 Flash per 1M.
const BILL: [string, string, string][] = [
  ['vCPU', '2 × 7,200 s = 14,400 vCPU·s', '$0.1296'],
  ['Memory', '4 GiB × 7,200 s = 28,800 GiB·s', '$0.0864'],
  ['Disk', '10 GB × 2 h = 20 GB·h', '$0.0014'],
  ['Input tokens', '1,200,000 × $0.30 / 1M', '$0.3600'],
  ['Cached tokens', '800,000 × $0.006 / 1M', '$0.0048'],
  ['Output tokens', '90,000 × $1.20 / 1M', '$0.1080'],
];

function billBack(ctx: C, W: number, H: number, F: Fonts) {
  const ink = '#141416', dim = 'rgba(20,20,22,.6)';
  const x0 = W * 0.08, x1 = W * 0.92, bottom = H - W * 0.04;
  ctx.fillStyle = PAPER;
  ctx.beginPath(); ctx.moveTo(x0, 0); ctx.lineTo(x1, 0); ctx.lineTo(x1, bottom);
  const teeth = 24, tw = (x1 - x0) / teeth;
  for (let i = 0; i < teeth; i++) { ctx.lineTo(x1 - tw * (i + 0.5), bottom + W * 0.025); ctx.lineTo(x1 - tw * (i + 1), bottom); }
  ctx.closePath(); ctx.fill();
  const pad = W * 0.06, L = x0 + pad, R = x1 - pad;
  let y = W * 0.1;
  square(ctx, (W - W * 0.05) / 2, y - W * 0.05, W * 0.05, ink);
  y += W * 0.06;
  txt(ctx, 'PLATINUM', W / 2, y, `600 ${W * 0.032}px ${F.mono}`, ink, 'center', W * 0.01);
  y += W * 0.035;
  txt(ctx, 'billed by the second', W / 2, y, `400 ${W * 0.018}px ${F.mono}`, dim, 'center');
  y += W * 0.06;
  const dash = () => { ctx.save(); ctx.strokeStyle = dim; ctx.setLineDash([W * 0.008, W * 0.006]); ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(L, y); ctx.lineTo(R, y); ctx.stroke(); ctx.restore(); y += W * 0.045; };
  dash();
  for (const [k, v] of [['AGENT', 'agent-7f3c'], ['SANDBOX', 'sbx-01k8z'], ['SESSION', '02:00:00'], ['MODEL', 'deepseek-v4.1-flash']]) {
    txt(ctx, k, L, y, `500 ${W * 0.019}px ${F.mono}`, dim, 'left', W * 0.002); txt(ctx, v, R, y, `500 ${W * 0.019}px ${F.mono}`, ink, 'right'); y += W * 0.036;
  }
  y += W * 0.01; dash();
  for (const [k, calc, v] of BILL) {
    txt(ctx, k.toUpperCase(), L, y, `600 ${W * 0.019}px ${F.mono}`, ink, 'left', W * 0.002);
    txt(ctx, v, R, y, `600 ${W * 0.019}px ${F.mono}`, ink, 'right');
    y += W * 0.03;
    fitTxt(ctx, calc, L, y, W * 0.017, R - L, F.mono, 400, dim);
    y += W * 0.05;
  }
  dash();
  txt(ctx, 'TOTAL', L, y + W * 0.015, `600 ${W * 0.034}px ${F.mono}`, ink, 'left', W * 0.004);
  txt(ctx, '$0.69', R, y + W * 0.015, `600 ${W * 0.034}px ${F.mono}`, ink, 'right');
  y += W * 0.075; dash();
  txt(ctx, 'EVERY SECOND, ACCOUNTED FOR.', W / 2, y, `500 ${W * 0.019}px ${F.mono}`, ink, 'center', W * 0.004);
  y += W * 0.035;
  txt(ctx, 'THANK YOU FOR COMPUTING', W / 2, y, `400 ${W * 0.017}px ${F.mono}`, dim, 'center', W * 0.004);
  // a barcode
  y += W * 0.04;
  let s = 3;
  for (let x = W * 0.25; x < W * 0.75;) {
    s = (s * 1103515245 + 12345) % 2147483648;
    const bw = W * (0.002 + (s % 5) * 0.0016);
    ctx.fillStyle = ink; ctx.fillRect(x, y, bw, W * 0.06); x += bw + W * (0.002 + ((s >> 3) % 4) * 0.0014);
  }
}

// Kernel panic: a sandbox's console, booting, then out of everything.
const BOOT: [string, 'n' | 'ok' | 'warn' | 'bad'][] = [
  ['[    0.000000] cloud-hypervisor: booting sandbox sbx-01k8z (2 vCPU, 4 GiB)', 'n'],
  ['[    0.004122] virtio_blk vda: rootfs, reflinked from template pt-base', 'n'],
  ['[    0.004871] virtio_blk vdb: volume "data", always in sync', 'n'],
  ['[    0.012003] virtio_net eth0: egress via proxy, allowlist loaded', 'n'],
  ['[    0.031447] pt-agent: listening on vsock 18047', 'ok'],
  ['[    0.031502] pt-agent: secrets bound: OPENAI_API_KEY (spend only)', 'ok'],
  ['[    0.088190] systemd[1]: reached target Agent', 'ok'],
  ['[    1.204551] agent[211]: plan: fork myself 1,024 times', 'n'],
  ['[    1.204812] pt: fork sbx-01k8z → 1,024 sandboxes', 'ok'],
  ['[    1.991340] agent[211]: plan: fork each fork 1,024 times', 'warn'],
  ['[    2.304019] pt: org spend limit reached (402), forks refused', 'warn'],
  ['[    2.304120] agent[211]: plan: ask for one more GPU', 'warn'],
  ['[    2.304177] agent[211]: plan: ask nicely', 'warn'],
  ['[    2.400001] Kernel panic - not syncing: the agent wants more', 'bad'],
  ['[    2.400002] CPU: 1 PID: 211 Comm: agent Tainted: ambition', 'bad'],
  ['[    2.400003] Call Trace:', 'bad'],
  ['[    2.400004]  ? want_more+0x1b/0x40', 'bad'],
  ['[    2.400005]  ? fork_everything+0x4e/0x1f0', 'bad'],
  ['[    2.400006]  ? one_more_gpu+0x0/0x∞', 'bad'],
  ['[    2.400007] ---[ end Kernel panic ]---', 'bad'],
  ['', 'n'],
  ['$ pt sandbox stop sbx-01k8z', 'ok'],
  ['stopped. billing stopped. state kept.', 'ok'],
];

function panicBack(ctx: C, W: number, H: number, F: Fonts, p: Pal) {
  const bar = W * 0.05;
  ctx.strokeStyle = p.fg; ctx.lineWidth = 2.4; ctx.strokeRect(1.2, 1.2, W - 2.4, H - 2.4);
  ctx.fillStyle = p.fg; ctx.fillRect(0, 0, W, bar);
  const ink = p === LIGHT ? '#0b0b0d' : '#e2dbcb';
  txt(ctx, 'sbx-01k8z — console', W / 2, bar * 0.66, `500 ${bar * 0.42}px ${F.mono}`, ink, 'center');
  [0, 1, 2].forEach((i) => square(ctx, bar * 0.35 + i * bar * 0.55, bar * 0.32, bar * 0.36, ink));
  const pad = W * 0.04, lh = (H - bar - pad * 2) / BOOT.length, sz = Math.min(W * 0.019, lh * 0.66);
  BOOT.forEach(([s, k], i) => {
    const col = k === 'ok' ? p.ok : k === 'warn' ? p.warn : k === 'bad' ? p.bad : p.fg;
    fitTxt(ctx, s, pad, bar + pad + (i + 0.8) * lh, sz, W - pad * 2, F.mono, k === 'bad' ? 600 : 400, col);
  });
}

// ── registry ──────────────────────────────────────────────────────────────

type Draw = (ctx: C, W: number, H: number, F: Fonts, p: Pal) => void;
type Spec = { w: number; h: number; draw: (ctx: C, W: number, H: number, F: Fonts) => void; assets?: string[] };

const SPECS: Record<string, { w: number; h: number; draw: Draw; ink?: boolean }> = {
  'd4-macro-back': { w: 1000, h: 1110, draw: macroBack, ink: true },
  'd4-micro-back': { w: 1000, h: 1060, draw: microBack },
  'd4-sleeve': { w: 200, h: 900, draw: sleeveStrip },
  'd4-negative-back': { w: 1000, h: 1110, draw: negativeBack, ink: true },
  'd4-halftone-back': { w: 1000, h: 1110, draw: halftoneBack, ink: true },
  'd4-chest-dev': { w: 400, h: 80, draw: chestDev, ink: true },
  'd4-changelog-back': { w: 1000, h: 1300, draw: changelogBack, ink: true },
  'd4-status-back': { w: 1000, h: 1150, draw: statusBack, ink: true },
  'd4-model-back': { w: 1000, h: 1250, draw: modelBack, ink: true },
  'd4-panic-back': { w: 1000, h: 1300, draw: panicBack, ink: true },
  ...Object.fromEntries(FIGS.map((_, i) => [`d4-fig-${String(i + 1).padStart(2, '0')}`, { w: 1000, h: 1170, draw: figBack(i) }])),
};

export const D4_PRINTS: Record<string, Spec> = {
  'd4-strip-chest': { w: 1000, h: 167, draw: stripChest, assets: DEV_ASSETS },
  'd4-spine': { w: 200, h: 1430, draw: spineBack, assets: DEV_ASSETS },
  'd4-index-poster': { w: 1000, h: 1414, draw: indexPoster, assets: DEV_ASSETS },
  'd4-macro-poster': { w: 1000, h: 1414, draw: posterOf(macroBack, 1110, 'PLATINUM DEV · MACRO'), assets: DEV_ASSETS },
  'd4-micro-poster': { w: 1000, h: 1414, draw: posterOf(microBack, 1060, 'PLATINUM DEV · 64 TILES'), assets: DEV_ASSETS },
  'd4-sticker-sheet': { w: 1000, h: 1100, draw: stickerSheet16, assets: DEV_ASSETS },
  'd4-laptop': { w: 1000, h: 1000, draw: laptopFigs, assets: DEV_ASSETS },
  'd4-cap-square': { w: 400, h: 400, draw: (c, W) => capSquare(c, W) },
  'd4-bill-back': { w: 1000, h: 1500, draw: billBack },
};
for (const [key, s] of Object.entries(SPECS)) {
  D4_PRINTS[key] = { w: s.w, h: s.h, draw: (c, W, H, F) => s.draw(c, W, H, F, LIGHT), assets: DEV_ASSETS };
  if (s.ink) D4_PRINTS[`${key}-ink`] = { w: s.w, h: s.h, draw: (c, W, H, F) => s.draw(c, W, H, F, DARK), assets: DEV_ASSETS };
}

Object.assign(PRINTS as unknown as Record<string, Spec>, D4_PRINTS);

