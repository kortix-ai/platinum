// PLATINUM Supply, drop 003 "Sixteen Futures": dense, collage-style prints.
// Every print is drawn here on a transparent canvas, like prints.ts, from
// our own material only: the kit's generators and hardware images, the team's
// homepage renders (public/brand/supply/tiles) and four NASA public-domain
// photographs (public/brand/supply/drop003, see blanks/LICENSES.md).
//
// Each print exists in light ink (for black cotton) and, where the garment
// comes in a light colourway, dark ink: the `-ink` key. The specs register
// themselves into prints.ts PRINTS on import, so printCanvas, the mockup
// engine and the print-file download work on them unchanged.

import { GENERATORS, rgba, rng, type GenId } from '../_kit/gen';
import { HARDWARE_IMAGES } from '../_kit/imagery/hardware';
import { IMAGES } from '../_kit/imagery/images';
import { asset } from './dev-print';
import { PRINTS, syncText, syncWidth, type Fonts } from './prints';

type C = CanvasRenderingContext2D;
type LS = C & { letterSpacing: string };

// ── palettes: light ink on black cotton, dark ink on bone and heather ─────

type Pal = { fg: string; dim: string; faint: string; accent: string; ground: string };
const LIGHT: Pal = { fg: '#ededf0', dim: 'rgba(237,237,240,.62)', faint: 'rgba(237,237,240,.28)', accent: '#8b7bff', ground: '#0b0b0d' };
const DARK: Pal = { fg: '#141416', dim: 'rgba(20,20,22,.66)', faint: 'rgba(20,20,22,.3)', accent: '#4f3fd6', ground: '#e2dbcb' };
const EMBER = '#ff5b35';
const PHOSPHOR = '#4dff9a';
const COBALT = '#3d6bff';

// ── assets ────────────────────────────────────────────────────────────────

const PH = '/brand/supply/drop003';
const TI = '/brand/supply/tiles';
const PHOTOS = ['marble', 'earthrise', 'citylights', 'launch'];
const TILES = ['satellite', 'plume', 'molecules', 'atom', 'quarks', 'contour'];
export const DROP3_ASSETS = [...PHOTOS.map((n) => `${PH}/${n}.jpg`), ...TILES.map((n) => `${TI}/${n}.jpg`)];

/** A source for a picture: a photo, a team render, a kit generator or a kit image. */
type Src =
  | { photo: string; fx?: number; fy?: number; zoom?: number }
  | { tile: string; fx?: number; fy?: number; zoom?: number }
  | { gen: GenId; seed: number; accent: string }
  | { hw: string; seed?: number; accent: string }
  | { img: string; seed?: number; accent: string };

const HW = Object.fromEntries(HARDWARE_IMAGES.map((x) => [x.id, x.draw]));
const IMG = Object.fromEntries(IMAGES.map((x) => [x.id, x.draw]));

/** Device pixels per print unit: renderPrint scales the context first. */
const dpu = (ctx: C) => Math.max(1, Math.abs(ctx.getTransform().a));

const off = (w: number, h: number) => {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h));
  return c;
};

/** Draw `im` cropped to cover the box, centred on (fx, fy). */
function cover(ctx: C, im: CanvasImageSource & { width: number; height: number }, x: number, y: number, w: number, h: number, fx = 0.5, fy = 0.5, zoom = 1) {
  const s = Math.max(w / im.width, h / im.height) * zoom;
  const sw = w / s, sh = h / s;
  const sx = Math.min(im.width - sw, Math.max(0, im.width * fx - sw / 2));
  const sy = Math.min(im.height - sh, Math.max(0, im.height * fy - sh / 2));
  ctx.drawImage(im, sx, sy, sw, sh, x, y, w, h);
}

/** Paint a source into a box. Generated pictures render at device resolution. */
function pic(ctx: C, src: Src, x: number, y: number, w: number, h: number) {
  ctx.save();
  ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
  if ('photo' in src || 'tile' in src) {
    const im = 'photo' in src ? asset(`${PH}/${src.photo}.jpg`) : asset(`${TI}/${src.tile}.jpg`);
    if (im) cover(ctx, im, x, y, w, h, src.fx, src.fy, src.zoom);
    else { ctx.fillStyle = '#16161a'; ctx.fillRect(x, y, w, h); }
  } else {
    const k = dpu(ctx), cw = Math.round(w * k), ch = Math.round(h * k);
    const c = off(cw, ch), g = c.getContext('2d')!;
    if ('gen' in src) GENERATORS[src.gen].draw({ ctx: g, w: cw, h: ch, seed: src.seed, t: 4, accent: src.accent });
    else if ('hw' in src) HW[src.hw]?.(g, cw, ch, src.accent, src.seed ?? 1);
    else IMG[src.img]?.(g, cw, ch, src.accent, src.seed ?? 1);
    ctx.drawImage(c, x, y, w, h);
  }
  ctx.restore();
}

// ── type ──────────────────────────────────────────────────────────────────

const fam = (v: string, fb: string) => {
  const el = document.querySelector('.bb') ?? document.body;
  const x = getComputedStyle(el).getPropertyValue(v).trim();
  return x ? `${x}, ${fb}` : fb;
};
const unbounded = () => fam('--font-unbounded', "'Unbounded', sans-serif");
const SERIF = "'STIX Two Text', 'Times New Roman', Times, serif";

function txt(ctx: C, s: string, x: number, y: number, font: string, color: string, align: CanvasTextAlign = 'left', ls = 0, base: CanvasTextBaseline = 'alphabetic') {
  ctx.font = font; ctx.fillStyle = color; ctx.textAlign = align; ctx.textBaseline = base;
  (ctx as LS).letterSpacing = `${ls}px`;
  ctx.fillText(s, x, y);
  (ctx as LS).letterSpacing = '0px';
}

/** Word-wrap `s` to `maxW` in the current font. */
function wrap(ctx: C, s: string, maxW: number) {
  const out: string[] = []; let cur = '';
  for (const w of s.split(' ')) {
    const t = cur ? `${cur} ${w}` : w;
    if (ctx.measureText(t).width > maxW && cur) { out.push(cur); cur = w; } else cur = t;
  }
  if (cur) out.push(cur);
  return out;
}

/** A dense block of small text, wrapped; returns its height. */
function para(ctx: C, s: string, x: number, y: number, maxW: number, size: number, font: string, color: string, lh = 1.35) {
  ctx.font = `400 ${size}px ${font}`;
  const lines = wrap(ctx, s, maxW);
  lines.forEach((l, i) => txt(ctx, l, x, y + i * size * lh, `400 ${size}px ${font}`, color, 'left', 0, 'top'));
  return lines.length * size * lh;
}

function hair(ctx: C, pts: [number, number][], color: string, lw = 1.4, dash?: number[]) {
  ctx.save(); ctx.strokeStyle = color; ctx.lineWidth = lw; ctx.lineCap = 'butt'; ctx.lineJoin = 'miter';
  if (dash) ctx.setLineDash(dash);
  ctx.beginPath(); pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.stroke(); ctx.restore();
}

function frame(ctx: C, x: number, y: number, w: number, h: number, color: string, lw = 1.4) {
  ctx.save(); ctx.strokeStyle = color; ctx.lineWidth = lw; ctx.strokeRect(x, y, w, h); ctx.restore();
}

/** The plain filled square, the logo's symbol. */
function square(ctx: C, x: number, y: number, s: number, color: string) {
  ctx.fillStyle = color; ctx.fillRect(x, y, s, s);
}

/** A small footer: the square, a title left and a note right. */
function foot(ctx: C, x0: number, x1: number, y: number, title: string, note: string, F: Fonts, p: Pal) {
  square(ctx, x0, y - 15, 18, p.fg);
  txt(ctx, title, x0 + 30, y, `500 15px ${F.mono}`, p.fg, 'left', 2.4);
  txt(ctx, note, x1, y, `400 13px ${F.mono}`, p.dim, 'right', 2);
}

// ── 1. Sixteen Futures ────────────────────────────────────────────────────
// A 4 × 4 field of futures for compute, read like a chart: up is more agents,
// right is more state. Each tile is captioned the way a museum label would be
// if the museum were a datacenter.

type Cell = { src: Src; cap: string };
const V = '#8b7bff';
const SIXTEEN: Cell[] = [
  { src: { photo: 'citylights', fx: 0.56, zoom: 1.6 }, cap: 'Inference Without Memory For Every Mind On Earth' },
  { src: { gen: 'boot', seed: 9, accent: PHOSPHOR }, cap: 'Ten Billion Throwaway Computers Per Second' },
  { src: { gen: 'swarm', seed: 4, accent: V }, cap: 'Planetary Swarm Forked From One Snapshot' },
  { src: { photo: 'marble' }, cap: 'One Volume Shared By The Whole Species' },
  { src: { gen: 'streaks', seed: 31, accent: PHOSPHOR }, cap: 'Stateless Oracles Answering Into The Void' },
  { src: { gen: 'lattice', seed: 78, accent: V }, cap: 'Recursive Sandbox Inside A Sandbox Inside A Sandbox' },
  { src: { hw: 'wafer', seed: 3, accent: EMBER }, cap: 'Every GPU On Earth, Forked' },
  { src: { gen: 'ridges', seed: 12, accent: COBALT }, cap: 'Civilisation-Scale Commit History' },
  { src: { img: 'halftone', seed: 7, accent: V }, cap: 'Disposable Minds Billed By The Second' },
  { src: { gen: 'circuit', seed: 21, accent: EMBER }, cap: 'Agents Negotiating Egress With Other Agents' },
  { src: { hw: 'rack', seed: 5, accent: PHOSPHOR }, cap: 'The Datacenter As One Continuous Computer' },
  { src: { tile: 'atom' }, cap: 'Memory Palace Mounted At /data' },
  { src: { tile: 'plume', fy: 0.45 }, cap: 'One Agent, One Box, Launched And Forgotten' },
  { src: { tile: 'molecules' }, cap: 'Solitary Model, Zero Retention, Pure Present' },
  { src: { hw: 'exploded', seed: 2, accent: V }, cap: 'Lone Agent Disassembling Its Own Sandbox' },
  { src: { photo: 'earthrise', fx: 0.56, fy: 0.56, zoom: 2.3 }, cap: 'The Last Agent Keeps Its Snapshot Forever' },
];

/** A captioned tile: picture, a light veil, white label with a soft shadow. */
function tile(ctx: C, c: Cell, x: number, y: number, s: number, F: Fonts) {
  pic(ctx, c.src, x, y, s, s);
  ctx.fillStyle = 'rgba(0,0,0,0.22)'; ctx.fillRect(x, y, s, s);
  const size = s * 0.085;
  ctx.font = `700 ${size}px ${F.sans}`;
  const lines = wrap(ctx, c.cap, s * 0.8);
  const lh = size * 1.1, top = y + s / 2 - (lines.length * lh) / 2 + lh * 0.78;
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.95)'; ctx.shadowBlur = size * 0.5;
  ctx.lineWidth = size * 0.16; ctx.strokeStyle = 'rgba(0,0,0,0.85)'; ctx.lineJoin = 'round';
  lines.forEach((l, i) => {
    ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
    ctx.strokeText(l, x + s / 2, top + i * lh);
    ctx.fillStyle = '#ffffff'; ctx.fillText(l, x + s / 2, top + i * lh);
  });
  ctx.restore();
}

function sixteenGrid(ctx: C, x0: number, y0: number, side: number, F: Fonts) {
  const gap = side * 0.004, s = (side - gap * 3) / 4;
  SIXTEEN.forEach((c, i) => tile(ctx, c, x0 + (i % 4) * (s + gap), y0 + Math.floor(i / 4) * (s + gap), s, F));
}

function sixteenBack(ctx: C, W: number, H: number, F: Fonts, p: Pal) {
  const side = 800, x0 = (W - side) / 2, y0 = 92;
  const ax = `400 34px ${F.sans}`;
  txt(ctx, 'one billion agents', W / 2, y0 - 26, ax, p.fg, 'center', -0.4);
  txt(ctx, 'one agent', W / 2, y0 + side + 50, ax, p.fg, 'center', -0.4);
  ctx.save(); ctx.translate(x0 - 30, y0 + side / 2); ctx.rotate(-Math.PI / 2);
  txt(ctx, 'stateless', 0, 0, ax, p.fg, 'center', -0.4); ctx.restore();
  ctx.save(); ctx.translate(x0 + side + 30, y0 + side / 2); ctx.rotate(Math.PI / 2);
  txt(ctx, 'stateful', 0, 0, ax, p.fg, 'center', -0.4); ctx.restore();
  sixteenGrid(ctx, x0, y0, side, F);
  foot(ctx, x0, x0 + side, H - 24, 'SIXTEEN FUTURES OF COMPUTE', 'PLATINUM · SUPPLY', F, p);
}

function sixteenPoster(ctx: C, W: number, H: number, F: Fonts) {
  const p = LIGHT;
  ctx.fillStyle = '#0d0d10'; ctx.fillRect(0, 0, W, H);
  const side = 760, x0 = (W - side) / 2, y0 = 170;
  syncText(ctx, 'SIXTEEN FUTURES', x0, 64, 34, p.fg);
  txt(ctx, 'OF COMPUTE, ARRANGED BY HOW MANY AGENTS AND HOW MUCH THEY REMEMBER', x0, 128, `500 12px ${F.mono}`, p.dim, 'left', 2);
  const ax = `400 26px ${F.sans}`;
  txt(ctx, 'one billion agents', W / 2, y0 - 16, ax, p.fg, 'center');
  txt(ctx, 'one agent', W / 2, y0 + side + 38, ax, p.fg, 'center');
  ctx.save(); ctx.translate(x0 - 22, y0 + side / 2); ctx.rotate(-Math.PI / 2); txt(ctx, 'stateless', 0, 0, ax, p.fg, 'center'); ctx.restore();
  ctx.save(); ctx.translate(x0 + side + 22, y0 + side / 2); ctx.rotate(Math.PI / 2); txt(ctx, 'stateful', 0, 0, ax, p.fg, 'center'); ctx.restore();
  sixteenGrid(ctx, x0, y0, side, F);
  const by = y0 + side + 110;
  hair(ctx, [[x0, by], [x0 + side, by]], p.faint, 1);
  para(ctx, 'Sixteen ways the AI agent cloud could go, read like a chart: up is more agents, right is more state. Sandboxes, volumes and inference sit everywhere on it.',
    x0, by + 22, 430, 14, F.sans, p.dim, 1.45);
  square(ctx, x0 + side - 22, by + 24, 22, p.fg);
  txt(ctx, 'PLATINUM.DEV', x0 + side - 34, by + 42, `500 13px ${F.mono}`, p.fg, 'right', 2.4);
  foot(ctx, x0, x0 + side, H - 46, 'PLATINUM SUPPLY', 'A2 · 420 × 594 MM', F, p);
}

// ── 2. Agent Lab ──────────────────────────────────────────────────────────
// A research-notebook collage across the back: a planet at night, agents in a
// hierarchy, a swarm on one volume, a photo strip, and short true notes.

function tree(ctx: C, x: number, y: number, w: number, labels: string[][], F: Fonts, p: Pal, lw = 1.4) {
  // labels[0] is the root row, labels[1] its children, labels[2] grandchildren
  const rows = labels.length, dy = 46;
  const pos: [number, number][][] = labels.map((row, r) => row.map((_, i) => [x + (w * (i + 0.5)) / row.length, y + r * dy]));
  for (let r = 1; r < rows; r++) {
    pos[r].forEach(([cx, cy], i) => {
      const parent = pos[r - 1][Math.min(pos[r - 1].length - 1, Math.floor((i * pos[r - 1].length) / pos[r].length))];
      hair(ctx, [[parent[0], parent[1] + 9], [parent[0], cy - 22], [cx, cy - 22], [cx, cy - 9]], p.fg, lw);
    });
  }
  labels.forEach((row, r) => row.forEach((l, i) => {
    const [cx, cy] = pos[r][i];
    ctx.font = `500 10px ${F.mono}`;
    const tw = ctx.measureText(l).width + 12;
    ctx.fillStyle = p.ground; ctx.fillRect(cx - tw / 2, cy - 9, tw, 18);
    frame(ctx, cx - tw / 2, cy - 9, tw, 18, p.fg, lw * 0.8);
    txt(ctx, l, cx, cy + 3.5, `500 10px ${F.mono}`, p.fg, 'center', 0.5);
  }));
}

/** Sandboxes as nodes around one shared volume, hairline links. */
function swarmNet(ctx: C, x: number, y: number, s: number, p: Pal, lw = 1.4) {
  const cx = x + s / 2, cy = y + s / 2, r = rng(78);
  const nodes: [number, number][] = [];
  for (let ring = 0; ring < 3; ring++) {
    const n = 6 + ring * 5, R = s * (0.18 + ring * 0.15);
    for (let i = 0; i < n; i++) { const a = (i / n) * Math.PI * 2 + ring * 0.4; nodes.push([cx + Math.cos(a) * R, cy + Math.sin(a) * R]); }
  }
  ctx.save(); ctx.strokeStyle = p.fg; ctx.lineWidth = lw * 0.7; ctx.beginPath();
  nodes.forEach(([nx, ny]) => { ctx.moveTo(cx, cy); ctx.lineTo(nx, ny); });
  nodes.forEach(([nx, ny], i) => { const [mx, my] = nodes[(i + 1 + Math.floor(r() * 3)) % nodes.length]; if (r() < 0.4) { ctx.moveTo(nx, ny); ctx.lineTo(mx, my); } });
  ctx.stroke(); ctx.restore();
  nodes.forEach(([nx, ny], i) => {
    const k = 7;
    ctx.fillStyle = p.ground; ctx.fillRect(nx - k / 2, ny - k / 2, k, k);
    if (i % 7 === 0) { ctx.fillStyle = p.accent; ctx.fillRect(nx - k / 2, ny - k / 2, k, k); } else frame(ctx, nx - k / 2, ny - k / 2, k, k, p.fg, lw * 0.8);
  });
  square(ctx, cx - 13, cy - 13, 26, p.fg);
}

/** Attention, set as a display formula. */
function attention(ctx: C, x: number, y: number, size: number, p: Pal) {
  const it = (s: string, xx: number, yy: number, sz = size) => { txt(ctx, s, xx, yy, `italic 400 ${sz}px ${SERIF}`, p.fg); ctx.font = `italic 400 ${sz}px ${SERIF}`; return ctx.measureText(s).width; };
  const rm = (s: string, xx: number, yy: number, sz = size) => { txt(ctx, s, xx, yy, `400 ${sz}px ${SERIF}`, p.fg); ctx.font = `400 ${sz}px ${SERIF}`; return ctx.measureText(s).width; };
  let cx = x;
  cx += rm('Attention(', cx, y);
  cx += it('Q, K, V', cx, y);
  cx += rm(') = softmax', cx, y) + size * 0.15;
  // the fraction QKᵀ / √d_k, in brackets
  cx += rm('(', cx, y + size * 0.05, size * 1.5);
  const nx = cx + size * 0.1;
  const qk = it('QK', nx, y - size * 0.55);
  const numW = qk + rm('ᵀ', nx + qk, y - size * 0.75, size * 0.7);
  const denW = rm('√d', nx, y + size * 0.62);
  it('k', nx + denW, y + size * 0.78, size * 0.65);
  const fw = Math.max(numW, denW + size * 0.4) + size * 0.1;
  hair(ctx, [[nx - size * 0.05, y - size * 0.32], [nx + fw, y - size * 0.32]], p.fg, Math.max(1, size * 0.06));
  cx = nx + fw + size * 0.1;
  cx += rm(')', cx, y + size * 0.05, size * 1.5);
  it(' V', cx, y);
}

function labBack(ctx: C, W: number, H: number, F: Fonts, p: Pal) {
  const cap = (s: string, x: number, y: number, al: CanvasTextAlign = 'left') => txt(ctx, s, x, y, `500 10px ${F.mono}`, p.dim, al, 1.6);
  // the attention formula, set over the top of the collage
  attention(ctx, 140, 108, 24, p);
  // fig. 1 — the planet at night, big
  pic(ctx, { photo: 'citylights', fx: 0.55, fy: 0.42, zoom: 1.35 }, 140, 150, 560, 290);
  cap('FIG. 1 — EARTH AT NIGHT. EVERY LIGHT A CANDIDATE HOST.', 140, 462);
  // verbs, two columns, like a lab's instruction set
  const verbs = [['CREATE', 'SNAPSHOT'], ['RUN', 'FORK'], ['EXEC', 'COMMIT'], ['PAUSE', 'PULL'], ['RESUME', 'MOUNT']];
  verbs.forEach(([a, b], i) => { txt(ctx, a, 140, 500 + i * 16, `600 11px ${F.mono}`, p.fg, 'left', 1); txt(ctx, b, 214, 500 + i * 16, `600 11px ${F.mono}`, p.fg, 'left', 1); });
  tree(ctx, 330, 500, 360, [['ORCHESTRATOR'], ['PLAN', 'CODE', 'TEST'], ['READ', 'WRITE', 'EXEC', 'FORK', 'RUN', 'CHECK']], F, p);
  cap('Agents in a hierarchy, one sandbox each', 510, 620, 'center');
  // fig. 2 — a swarm on one volume, with attention beside it
  swarmNet(ctx, 720, 120, 230, p);
  cap('FIG. 2 — 31 SANDBOXES, ONE VOLUME', 835, 372, 'center');
  // photo strip, right
  const strip: Src[] = [{ photo: 'launch', fy: 0.4 }, { tile: 'satellite', fx: 0.4 }, { hw: 'rack', seed: 3, accent: PHOSPHOR }, { photo: 'marble' }, { tile: 'plume' }];
  strip.forEach((s, i) => pic(ctx, s, 868, 470 + i * 104, 92, 100));
  // fig. 3 — agent trees growing into one another
  pic(ctx, { tile: 'molecules' }, 300, 670, 250, 150);
  for (let k = 0; k < 3; k++) tree(ctx, 560 + k * 92, 690, 88, [['A'], ['B', 'C'], ['D', 'E', 'F', 'G']], F, p, 1.1);
  cap('FIG. 3 — FORKS GROWING INTO ONE ANOTHER', 560, 840);
  // left strip: the compute underneath
  const left: Src[] = [{ hw: 'die-shot', seed: 4, accent: V }, { hw: 'wafer', seed: 8, accent: EMBER }, { hw: 'heatmap', seed: 2, accent: PHOSPHOR }, { img: 'glyphs', seed: 5, accent: PHOSPHOR }];
  left.forEach((s, i) => pic(ctx, s, 64, 650 + i * 118, 116, 112));
  cap('THE COMPUTE UNDERNEATH', 64, 1130);
  // fig. 4 — the lifecycle as a flowchart
  const steps = ['create', 'snapshot', 'fork ×N', 'commit', 'pull'];
  steps.forEach((s, i) => {
    const bx = 250 + i * 116, by = 900;
    frame(ctx, bx, by, 96, 30, p.fg, 1.3);
    txt(ctx, s, bx + 48, by + 19.5, `500 11px ${F.mono}`, p.fg, 'center', 0.6);
    if (i < steps.length - 1) hair(ctx, [[bx + 96, by + 15], [bx + 116, by + 15]], p.fg, 1.3);
  });
  cap('FIG. 4 — ONE STATE, MANY AGENTS, ONE FILESYSTEM', 250, 950);
  // notes
  para(ctx, 'One agent makes a sandbox. Snapshot it and fork it: every copy starts from the same disk, and a failed run is one box you throw away.', 250, 984, 280, 11, F.mono, p.dim);
  para(ctx, 'Mount one volume into all of them. A write on one mount reaches the others on its own; two writes to one path keep both versions.', 548, 984, 280, 11, F.mono, p.dim);
  // two plates, bottom
  pic(ctx, { photo: 'earthrise', fx: 0.56, fy: 0.55, zoom: 2.4 }, 250, 1074, 170, 112);
  pic(ctx, { gen: 'boot', seed: 22, accent: EMBER }, 430, 1074, 170, 112);
  cap('Seen from orbit, an agent cloud is one machine', 610, 1100);
  square(ctx, 610, 1150, 22, p.fg);
  txt(ctx, 'AGENT LAB', 644, 1168, `500 14px ${F.mono}`, p.fg, 'left', 2.4);
}

/** Amdahl's law up the hood: the serial part decides how far a swarm scales. */
function labHood(ctx: C, W: number, H: number, F: Fonts, p: Pal) {
  ctx.save();
  ctx.translate(W * 0.62, H - 40); ctx.rotate(-Math.PI / 2);
  const s = 58, col = p.accent;
  const it = (t: string, x: number, y: number, sz = s) => { txt(ctx, t, x, y, `italic 400 ${sz}px ${SERIF}`, col); ctx.font = `italic 400 ${sz}px ${SERIF}`; return ctx.measureText(t).width; };
  const rm = (t: string, x: number, y: number, sz = s) => { txt(ctx, t, x, y, `400 ${sz}px ${SERIF}`, col); ctx.font = `400 ${sz}px ${SERIF}`; return ctx.measureText(t).width; };
  let x = 0;
  x += it('S', x, 0); x += rm('(', x, 0); x += it('N', x, 0); x += rm(') = ', x, 0);
  // 1 over (1 − p) + p / N
  const numX = x;
  const den = (dx: number, draw: boolean) => {
    let w = 0;
    const r = (t: string) => { const ww = draw ? rm(t, dx + w, s * 0.95) : (ctx.font = `400 ${s}px ${SERIF}`, ctx.measureText(t).width); w += ww; };
    const i = (t: string) => { const ww = draw ? it(t, dx + w, s * 0.95) : (ctx.font = `italic 400 ${s}px ${SERIF}`, ctx.measureText(t).width); w += ww; };
    r('(1 − '); i('p'); r(') + '); i('p'); r(' ⁄ '); i('N');
    return w;
  };
  const dw = den(numX, false);
  rm('1', numX + dw / 2 - s * 0.25, -s * 0.5);
  hair(ctx, [[numX, -s * 0.32], [numX + dw, -s * 0.32]], col, s * 0.05);
  den(numX, true);
  txt(ctx, "AMDAHL'S LAW — THE SERIAL PART DECIDES HOW FAR A SWARM SCALES", 0, s * 1.75, `500 16px ${F.mono}`, p.dim, 'left', 2);
  ctx.restore();
}

/** A phosphor patch: the unit cell in hairline, the square, a tiny caption. */
function labPatch(ctx: C, W: number, H: number, F: Fonts) {
  ctx.fillStyle = PHOSPHOR; ctx.fillRect(0, 0, W, H);
  const ink = '#0b0b0d', cx = W / 2, cy = H * 0.4, k = W * 0.22;
  const P = (x: number, y: number, z: number): [number, number] => [cx + (x - z) * 0.866 * k, cy + (x + z) * 0.5 * k - y * k];
  const edges: [number[], number[]][] = [];
  for (const a of [0, 1]) for (const b of [0, 1]) edges.push([[0, a, b], [1, a, b]], [[a, 0, b], [a, 1, b]], [[a, b, 0], [a, b, 1]]);
  edges.forEach(([u, v]) => hair(ctx, [P(u[0] - 0.5, u[1] - 0.5, u[2] - 0.5), P(v[0] - 0.5, v[1] - 0.5, v[2] - 0.5)], ink, 2.4));
  // face atoms (fcc) and corners
  const pts = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 0], [1, 0, 1], [0, 1, 1], [1, 1, 1], [0.5, 0.5, 0], [0.5, 0.5, 1], [0.5, 0, 0.5], [0.5, 1, 0.5], [0, 0.5, 0.5], [1, 0.5, 0.5]];
  pts.forEach(([x, y, z], i) => { const [px, py] = P(x - 0.5, y - 0.5, z - 0.5); const r = i < 8 ? 7 : 10; ctx.fillStyle = ink; ctx.fillRect(px - r / 2, py - r / 2, r, r); });
  square(ctx, 22, H - 92, 26, ink);
  ['PLATINUM', 'AGENT LAB', 'MMXXVI'].forEach((t, i) => txt(ctx, t, 22, H - 44 + i * 16 - 16, `600 13px ${F.mono}`, ink, 'left', 1.4));
}

/** Three plates down the sleeve, each in a hairline frame. */
function labSleeve(ctx: C, W: number, H: number, F: Fonts, p: Pal) {
  const s: Src[] = [{ photo: 'launch', fy: 0.35 }, { photo: 'earthrise', fx: 0.56, fy: 0.6, zoom: 2 }, { gen: 'boot', seed: 41, accent: EMBER }];
  s.forEach((src, i) => {
    const y = 20 + i * 290;
    ctx.fillStyle = p.fg; ctx.fillRect(10, y - 6, W - 20, 272);
    pic(ctx, src, 16, y, W - 32, 240);
    txt(ctx, ['LAUNCH', 'ORBIT', 'BOOT'][i], 20, y + 258, `600 11px ${F.mono}`, p.ground, 'left', 1.6);
  });
}

// ── 3. Fork Bomb ──────────────────────────────────────────────────────────
// One snapshot at the top, a binary tree of forks, and 1,024 sandboxes at the
// bottom that together make up a picture of the planet.

function forkBack(ctx: C, W: number, H: number, F: Fonts, p: Pal) {
  const x0 = 100, x1 = W - 100, top = 210, levels = 5, rowH = 52;
  txt(ctx, 'fork()', W / 2, 108, `300 92px ${unbounded()}`, p.fg, 'center', -2);
  txt(ctx, 'ONE STATE · 1,024 SANDBOXES · NONE TOUCHING', W / 2, 150, `500 13px ${F.mono}`, p.dim, 'center', 2.4);
  square(ctx, W / 2 - 16, top - 16, 32, p.fg);
  const r = rng(1024);
  const lit = new Set<string>(); // a few lineages in the accent
  for (let k = 0; k < 5; k++) { let idx = 0; for (let l = 1; l <= levels; l++) { idx = idx * 2 + (r() < 0.5 ? 0 : 1); lit.add(`${l}:${idx}`); } }
  for (let l = 1; l <= levels; l++) {
    const n = 2 ** l, py = top + (l - 1) * rowH + 16, y = top + l * rowH;
    for (let i = 0; i < n; i++) {
      const x = x0 + ((x1 - x0) * (i + 0.5)) / n, px = x0 + ((x1 - x0) * (Math.floor(i / 2) + 0.5)) / (n / 2);
      const on = lit.has(`${l}:${i}`);
      hair(ctx, [[px, py], [px, y - rowH / 2], [x, y - rowH / 2], [x, y - 6]], on ? p.accent : p.faint, on ? 1.8 : 1.2);
      const k = Math.max(4, 16 - l * 2);
      if (on) square(ctx, x - k / 2, y - k / 2, k, p.accent); else frame(ctx, x - k / 2, y - k / 2, k, k, p.fg, 1.1);
    }
  }
  // 32 leaves × 32 rows = 1,024 thumbnails that together show the planet
  const gy = top + levels * rowH + 26, cols = 32, rows = 32, cw = (x1 - x0) / cols, gh = cw * rows;
  const k = dpu(ctx), big = off((x1 - x0) * k, gh * k), bg = big.getContext('2d')!;
  const im = asset(`${PH}/marble.jpg`);
  if (im) cover(bg, im, 0, 0, big.width, big.height, 0.5, 0.5, 1.14);
  const gap = Math.max(0.8, cw * 0.1);
  const px = bg.getImageData(0, 0, big.width, big.height).data;
  const onPlanet = (i: number, j: number) => {
    // only sandboxes on the planet light up, never one floating in space
    const sx = Math.min(big.width - 1, Math.round((i + 0.5) * cw * k)), sy = Math.min(big.height - 1, Math.round((j + 0.5) * cw * k));
    const o = (sy * big.width + sx) * 4;
    return px[o] + px[o + 1] + px[o + 2] > 90;
  };
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    const x = x0 + i * cw, y = gy + j * cw;
    ctx.drawImage(big, i * cw * k, j * cw * k, (cw - gap) * k, (cw - gap) * k, x, y, cw - gap, cw - gap);
    if (r() < 0.03 && onPlanet(i, j)) { ctx.fillStyle = rgba(p.accent, 0.9); ctx.fillRect(x, y, cw - gap, cw - gap); }
  }
  for (let i = 0; i < cols; i++) {
    const x = x0 + ((x1 - x0) * (i + 0.5)) / cols;
    hair(ctx, [[x, top + levels * rowH + 6], [x, gy - 3]], p.faint, 1);
  }
  const cy = gy + gh + 56;
  txt(ctx, '$ pt sandbox snapshot $SBX', x0, cy, `500 15px ${F.mono}`, p.fg);
  txt(ctx, '$ for i in $(seq 1024); do pt sandbox fork $SBX & done', x0, cy + 24, `500 15px ${F.mono}`, p.fg);
  txt(ctx, '1,024', x1, cy + 22, `300 44px ${F.display}`, p.accent, 'right');
  foot(ctx, x0, x1, H - 24, 'FORK BOMB', 'EVERY COPY STARTS IDENTICAL', F, p);
}

// ── 4. Specimen Sheet ─────────────────────────────────────────────────────
// The agent cloud from the datacenter down to one platinum atom: six rungs,
// each a picture, a scale and a line.

const RUNGS: { name: string; scale: string; note: string; src: Src }[] = [
  { name: 'Datacenter', scale: '≈ 10² m', note: 'Rows of racks. Each LED is a host at work.', src: { hw: 'rack', seed: 6, accent: PHOSPHOR } },
  { name: 'Node', scale: '≈ 5 × 10⁻¹ m', note: 'One compute unit. Many sandboxes, sealed apart.', src: { tile: 'satellite', fx: 0.42 } },
  { name: 'Package', scale: '≈ 5 × 10⁻² m', note: 'Memory stacked beside the compute.', src: { hw: 'hbm', seed: 2, accent: V } },
  { name: 'Die', scale: '≈ 2 × 10⁻² m', note: 'Sixty-four cores. One lit is one sandbox.', src: { hw: 'die-shot', seed: 9, accent: V } },
  { name: 'Transistor', scale: '≈ 5 × 10⁻⁸ m', note: 'Where a zero becomes a one.', src: { gen: 'circuit', seed: 33, accent: EMBER } },
  { name: 'Atom', scale: '≈ 1.4 × 10⁻¹⁰ m', note: 'Platinum, element 78. Where the name comes from.', src: { tile: 'atom' } },
];

function specimenBack(ctx: C, W: number, H: number, F: Fonts, p: Pal) {
  const x0 = 110, x1 = W - 90;
  syncText(ctx, 'SPECIMEN SHEET', x0, 64, 30, p.fg);
  txt(ctx, 'THE AGENT CLOUD, FROM THE DATACENTER DOWN TO ONE ATOM', x0, 128, `500 12px ${F.mono}`, p.dim, 'left', 2);
  const y0 = 170, rh = 170;
  hair(ctx, [[x0 - 40, y0 + 8], [x0 - 40, y0 + rh * RUNGS.length - 30]], p.fg, 1.4);
  RUNGS.forEach((g, i) => {
    const y = y0 + i * rh;
    hair(ctx, [[x0 - 48, y + 60], [x0 - 32, y + 60]], p.fg, 1.4);
    txt(ctx, String(i + 1).padStart(2, '0'), x0 - 58, y + 65, `500 12px ${F.mono}`, p.dim, 'right');
    pic(ctx, g.src, x0, y, 300, 140);
    frame(ctx, x0, y, 300, 140, p.faint, 1);
    txt(ctx, g.name.toUpperCase(), x0 + 330, y + 26, `600 14px ${F.mono}`, p.fg, 'left', 2.4);
    txt(ctx, g.scale, x0 + 330, y + 80, `300 40px ${F.sans}`, i === 5 ? p.accent : p.fg, 'left', -0.6);
    txt(ctx, g.note, x0 + 330, y + 118, `400 17px ${F.sans}`, p.dim);
  });
  foot(ctx, x0, x1, H - 24, 'PT · 78 · 195.084', 'PLATINUM · SUPPLY', F, p);
}

/** The six scales, read down the sleeve. */
function specimenSleeve(ctx: C, W: number, H: number, F: Fonts, p: Pal) {
  ctx.save(); ctx.translate(W / 2 + 12, 30); ctx.rotate(Math.PI / 2);
  let x = 0;
  RUNGS.forEach((g, i) => {
    square(ctx, x, -12, 12, i === 5 ? p.accent : p.fg);
    txt(ctx, g.scale, x + 22, 0, `400 26px ${F.sans}`, p.fg);
    ctx.font = `400 26px ${F.sans}`;
    x += 22 + ctx.measureText(g.scale).width + 34;
  });
  ctx.restore();
}

// ── 5. Zero Retention ─────────────────────────────────────────────────────
// A log of prompts and outputs, redacted line by line. What survives the bars
// reads top to bottom as the promise.

const LOG: [string, string][] = [
  ['> prompt  summarise the incident report and list every host that paged', 'nothing'],
  ['< output  four hosts paged between 02:10 and 02:40, all in one rack', 'you'],
  ['> prompt  rewrite this migration so it runs in one transaction', 'send'],
  ['< output  wrapped the three statements in a single BEGIN and COMMIT', 'is'],
  ['> prompt  which of these contracts renews before the end of the quarter', 'stored'],
  ['< output  two of them, both on the first of December, both auto-renew', 'and'],
  ['> prompt  draft a reply to the customer about the delayed shipment', 'nothing'],
  ['< output  thanks for your patience; the order leaves the warehouse Friday', 'it'],
  ['> prompt  find the bug in this parser, it drops the last token', 'says'],
  ['< output  the loop stops at length minus one; it should stop at length', 'is'],
  ['> prompt  translate the onboarding guide into Portuguese and German', 'ever'],
  ['< output  done; three terms kept in English because the product uses them', 'trained'],
  ['> prompt  score these forty pull requests by risk, highest first', 'on'],
];

function zeroBack(ctx: C, W: number, H: number, F: Fonts, p: Pal) {
  const x0 = 80, x1 = W - 80;
  ctx.font = `300 10px ${unbounded()}`;
  const head = 'ZERO RETENTION', fsz = Math.min(96, ((x1 - x0) / (ctx.measureText(head).width || 1)) * 10);
  txt(ctx, head, W / 2, 130, `300 ${fsz}px ${unbounded()}`, p.fg, 'center');
  txt(ctx, 'PLATINUM INFERENCE · DEEPSEEK V4.1 FLASH · GLM 5.3 FLASH', W / 2, 172, `500 13px ${F.mono}`, p.dim, 'center', 2.2);
  const lh = 64, y0 = 236, size = 19, r = rng(13);
  LOG.forEach(([line, keep], i) => {
    const y = y0 + i * lh;
    // the tag, then the line's words with the kept word set in among them
    const [tag, kind, ...rest] = line.split(' ').filter(Boolean);
    const words = rest.slice(0, 9);
    words.splice(2 + ((i * 3) % Math.max(1, words.length - 3)), 0, `\u0000${keep}`);
    txt(ctx, `${tag} ${kind}`, x0, y, `400 ${size}px ${F.mono}`, p.dim);
    ctx.font = `400 ${size}px ${F.mono}`;
    let x = x0 + ctx.measureText(`${tag} ${kind}  `).width;
    const space = ctx.measureText(' ').width;
    for (const w of words) {
      const isKeep = w.startsWith('\u0000'), word = isKeep ? w.slice(1) : w;
      ctx.font = `${isKeep ? 600 : 400} ${size}px ${F.mono}`;
      const ww = ctx.measureText(word).width;
      if (x + ww > x1) break;
      if (isKeep) txt(ctx, word, x, y, `600 ${size}px ${F.mono}`, p.accent);
      else {
        // a redaction bar: solid ink with ragged ends, like a marker stroke
        const jag = 1.5 + r() * 2.5, top = y - size * (0.86 + r() * 0.08), bot = y + size * (0.24 + r() * 0.08);
        ctx.fillStyle = p.fg;
        ctx.beginPath();
        ctx.moveTo(x - 2, top + r() * 2); ctx.lineTo(x + ww + 2 + jag, top);
        ctx.lineTo(x + ww + 2, bot); ctx.lineTo(x - 2 - jag, bot - r() * 2); ctx.closePath(); ctx.fill();
      }
      x += ww + space;
    }
  });
  const fy = y0 + LOG.length * lh + 20;
  hair(ctx, [[x0, fy], [x1, fy]], p.faint, 1.2);
  txt(ctx, 'PROMPTS AND OUTPUTS ARE NEVER STORED OR USED FOR TRAINING.', x0, fy + 36, `500 14px ${F.mono}`, p.fg, 'left', 1.6);
  foot(ctx, x0, x1, H - 24, 'ZERO RETENTION', 'PLATINUM · SUPPLY', F, p);
}

// ── 6. The Lifecycle Tour ─────────────────────────────────────────────────
// A bootleg tour tee for a sandbox: every date is a stage of its life.

const DATES: [string, string, string, boolean][] = [
  ['OCT 22', 'CREATE', 'CLOUD HYPERVISOR', false],
  ['OCT 22', 'RUN', 'YOUR TERMINAL', true],
  ['OCT 23', 'PAUSE', 'MEMORY, KEPT', false],
  ['OCT 23', 'RESUME', 'WHERE IT STOPPED', false],
  ['OCT 24', 'SNAPSHOT', 'ONE STATE', false],
  ['OCT 24', 'FORK ×1,024', 'EVERYWHERE AT ONCE', true],
  ['OCT 25', 'COMMIT', '/DATA', false],
  ['OCT 25', 'PULL', 'EVERY OTHER MOUNT', false],
  ['OCT 26', 'STOP', 'BILLED TO THE SECOND', false],
  ['OCT 31', 'DELETE', 'FAREWELL SHOW', true],
];

function tourBack(ctx: C, W: number, H: number, F: Fonts, p: Pal) {
  const x0 = 90, x1 = W - 90;
  const t1 = 'THE LIFECYCLE', t2 = 'WORLD TOUR';
  syncText(ctx, t1, W / 2, 46, 40, p.fg, 'center');
  syncText(ctx, t2, W / 2, 104, 40, p.fg, 'center');
  // the planet in a ring, half-toned, with the stack launching past it
  const cx = W / 2, cy = 370, R = 190, k = dpu(ctx);
  const c = off(R * 2 * k, R * 2 * k), g = c.getContext('2d')!;
  const im = asset(`${PH}/marble.jpg`);
  if (im) { cover(g, im, 0, 0, c.width, c.height, 0.5, 0.5, 1.12); }
  // halftone the photo into ink dots so it prints like a bootleg
  const d = g.getImageData(0, 0, c.width, c.height).data, out = off(c.width, c.height), og = out.getContext('2d')!;
  const step = Math.max(3, Math.round(5 * k));
  og.fillStyle = p.fg;
  for (let y = 0; y < c.height; y += step) for (let x = 0; x < c.width; x += step) {
    const o = (y * c.width + x) * 4, lum = (d[o] + d[o + 1] + d[o + 2]) / 765;
    // light ink prints the highlights; dark ink on a light shirt prints the shadows
    const L = p === DARK ? (d[o + 3] ? 1 - lum : 0) : lum;
    const rr = (step / 2) * Math.sqrt(L) * 1.05;
    if (rr > 0.3) { og.beginPath(); og.arc(x + step / 2, y + step / 2, rr, 0, Math.PI * 2); og.fill(); }
  }
  ctx.save(); ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.clip();
  ctx.drawImage(out, cx - R, cy - R, R * 2, R * 2); ctx.restore();
  ctx.save(); ctx.strokeStyle = p.accent; ctx.lineWidth = 6; ctx.beginPath(); ctx.arc(cx, cy, R + 12, 0, Math.PI * 2); ctx.stroke(); ctx.restore();
  ctx.save(); ctx.strokeStyle = p.fg; ctx.lineWidth = 1.4; ctx.beginPath(); ctx.arc(cx, cy, R + 24, 0, Math.PI * 2); ctx.stroke(); ctx.restore();
  // the dates
  const y0 = 650, lh = 52;
  DATES.forEach(([d1, ev, venue, sold], i) => {
    const y = y0 + i * lh;
    txt(ctx, d1, x0, y, `300 22px ${F.display}`, p.dim);
    txt(ctx, ev, x0 + 120, y, `600 21px ${F.mono}`, p.fg, 'left', 1.2);
    ctx.font = `600 21px ${F.mono}`;
    const ew = ctx.measureText(ev).width + 1.2 * ev.length;
    ctx.font = `400 17px ${F.mono}`;
    const vw = ctx.measureText(venue).width + 1.4 * venue.length;
    hair(ctx, [[x0 + 120 + ew + (sold ? 150 : 12), y - 6], [x1 - vw - 12, y - 6]], p.faint, 1.2, [2, 6]);
    txt(ctx, venue, x1, y, `400 17px ${F.mono}`, p.fg, 'right', 1.4);
    if (sold) {
      ctx.save(); ctx.translate(x0 + 120 + ew + 80, y - 8); ctx.rotate(-0.08);
      frame(ctx, -54, -15, 108, 26, EMBER, 2.4);
      txt(ctx, 'SOLD OUT', 0, 4.5, `700 13px ${F.mono}`, EMBER, 'center', 2);
      ctx.restore();
    }
  });
  foot(ctx, x0, x1, H - 24, 'PLATINUM · 2026', 'ALL DATES BILLED BY THE SECOND', F, p);
}

// ── chest pieces ──────────────────────────────────────────────────────────

/** The plain square alone, edge to edge: the print box sets its size. Pure
 *  white on dark cotton, ink on light. */
function chestSquare(ctx: C, W: number, H: number, _F: Fonts, p: Pal) {
  square(ctx, 0, 0, W, p === LIGHT ? '#ffffff' : p.fg);
}

const chestCaption = (l1: string, l2: string) => (ctx: C, W: number, H: number, F: Fonts, p: Pal) => {
  square(ctx, 0, 10, 46, p.fg);
  txt(ctx, l1, 64, 30, `600 24px ${F.mono}`, p.fg, 'left', 2.4);
  txt(ctx, l2, 64, 58, `400 20px ${F.mono}`, p.dim, 'left', 2);
};

// ── registry ──────────────────────────────────────────────────────────────

type Draw = (ctx: C, W: number, H: number, F: Fonts, p: Pal) => void;
type Spec = { w: number; h: number; draw: (ctx: C, W: number, H: number, F: Fonts) => void; assets?: string[] };

const SPECS: Record<string, { w: number; h: number; draw: Draw; ink?: boolean }> = {
  'd3-sixteen-back': { w: 1000, h: 1040, draw: sixteenBack, ink: true },
  'd3-lab-back': { w: 1000, h: 1250, draw: labBack },
  'd3-lab-hood': { w: 180, h: 760, draw: labHood },
  'd3-lab-sleeve': { w: 200, h: 900, draw: labSleeve },
  'd3-fork-back': { w: 1000, h: 1500, draw: forkBack, ink: true },
  'd3-specimen-back': { w: 1000, h: 1250, draw: specimenBack, ink: true },
  'd3-specimen-sleeve': { w: 160, h: 1180, draw: specimenSleeve },
  'd3-zero-back': { w: 1000, h: 1200, draw: zeroBack, ink: true },
  'd3-tour-back': { w: 1000, h: 1250, draw: tourBack, ink: true },
  'd3-square': { w: 200, h: 200, draw: chestSquare, ink: true },
  'd3-cap-sixteen': { w: 400, h: 80, draw: chestCaption('SIXTEEN FUTURES', 'OF COMPUTE'), ink: true },
  'd3-cap-fork': { w: 400, h: 80, draw: chestCaption('FORK()', '1,024 COPIES'), ink: true },
  'd3-cap-tour': { w: 400, h: 80, draw: chestCaption('WORLD TOUR', 'MMXXVI'), ink: true },
  'd3-cap-zero': { w: 400, h: 80, draw: chestCaption('ZERO RETENTION', 'NEVER STORED'), ink: true },
};

export const D3_PRINTS: Record<string, Spec> = {
  'd3-lab-patch': { w: 300, h: 360, draw: labPatch },
  'd3-sixteen-poster': { w: 1000, h: 1414, draw: sixteenPoster, assets: DROP3_ASSETS },
};
for (const [key, s] of Object.entries(SPECS)) {
  D3_PRINTS[key] = { w: s.w, h: s.h, draw: (c, W, H, F) => s.draw(c, W, H, F, LIGHT), assets: DROP3_ASSETS };
  if (s.ink) D3_PRINTS[`${key}-ink`] = { w: s.w, h: s.h, draw: (c, W, H, F) => s.draw(c, W, H, F, DARK), assets: DROP3_ASSETS };
}

// Register into prints.ts so printCanvas / the mockup engine find these keys.
Object.assign(PRINTS as unknown as Record<string, Spec>, D3_PRINTS);

export type D3Key = keyof typeof D3_PRINTS & string;
void syncWidth;
