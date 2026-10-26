// PLATINUM Supply print files, drop 002 "Sandbox Program". Every print is
// drawn here as line art on a transparent canvas, so the photo mockup, the
// flat artwork on the product page and the downloadable print file are one
// picture at three sizes. Ink is platinum white on dark cotton, with the
// brand violet used sparingly; numbers are set in Unbounded Light, labels in IBM Plex
// Mono, text in Geist, and the name is always the drawn wordmark.

import { rgba, rng } from '../_kit/gen';
import { markPathAt } from '../_kit/wordmark-geometry.mjs';
import { SYNC_CAP, SYNC_PATH, SYNC_WIDTH } from '../_kit/syncopate-wordmark.mjs';
import { GLYPHS, SPACE } from './syncopate-glyphs';
import { DEV_ASSETS, devBack, devPoster, loadAssets, devZipBack, plainChest } from './dev-print';

export type Fonts = { mono: string; display: string; sans: string };

export function readFonts(): Fonts {
  const el = document.querySelector('.bb') as HTMLElement | null;
  const cs = getComputedStyle(el ?? document.body);
  const v = (n: string, fb: string) => {
    const x = cs.getPropertyValue(n).trim();
    return x ? `${x}, ${fb}` : fb;
  };
  return {
    mono: v('--font-plex-mono', "'IBM Plex Mono', ui-monospace, monospace"),
    display: v('--font-unbounded', "'Unbounded', sans-serif"),
    sans: v('--font-geist', 'Geist, Helvetica, sans-serif'),
  };
}

export const VIOLET = '#8b7bff';
export const WHITE = '#ededf0';
export const INK = '#0b0b0d';

type C = CanvasRenderingContext2D;
type LS = C & { letterSpacing: string };
type P = [number, number];

// ── the logo and Syncopate lines, as paths ────────────────────────────────

/** The logo lockup (mark + outlined Syncopate), cap height `cap`, top-left at
 *  the mark's top edge. Returns its width. Same geometry as <Wordmark>. */
export function lockup(ctx: C, x: number, y: number, cap: number, color: string, withMark = true): number {
  const M = 1.45 * cap, G = 0.95 * cap, k = cap / SYNC_CAP;
  ctx.save(); ctx.fillStyle = color;
  if (withMark) ctx.fill(new Path2D(markPathAt(x, y, M)), 'evenodd');
  ctx.translate(withMark ? x + M + G : x, withMark ? y + (M - cap) / 2 : y); ctx.scale(k, k);
  ctx.fill(new Path2D(SYNC_PATH)); ctx.restore();
  return (withMark ? M + G : 0) + SYNC_WIDTH * k;
}
export const lockupWidth = (cap: number, withMark = true) => (withMark ? 2.4 * cap : 0) + SYNC_WIDTH * (cap / SYNC_CAP);

/** Width of an uppercase Syncopate line at cap height `cap`, tracking in em-ish cap units. */
export function syncWidth(s: string, cap: number, track = 0.18) {
  const k = cap / 100; let w = 0;
  for (let i = 0; i < s.length; i++) w += (s[i] === ' ' ? SPACE : GLYPHS[s[i]]?.a ?? SPACE) * k + (i < s.length - 1 ? track * cap * 1.49 : 0);
  return w;
}
/** Sets an uppercase line in Syncopate as paths; `y` is the cap line. */
export function syncText(ctx: C, s: string, x: number, y: number, cap: number, color: string, align: CanvasTextAlign = 'left', track = 0.18) {
  const k = cap / 100, w = syncWidth(s, cap, track);
  let cx = align === 'center' ? x - w / 2 : align === 'right' ? x - w : x;
  ctx.save(); ctx.fillStyle = color;
  for (let i = 0; i < s.length; i++) {
    const g = GLYPHS[s[i]];
    if (g) { ctx.save(); ctx.translate(cx, y); ctx.scale(k, k); ctx.fill(new Path2D(g.d)); ctx.restore(); }
    cx += (s[i] === ' ' ? SPACE : g?.a ?? SPACE) * k + track * cap * 1.49;
  }
  ctx.restore();
  return w;
}

// ── primitives ────────────────────────────────────────────────────────────

function text(ctx: C, s: string, x: number, y: number, o: { font: string; color: string; align?: CanvasTextAlign; ls?: number; base?: CanvasTextBaseline }) {
  ctx.font = o.font;
  ctx.fillStyle = o.color;
  ctx.textAlign = o.align ?? 'left';
  ctx.textBaseline = o.base ?? 'alphabetic';
  (ctx as LS).letterSpacing = `${o.ls ?? 0}px`;
  ctx.fillText(s, x, y);
  (ctx as LS).letterSpacing = '0px';
}

// screen-print minimum: hairlines thinner than this vanish into the cotton
const WEIGHT = 1.6;

function line(ctx: C, pts: P[], color: string, lw: number, dash?: number[]) {
  ctx.save();
  ctx.strokeStyle = color; ctx.lineWidth = lw * WEIGHT; ctx.lineJoin = 'miter'; ctx.lineCap = 'butt';
  if (dash) ctx.setLineDash(dash);
  ctx.beginPath();
  pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.stroke();
  ctx.restore();
}

function corners(ctx: C, x: number, y: number, w: number, h: number, L: number, color: string, lw: number) {
  for (const [cx, cy, dx, dy] of [[x, y, 1, 1], [x + w, y, -1, 1], [x, y + h, 1, -1], [x + w, y + h, -1, -1]] as const) {
    line(ctx, [[cx, cy + dy * L], [cx, cy], [cx + dx * L, cy]], color, lw);
  }
}

/** The mark: the plain filled square. */
export function mark(ctx: C, x: number, y: number, s: number, fg: string) {
  ctx.save();
  ctx.fillStyle = fg;
  ctx.fillRect(x, y, s, s);
  ctx.restore();
}

// isometric projection: x right-down, z left-down, y up
const C30 = Math.cos(Math.PI / 6), S30 = 0.5;
function iso(ox: number, oy: number, k: number) {
  return (x: number, y: number, z: number): P => [ox + (x - z) * C30 * k, oy + (x + z) * S30 * k - y * k];
}

function box(ctx: C, p: (x: number, y: number, z: number) => P, x0: number, y0: number, z0: number, dx: number, dy: number, dz: number, color: string, lw: number, hidden = true) {
  const v = (i: number, j: number, k: number) => p(x0 + i * dx, y0 + j * dy, z0 + k * dz);
  const E: [number, number, number, number, number, number][] = [];
  for (const a of [0, 1]) for (const b of [0, 1]) {
    E.push([0, a, b, 1, a, b], [a, 0, b, a, 1, b], [a, b, 0, a, b, 1]);
  }
  for (const [a, b, c, d, e, f] of E) {
    // the three edges meeting at the far-bottom-back corner are hidden
    const back = (a + d === 0 && c + f <= 1 && b + e <= 1 && (c === 0 && f === 0 || b === 0 && e === 0)) ||
      (b + e === 0 && a === 0 && d === 0 && c !== f) || (c + f === 0 && a === 0 && d === 0 && b !== e);
    const isBack = back && [a, b, c].every((q, i) => q === 0 || [d, e, f][i] === 0) && (a + d === 0 || b + e === 0 || c + f === 0) && (a === 0 && d === 0 ? 1 : 0) + (b === 0 && e === 0 ? 1 : 0) + (c === 0 && f === 0 ? 1 : 0) >= 2;
    if (isBack && !hidden) continue;
    line(ctx, [v(a, b, c), v(d, e, f)], color, lw, isBack ? [lw * 3, lw * 3] : undefined);
  }
}

// ── art pieces ────────────────────────────────────────────────────────────

/** The compute unit as a blueprint: iso CAD wireframe with callouts. */
function computeUnit(ctx: C, cx: number, cy: number, k: number, F: Fonts, u: number, callouts = true) {
  const p = iso(cx, cy, k);
  const W = WHITE, lw = 2.4 * u, thin = 1.4 * u;
  // bus
  box(ctx, p, -1, -0.8, -1, 2, 1.6, 2, W, lw);
  // label plate on the +x face
  ctx.save();
  const o = p(1, 0.35, -0.75);
  ctx.setTransform(ctx.getTransform().multiply(new DOMMatrix([C30, S30, 0, 1, o[0], o[1]])));
  text(ctx, 'PLATINUM', 0, 0, { font: `500 ${0.17 * k}px ${F.mono}`, color: W, ls: 0.05 * k });
  text(ctx, 'COMPUTE UNIT', 0, 0.27 * k, { font: `500 ${0.13 * k}px ${F.mono}`, color: rgba(W, 0.8), ls: 0.04 * k });
  ctx.restore();
  mark(ctx, ...p(1, 0.62, 0.55), 0.22 * k, W);
  // trusses + solar wings along z
  for (const s of [-1, 1]) {
    const z0 = s * 1, z1 = s * 1.7;
    line(ctx, [p(0, 0.15, z0), p(0, 0.15, z1)], W, lw);
    line(ctx, [p(0, -0.15, z0), p(0, -0.15, z1)], W, lw);
    for (let i = 0; i <= 4; i++) {
      const z = z0 + (z1 - z0) * (i / 4), zn = z0 + (z1 - z0) * ((i + 1) / 4);
      line(ctx, [p(0, 0.15, z), p(0, -0.15, z)], W, thin);
      if (i < 4) line(ctx, [p(0, 0.15, z), p(0, -0.15, zn)], W, thin);
    }
    // wing: 6 panels × 3 rows in the x–z plane
    const zs = s * 1.7, ze = s * 5.6;
    for (let r = 0; r <= 3; r++) line(ctx, [p(-0.9 + r * 0.6, 0, zs), p(-0.9 + r * 0.6, 0, ze)], W, r % 3 ? thin : lw);
    for (let c = 0; c <= 12; c++) {
      const z = zs + (ze - zs) * (c / 12);
      line(ctx, [p(-0.9, 0, z), p(0.9, 0, z)], W, c % 6 ? thin : lw);
    }
  }
  // dish on top
  const dc = p(0, 0.8 + 0.55, 0);
  ctx.save();
  ctx.strokeStyle = W; ctx.lineWidth = lw * WEIGHT;
  ctx.beginPath(); ctx.ellipse(dc[0], dc[1], 0.75 * k, 0.32 * k, 0, 0, Math.PI * 2); ctx.stroke();
  ctx.lineWidth = thin * WEIGHT;
  for (const f of [0.66, 0.33]) { ctx.beginPath(); ctx.ellipse(dc[0], dc[1] + 0.06 * k * (1 - f), 0.75 * k * f, 0.32 * k * f, 0, 0, Math.PI * 2); ctx.stroke(); }
  ctx.restore();
  line(ctx, [p(0, 0.8, 0), [dc[0], dc[1] + 0.2 * k]], W, lw);
  line(ctx, [dc, [dc[0], dc[1] - 0.55 * k]], W, thin);
  // feed struts
  for (const a of [0, 2.1, 4.2]) line(ctx, [[dc[0] + Math.cos(a) * 0.7 * k, dc[1] + Math.sin(a) * 0.29 * k], [dc[0], dc[1] - 0.55 * k]], W, thin);
  // ion thruster on -x face
  const th = p(-1, 0, 0);
  ctx.save(); ctx.strokeStyle = W; ctx.lineWidth = lw;
  ctx.beginPath(); ctx.ellipse(th[0] - 0.12 * k, th[1] - 0.06 * k, 0.32 * k, 0.4 * k, -0.5, 0, Math.PI * 2); ctx.stroke();
  ctx.strokeStyle = VIOLET; ctx.lineWidth = thin;
  for (let i = 1; i <= 3; i++) { ctx.beginPath(); ctx.ellipse(th[0] - 0.12 * k, th[1] - 0.06 * k, 0.08 * k * i, 0.1 * k * i, -0.5, 0, Math.PI * 2); ctx.stroke(); }
  ctx.restore();
  // whip antenna
  line(ctx, [p(0.7, 0.8, -0.7), p(0.7, 2.1, -0.7)], W, thin);

  if (!callouts) return;
  const lab = (s: string, at: P, to: P, align: CanvasTextAlign) => {
    line(ctx, [at, [to[0] + (align === 'left' ? -10 * u : 10 * u), to[1]], to], rgba(W, 0.75), 1.2 * u);
    ctx.fillStyle = W; ctx.fillRect(at[0] - 3 * u, at[1] - 3 * u, 6 * u, 6 * u);
    text(ctx, s, to[0] + (align === 'left' ? 8 * u : -8 * u), to[1] + 7 * u, { font: `600 ${22 * u}px ${F.mono}`, color: W, align, ls: 1.5 * u });
  };
  lab('HIGH-GAIN DISH', [dc[0] + 0.7 * k, dc[1]], [cx + 2.9 * k, cy - 3.1 * k], 'left');
  lab('MICROVM BUS', p(1, -0.4, 0.4), [cx + 3.1 * k, cy + 0.4 * k], 'left');
  lab('SOLAR ARRAY 2 × 12', p(0, 0, 4.2), [cx - 3.3 * k, cy + 3.3 * k], 'right');
  lab('ION THRUSTER', [th[0] - 0.4 * k, th[1]], [cx - 3.6 * k, cy - 1.4 * k], 'right');
}

function dimension(ctx: C, a: P, b: P, label: string, F: Fonts, u: number, off: P) {
  const A: P = [a[0] + off[0], a[1] + off[1]], B: P = [b[0] + off[0], b[1] + off[1]];
  line(ctx, [a, A], rgba(WHITE, 0.5), 1 * u);
  line(ctx, [b, B], rgba(WHITE, 0.5), 1 * u);
  line(ctx, [A, B], rgba(WHITE, 0.8), 1.2 * u);
  for (const q of [A, B]) line(ctx, [[q[0] - 5 * u, q[1] + 5 * u], [q[0] + 5 * u, q[1] - 5 * u]], WHITE, 1.6 * u);
  const m: P = [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2];
  ctx.save();
  ctx.translate(m[0], m[1]);
  ctx.rotate(Math.atan2(B[1] - A[1], B[0] - A[0]));
  text(ctx, label, 0, -10 * u, { font: `600 ${21 * u}px ${F.mono}`, color: WHITE, align: 'center', ls: 1 * u });
  ctx.restore();
}

/** Rocket on its launch tower, CAD line art, with a rolling exhaust cloud. */
function launchTower(ctx: C, x: number, base: number, h: number, F: Fonts, opts: { cloud?: boolean; lw?: number; color?: string; bg?: string } = {}) {
  const W = opts.color ?? WHITE, lw = opts.lw ?? h / 220, thin = lw * 0.55;
  const rw = h * 0.075, rx = x + h * 0.06, top = base - h, bodyTop = top + h * 0.17;
  // tower: two rails with X-bracing
  const tx0 = x - h * 0.17, tx1 = x - h * 0.08, tTop = top + h * 0.06;
  line(ctx, [[tx0, base], [tx0, tTop]], W, lw);
  line(ctx, [[tx1, base], [tx1, tTop]], W, lw);
  const bays = 14;
  for (let i = 0; i < bays; i++) {
    const y0 = base - (i / bays) * (base - tTop), y1 = base - ((i + 1) / bays) * (base - tTop);
    line(ctx, [[tx0, y1], [tx1, y1]], W, thin);
    line(ctx, [[tx0, y0], [tx1, y1]], W, thin);
    line(ctx, [[tx1, y0], [tx0, y1]], W, thin);
  }
  line(ctx, [[tx0 - h * 0.02, tTop], [tx1 + h * 0.02, tTop]], W, lw);
  line(ctx, [[(tx0 + tx1) / 2, tTop], [(tx0 + tx1) / 2, tTop - h * 0.06]], W, thin);
  // service arms
  for (const f of [0.28, 0.5, 0.72]) {
    const y = base - f * h;
    line(ctx, [[tx1, y], [rx - rw / 2, y]], W, lw);
    line(ctx, [[tx1, y + h * 0.02], [rx - rw / 2, y]], W, thin);
  }
  // rocket body, interstage rings, nose, fins, bell
  ctx.save(); ctx.strokeStyle = W; ctx.lineWidth = lw;
  ctx.strokeRect(rx - rw / 2, bodyTop, rw, base - h * 0.06 - bodyTop);
  ctx.beginPath();
  ctx.moveTo(rx - rw / 2, bodyTop);
  ctx.bezierCurveTo(rx - rw / 2, bodyTop - h * 0.06, rx - rw * 0.15, top + h * 0.03, rx, top);
  ctx.bezierCurveTo(rx + rw * 0.15, top + h * 0.03, rx + rw / 2, bodyTop - h * 0.06, rx + rw / 2, bodyTop);
  ctx.stroke();
  ctx.restore();
  for (const f of [0.3, 0.55]) line(ctx, [[rx - rw / 2, bodyTop + f * (base - bodyTop)], [rx + rw / 2, bodyTop + f * (base - bodyTop)]], W, thin);
  // the payload fairing carries the mark
  mark(ctx, rx - rw * 0.22, bodyTop + h * 0.05, rw * 0.44, W);
  const fb = base - h * 0.06;
  line(ctx, [[rx - rw / 2, fb - h * 0.09], [rx - rw * 0.95, fb + h * 0.01], [rx - rw / 2, fb]], W, lw);
  line(ctx, [[rx + rw / 2, fb - h * 0.09], [rx + rw * 0.95, fb + h * 0.01], [rx + rw / 2, fb]], W, lw);
  line(ctx, [[rx - rw * 0.3, fb], [rx - rw * 0.4, base], [rx + rw * 0.4, base], [rx + rw * 0.3, fb]], W, lw);
  // pad
  line(ctx, [[x - h * 0.32, base], [x + h * 0.32, base]], W, lw);
  line(ctx, [[x - h * 0.26, base + h * 0.025], [x + h * 0.26, base + h * 0.025]], W, thin);

  if (opts.cloud) cloud(ctx, x, base, h, W, lw, opts.bg);
}

/** Exhaust cloud: outline of a union of circles over whatever is behind it:
 *  filled with `bg` on opaque art, knocked out to transparency on garment prints. */
function cloud(ctx: C, x: number, base: number, h: number, W: string, lw: number, bg?: string) {
  const r = rng(42);
  const circles: [number, number, number][] = [];
  for (let i = 0; i < 22; i++) {
    const side = i % 2 ? 1 : -1;
    const d = (i / 22) * h * 0.55;
    circles.push([x + side * d + (r() - 0.5) * h * 0.05, base + h * 0.02 - r() * h * 0.06 - (d / (h * 0.55)) * h * 0.02, h * (0.05 + r() * 0.05) * (1 - d / (h * 1.3))]);
  }
  const off = document.createElement('canvas');
  off.width = ctx.canvas.width; off.height = ctx.canvas.height;
  const o = off.getContext('2d')!;
  o.setTransform(ctx.getTransform());
  o.fillStyle = '#fff';
  for (const [cx, cy, rr] of circles) { o.beginPath(); o.arc(cx, cy, rr, 0, Math.PI * 2); o.fill(); }
  // hide the art behind the cloud
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (bg) {
    const fill = document.createElement('canvas');
    fill.width = off.width; fill.height = off.height;
    const f = fill.getContext('2d')!;
    f.drawImage(off, 0, 0);
    f.globalCompositeOperation = 'source-in';
    f.fillStyle = bg; f.fillRect(0, 0, fill.width, fill.height);
    ctx.drawImage(fill, 0, 0);
  } else {
    ctx.globalCompositeOperation = 'destination-out';
    ctx.drawImage(off, 0, 0);
  }
  ctx.restore();
  // outline = union minus inset union
  o.globalCompositeOperation = 'destination-out';
  for (const [cx, cy, rr] of circles) { o.beginPath(); o.arc(cx, cy, Math.max(0, rr - lw), 0, Math.PI * 2); o.fill(); }
  o.globalCompositeOperation = 'source-in';
  o.setTransform(1, 0, 0, 1, 0, 0);
  o.fillStyle = W; o.fillRect(0, 0, off.width, off.height);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(off, 0, 0);
  ctx.restore();
}

/** Text on a circle (rim of the patch). */
function arcText(ctx: C, s: string, cx: number, cy: number, r: number, mid: number, font: string, color: string, inside = false) {
  ctx.save();
  ctx.font = font; ctx.fillStyle = color; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const widths = [...s].map((ch) => ctx.measureText(ch).width * 1.18);
  const total = widths.reduce((a, b) => a + b, 0);
  let a = mid - (inside ? -1 : 1) * total / (2 * r);
  for (let i = 0; i < s.length; i++) {
    const step = widths[i] / r;
    const ang = a + (inside ? -1 : 1) * step / 2;
    ctx.save();
    ctx.translate(cx + Math.cos(ang) * r, cy + Math.sin(ang) * r);
    ctx.rotate(ang + (inside ? -Math.PI / 2 : Math.PI / 2));
    ctx.fillText(s[i], 0, 0);
    ctx.restore();
    a += (inside ? -1 : 1) * step;
  }
  ctx.restore();
}

/** The Sandbox Program mission patch, drawn as embroidery. */
export function patch(ctx: C, cx: number, cy: number, R: number, F: Fonts) {
  ctx.save();
  // merrowed border
  ctx.fillStyle = '#d9d9de';
  ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#14141a';
  ctx.beginPath(); ctx.arc(cx, cy, R * 0.94, 0, Math.PI * 2); ctx.fill();
  // rim band
  ctx.strokeStyle = '#d9d9de'; ctx.lineWidth = R * 0.012;
  ctx.beginPath(); ctx.arc(cx, cy, R * 0.72, 0, Math.PI * 2); ctx.stroke();
  // field: deep violet, stars
  const g = ctx.createRadialGradient(cx, cy - R * 0.2, R * 0.1, cx, cy, R * 0.72);
  g.addColorStop(0, '#2b2160'); g.addColorStop(1, '#120f26');
  ctx.fillStyle = g;
  ctx.beginPath(); ctx.arc(cx, cy, R * 0.71, 0, Math.PI * 2); ctx.fill();
  ctx.save();
  ctx.beginPath(); ctx.arc(cx, cy, R * 0.71, 0, Math.PI * 2); ctx.clip();
  const r = rng(2026);
  for (let i = 0; i < 70; i++) {
    const a = r() * Math.PI * 2, d = Math.sqrt(r()) * R * 0.7, s = R * (0.006 + r() * 0.01);
    ctx.fillStyle = rgba('#ffffff', 0.5 + r() * 0.5);
    ctx.fillRect(cx + Math.cos(a) * d, cy + Math.sin(a) * d, s, s);
  }
  // planet limb at the bottom
  ctx.fillStyle = '#0b0b0f';
  ctx.beginPath(); ctx.arc(cx, cy + R * 1.35, R * 0.92, 0, Math.PI * 2); ctx.fill();
  ctx.strokeStyle = VIOLET; ctx.lineWidth = R * 0.018;
  ctx.beginPath(); ctx.arc(cx, cy + R * 1.35, R * 0.92, Math.PI * 1.15, Math.PI * 1.85); ctx.stroke();
  // orbit ring
  ctx.strokeStyle = rgba('#ffffff', 0.85); ctx.lineWidth = R * 0.014;
  ctx.beginPath(); ctx.ellipse(cx, cy - R * 0.05, R * 0.62, R * 0.2, -0.32, 0, Math.PI * 2); ctx.stroke();
  // rocket on tower
  launchTower(ctx, cx - R * 0.02, cy + R * 0.48, R * 0.95, F, { lw: R * 0.016, color: '#ececf0' });
  // sandbox on the orbit
  mark(ctx, cx + R * 0.48, cy - R * 0.31, R * 0.09, VIOLET);
  ctx.restore();
  // rim text
  const rim = `600 ${R * 0.1}px ${F.mono}`;
  arcText(ctx, 'PLATINUM · SANDBOX PROGRAM', cx, cy, R * 0.83, -Math.PI / 2, rim, '#ececf0');
  arcText(ctx, 'EST. 2026', cx, cy, R * 0.83, Math.PI / 2, rim, '#ececf0', true);
  for (const a of [Math.PI * 0.17, Math.PI * 0.83]) {
    ctx.fillStyle = VIOLET;
    const s = R * 0.05;
    ctx.fillRect(cx + Math.cos(a) * R * 0.83 - s / 2, cy + Math.sin(a) * R * 0.83 - s / 2, s, s);
  }
  ctx.restore();
  embroider(ctx, cx - R, cy - R, R * 2, R * 2, R);
}

/** Thread texture: fine satin-stitch hatching over what's already drawn. */
function embroider(ctx: C, x: number, y: number, w: number, h: number, scale: number) {
  ctx.save();
  ctx.globalCompositeOperation = 'source-atop';
  const step = Math.max(1.4, scale * 0.012);
  ctx.lineWidth = step * 0.45;
  ctx.strokeStyle = 'rgba(0,0,0,0.22)';
  ctx.beginPath();
  for (let i = -h; i < w; i += step) { ctx.moveTo(x + i, y + h); ctx.lineTo(x + i + h * 0.6, y); }
  ctx.stroke();
  ctx.strokeStyle = 'rgba(255,255,255,0.07)';
  ctx.beginPath();
  for (let i = -h + step / 2; i < w; i += step) { ctx.moveTo(x + i, y + h); ctx.lineTo(x + i + h * 0.6, y); }
  ctx.stroke();
  ctx.restore();
}

// ── 1. Compute Unit Hoodie (chest print) ────────────────────────────────────────────────

function pcuBlueprint(ctx: C, W: number, _H: number, F: Fonts) {
  const u = W / 1000;
  corners(ctx, 20 * u, 20 * u, 960 * u, 1210 * u, 40 * u, rgba(WHITE, 0.8), 2 * u);
  text(ctx, 'DWG. PCU-1 / SHEET 01 OF 01', 50 * u, 70 * u, { font: `500 ${16 * u}px ${F.mono}`, color: rgba(WHITE, 0.75), ls: 2 * u });
  text(ctx, 'SCALE 1 : 20', 950 * u, 70 * u, { font: `500 ${16 * u}px ${F.mono}`, color: rgba(WHITE, 0.75), ls: 2 * u, align: 'right' });
  const k = 95 * u, cx = 500 * u, cy = 470 * u;
  computeUnit(ctx, cx, cy, k, F, u);
  const p = iso(cx, cy, k);
  dimension(ctx, p(-0.9, 0, -5.6), p(-0.9, 0, 5.6), '11.2 M SPAN', F, u, [-30 * u, -50 * u]);
  dimension(ctx, p(1, -0.8, 1), p(1, 0.8, 1), '1.6 M', F, u, [40 * u, 0]);
  // title block
  const tx = 60 * u, ty = 900 * u, tw = 880 * u, th = 290 * u;
  ctx.strokeStyle = rgba(WHITE, 0.85); ctx.lineWidth = 2 * u;
  ctx.strokeRect(tx, ty, tw, th);
  line(ctx, [[tx, ty + 110 * u], [tx + tw, ty + 110 * u]], rgba(WHITE, 0.85), 2 * u);
  lockup(ctx, tx + 28 * u, ty + 30 * u, 28 * u, WHITE);
  text(ctx, 'COMPUTE UNIT', tx + tw - 28 * u, ty + 70 * u, { font: `500 ${30 * u}px ${F.mono}`, color: WHITE, align: 'right', ls: 6 * u });
  const cells: [string, string][] = [['MODEL', 'PCU-1'], ['BOOT', 'ON DEMAND'], ['ISOLATION', 'MICROVM'], ['BILLING', 'PER SECOND']];
  const cw = tw / 4;
  cells.forEach(([kk, v], i) => {
    const x = tx + i * cw;
    if (i) line(ctx, [[x, ty + 110 * u], [x, ty + th]], rgba(WHITE, 0.85), 2 * u);
    text(ctx, kk, x + 22 * u, ty + 150 * u, { font: `500 ${15 * u}px ${F.mono}`, color: rgba(WHITE, 0.6), ls: 2 * u });
    text(ctx, v, x + 22 * u, ty + 225 * u, { font: `300 ${(v.length > 7 ? 30 : 42) * u}px ${F.display}`, color: i === 1 ? VIOLET : WHITE, ls: 1 * u });
  });
  text(ctx, 'STATE: STOP · RESUME · SNAPSHOT · FORK', tx + 22 * u, ty + th - 22 * u, { font: `500 ${14 * u}px ${F.mono}`, color: rgba(WHITE, 0.6), ls: 2 * u });
}

function chestMark(ctx: C, W: number) {
  const u = W / 400;
  mark(ctx, 150 * u, 50 * u, 100 * u, '#ffffff');
}

// ── 2. Sandbox Program Patch Tee ──────────────────────────────────────────

function patchBack(ctx: C, W: number, _H: number, F: Fonts) {
  const u = W / 1000;
  patch(ctx, 500 * u, 470 * u, 400 * u, F);
  text(ctx, 'MISSION PT-01', 500 * u, 960 * u, { font: `300 ${64 * u}px ${F.display}`, color: WHITE, align: 'center', ls: 2 * u });
  text(ctx, 'EVERY AGENT GETS ITS OWN COMPUTER.', 500 * u, 1020 * u, { font: `500 ${22 * u}px ${F.mono}`, color: rgba(WHITE, 0.85), align: 'center', ls: 4 * u });
}

function patchChest(ctx: C, W: number, _H: number, F: Fonts) {
  patch(ctx, W / 2, W / 2, W * 0.46, F);
}

// ── 3. Scale Tee ──────────────────────────────────────────────────────────

function latticeSmall(ctx: C, cx: number, cy: number, s: number, lw: number) {
  const p = iso(cx, cy, s);
  for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) box(ctx, p, i - 1, j - 1, -1, 1, 1, 1, WHITE, lw, false);
  for (let i = 0; i <= 2; i++) for (let j = 0; j <= 2; j++) {
    const q = p(i - 1, j - 1, 0);
    ctx.fillStyle = WHITE; ctx.fillRect(q[0] - lw * 1.6, q[1] - lw * 1.6, lw * 3.2, lw * 3.2);
  }
}

function unitCell(ctx: C, cx: number, cy: number, s: number, lw: number) {
  const p = iso(cx, cy, s);
  box(ctx, p, -0.5, -0.5, -0.5, 1, 1, 1, WHITE, lw, true);
  // face-centre atoms, the front face's in violet
  const faces: [number, number, number][] = [[0.5, 0, 0], [0, 0.5, 0], [0, 0, -0.5], [-0.5, 0, 0], [0, -0.5, 0], [0, 0, 0.5]];
  faces.forEach(([x, y, z], i) => {
    const q = p(x, y, z);
    const r = lw * (i === 0 ? 4 : 2.6);
    ctx.fillStyle = i === 0 ? VIOLET : WHITE;
    ctx.fillRect(q[0] - r, q[1] - r, r * 2, r * 2);
  });
}

function atom(ctx: C, cx: number, cy: number, s: number, lw: number) {
  ctx.save(); ctx.strokeStyle = WHITE; ctx.lineWidth = lw;
  for (const a of [0, Math.PI / 3, -Math.PI / 3]) { ctx.beginPath(); ctx.ellipse(cx, cy, s, s * 0.32, a, 0, Math.PI * 2); ctx.stroke(); }
  ctx.fillStyle = VIOLET; ctx.beginPath(); ctx.arc(cx, cy, s * 0.14, 0, Math.PI * 2); ctx.fill();
  ctx.restore();
}

function quarks(ctx: C, cx: number, cy: number, s: number, lw: number) {
  ctx.save(); ctx.strokeStyle = WHITE; ctx.lineWidth = lw;
  ctx.beginPath(); ctx.arc(cx, cy, s, 0, Math.PI * 2); ctx.stroke();
  const pts: P[] = [0, 1, 2].map((i) => [cx + Math.cos(-Math.PI / 2 + i * 2.094) * s * 0.45, cy + Math.sin(-Math.PI / 2 + i * 2.094) * s * 0.45]);
  // gluon springs between the three
  for (let i = 0; i < 3; i++) {
    const [a, b] = [pts[i], pts[(i + 1) % 3]];
    ctx.beginPath();
    for (let t = 0; t <= 1.0001; t += 0.02) {
      const nx = -(b[1] - a[1]), ny = b[0] - a[0], nl = Math.hypot(nx, ny);
      const w = Math.sin(t * Math.PI * 12) * s * 0.06;
      const x = a[0] + (b[0] - a[0]) * t + (nx / nl) * w, y = a[1] + (b[1] - a[1]) * t + (ny / nl) * w;
      if (t === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
  pts.forEach((q, i) => { ctx.fillStyle = i === 0 ? VIOLET : WHITE; ctx.beginPath(); ctx.arc(q[0], q[1], s * 0.13, 0, Math.PI * 2); ctx.fill(); });
  ctx.restore();
}

function foam(ctx: C, cx: number, cy: number, s: number) {
  const r = rng(35);
  for (let i = 0; i < 520; i++) {
    const a = r() * Math.PI * 2, d = Math.sqrt(r()) * s, q = 1 + r() * 3;
    ctx.fillStyle = rgba(WHITE, 0.3 + r() * 0.7);
    ctx.fillRect(cx + Math.cos(a) * d, cy + Math.sin(a) * d, q, q);
  }
}

function scaleBack(ctx: C, W: number, _H: number, F: Fonts) {
  const u = W / 1000;
  text(ctx, 'FROM ORBIT TO ATOM', 80 * u, 80 * u, { font: `500 ${22 * u}px ${F.mono}`, color: WHITE, ls: 5 * u });
  text(ctx, 'ZOOM ×10³⁵', 920 * u, 80 * u, { font: `500 ${22 * u}px ${F.mono}`, color: rgba(WHITE, 0.7), ls: 3 * u, align: 'right' });
  line(ctx, [[80 * u, 105 * u], [920 * u, 105 * u]], rgba(WHITE, 0.8), 2 * u);
  const rail = 330 * u;
  const rows: [string, string, (y: number) => void][] = [
    ['1.0 m', 'COMPUTE UNIT', (y) => computeUnit(ctx, 190 * u, y + 10 * u, 17 * u, F, u, false)],
    ['1.0 nm', 'PT LATTICE', (y) => latticeSmall(ctx, 190 * u, y + 10 * u, 34 * u, 1.6 * u)],
    ['3.92 Å', 'UNIT CELL', (y) => unitCell(ctx, 190 * u, y, 62 * u, 2 * u)],
    ['1.0 am', 'QUARKS', (y) => quarks(ctx, 190 * u, y, 62 * u, 2 * u)],
    ['1.6 × 10⁻³⁵ m', 'PLANCK FOAM', (y) => foam(ctx, 190 * u, y, 70 * u)],
  ];
  const top = 220 * u, step = 205 * u;
  line(ctx, [[rail, top - 40 * u], [rail, top + step * 4 + 40 * u]], rgba(WHITE, 0.7), 2 * u);
  rows.forEach(([v, name, draw], i) => {
    const y = top + i * step;
    draw(y);
    line(ctx, [[rail - 14 * u, y], [rail + 14 * u, y]], WHITE, 3 * u);
    text(ctx, 'SCALE', rail + 40 * u, y - 34 * u, { font: `500 ${15 * u}px ${F.mono}`, color: rgba(WHITE, 0.6), ls: 3 * u });
    text(ctx, v, rail + 38 * u, y + 26 * u, { font: `300 ${64 * u}px ${F.display}`, color: i === 2 ? VIOLET : WHITE, ls: 1 * u });
    text(ctx, name, 920 * u, y - 34 * u, { font: `500 ${15 * u}px ${F.mono}`, color: rgba(WHITE, 0.75), ls: 3 * u, align: 'right' });
    if (i < rows.length - 1) for (let t = 1; t < 5; t++) line(ctx, [[rail - 6 * u, y + (step * t) / 5], [rail + 6 * u, y + (step * t) / 5]], rgba(WHITE, 0.5), 1.2 * u);
  });
  line(ctx, [[80 * u, 1170 * u], [920 * u, 1170 * u]], rgba(WHITE, 0.8), 2 * u);
  lockup(ctx, 80 * u, 1192 * u, 18 * u, WHITE);
  text(ctx, 'ISOLATION AT EVERY SCALE', 920 * u, 1219 * u, { font: `500 ${16 * u}px ${F.mono}`, color: rgba(WHITE, 0.7), ls: 3 * u, align: 'right' });
}

// ── 4. Swarm Tee ──────────────────────────────────────────────────────────

function swarmBack(ctx: C, W: number, _H: number, F: Fonts) {
  const u = W / 1000;
  text(ctx, 'ONE AGENT · ONE BOX', 500 * u, 90 * u, { font: `500 ${24 * u}px ${F.mono}`, color: WHITE, ls: 6 * u, align: 'center' });
  const cx = 500 * u, cy = 560 * u, R = 150 * u;
  // planet: hatched sphere
  ctx.save();
  ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.clip();
  ctx.strokeStyle = rgba(WHITE, 0.55); ctx.lineWidth = 1.4 * u;
  for (let y = -R; y <= R; y += 9 * u) { ctx.beginPath(); ctx.moveTo(cx - R, cy + y); ctx.lineTo(cx + R, cy + y + R * 0.15); ctx.stroke(); }
  ctx.restore();
  ctx.strokeStyle = WHITE; ctx.lineWidth = 2.4 * u;
  ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.stroke();
  // orbital shells packed with sandboxes; back halves behind the planet
  const r = rng(10000);
  const shells = [[1.6, 0.42, -0.35, 70], [2.25, 0.55, 0.28, 110], [2.95, 0.36, -0.12, 150]] as const;
  for (const pass of ['back', 'front'] as const) {
    shells.forEach(([k, e, rot, n], si) => {
      const a = R * k, b = a * e;
      ctx.save(); ctx.translate(cx, cy); ctx.rotate(rot);
      if (pass === 'back') {
        ctx.strokeStyle = rgba(WHITE, 0.35); ctx.lineWidth = 1.2 * u; ctx.setLineDash([6 * u, 6 * u]);
        ctx.beginPath(); ctx.ellipse(0, 0, a, b, 0, Math.PI, Math.PI * 2); ctx.stroke();
      } else {
        ctx.strokeStyle = rgba(WHITE, 0.7); ctx.lineWidth = 1.4 * u;
        ctx.beginPath(); ctx.ellipse(0, 0, a, b, 0, 0, Math.PI); ctx.stroke();
      }
      for (let i = 0; i < n; i++) {
        const t = (i / n) * Math.PI * 2 + r() * 0.02;
        const front = Math.sin(t) > 0;
        if ((pass === 'front') !== front) continue;
        const x = Math.cos(t) * a, y = Math.sin(t) * b;
        const s = (front ? 9 : 6) * u * (1 + si * 0.15);
        const hot = (i * 7 + si * 3) % 23 === 0;
        ctx.fillStyle = hot ? VIOLET : rgba(WHITE, front ? 0.95 : 0.45);
        ctx.fillRect(x - s / 2, y - s / 2, s, s);
      }
      ctx.restore();
    });
    if (pass === 'back') {
      // re-draw the planet over the back halves
      ctx.save(); ctx.globalCompositeOperation = 'destination-out';
      ctx.beginPath(); ctx.arc(cx, cy, R - 1.2 * u, 0, Math.PI * 2); ctx.fill(); ctx.restore();
      ctx.save(); ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.clip();
      ctx.strokeStyle = rgba(WHITE, 0.55); ctx.lineWidth = 1.4 * u;
      for (let y = -R; y <= R; y += 9 * u) { ctx.beginPath(); ctx.moveTo(cx - R, cy + y); ctx.lineTo(cx + R, cy + y + R * 0.15); ctx.stroke(); }
      ctx.restore();
      ctx.strokeStyle = WHITE; ctx.lineWidth = 2.4 * u;
      ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.stroke();
    }
  }
  text(ctx, '1,000,000,000', 500 * u, 1030 * u, { font: `300 ${70 * u}px ${F.display}`, color: WHITE, align: 'center', ls: 2 * u });
  text(ctx, 'AGENTS. ONE FILESYSTEM.', 500 * u, 1100 * u, { font: `500 ${26 * u}px ${F.mono}`, color: WHITE, align: 'center', ls: 6 * u });
  lockup(ctx, 500 * u - lockupWidth(16 * u) / 2, 1160 * u, 16 * u, rgba(WHITE, 0.75));
}

// ── 5. Cap ────────────────────────────────────────────────────────────────

/** The cap's one embroidery: the face-centred mark, alone, on the front panel. */
function capFront(ctx: C, W: number) {
  mark(ctx, W * 0.14, W * 0.14, W * 0.72, '#e4e4e8');
  embroider(ctx, 0, 0, W, W, W * 2);
}

// ── 8. The AI Agent Cloud (the homepage hero, as a back print) ───────────

/** A tilted plane of agent cells receding to a violet horizon, the way hero A
 *  draws it; THE AI AGENT CLOUD set in Syncopate above. 1000 × 1250. */
function cloudBack(ctx: C, W: number, _H: number, F: Fonts) {
  const u = W / 1000;
  // horizon glow: fine violet stipple in a soft ellipse, feathered on every side
  const hz = 420 * u, r = rng(78), gx = 500 * u, rx = 470 * u, ry = 150 * u;
  for (let i = 0; i < 42000; i++) {
    const a = r() * Math.PI * 2, d = Math.sqrt(r());
    const x = gx + Math.cos(a) * d * rx, y = hz - 30 * u + Math.sin(a) * d * ry * (Math.sin(a) < 0 ? 1.15 : 0.55);
    const w = Math.pow(1 - d, 1.6);
    if (r() > w) continue;
    ctx.fillStyle = rgba(VIOLET, 0.25 + 0.7 * w);
    const sz = (0.8 + r() * 1.0) * u; ctx.fillRect(x, y, sz, sz);
  }
  // the plane, in true perspective: world cells (X, Z) projected toward a
  // vanishing point on the horizon; near rows large, far rows hairline. It is
  // drawn on its own layer, then masked: an ellipse so no straight edge shows,
  // and a fade at the horizon so the far rows melt into the glow.
  const L = document.createElement('canvas'); L.width = ctx.canvas.width; L.height = ctx.canvas.height;
  const lc = L.getContext('2d')!; lc.setTransform(ctx.getTransform());
  const f = 330 * u, camH = 1.6, vx = 500 * u;
  const proj = (X: number, Z: number): [number, number] => [vx + (X * f) / Z, hz + (camH * f) / Z];
  const cw = 0.5, cd = 0.2, sx = 0.74, sz = 0.3;
  for (let zi = 120; zi >= 0; zi--) {
    const z0 = 0.78 + zi * sz, z1 = z0 + cd;
    const near = Math.min(1, 1.6 / z0);
    for (let xi = -70; xi <= 70; xi++) {
      const x0 = xi * sx + (zi % 2 ? sx / 2 : 0) - cw / 2, x1 = x0 + cw;
      const p0 = proj(x0, z1), p1 = proj(x1, z1), p2 = proj(x1, z0), p3 = proj(x0, z0);
      if (p2[0] < -40 * u || p3[0] > W + 40 * u) continue;
      const h = Math.sin(xi * 127.1 + zi * 311.7) * 43758.5453, lit = h - Math.floor(h) < 0.022 && zi > 2;
      lc.beginPath(); lc.moveTo(p0[0], p0[1]); lc.lineTo(p1[0], p1[1]); lc.lineTo(p2[0], p2[1]); lc.lineTo(p3[0], p3[1]); lc.closePath();
      if (lit) { lc.fillStyle = rgba(VIOLET, 0.25 + 0.3 * near); lc.fill(); }
      lc.strokeStyle = lit ? VIOLET : rgba(WHITE, 0.12 + 0.8 * near);
      lc.lineWidth = Math.max(0.9 * u, 2.2 * u * near);
      lc.stroke();
    }
  }
  lc.save();
  lc.globalCompositeOperation = 'destination-in';
  lc.translate(500 * u, 640 * u); lc.scale(1, 0.8);
  const vg = lc.createRadialGradient(0, 0, 0, 0, 0, 560 * u);
  vg.addColorStop(0, 'rgba(0,0,0,1)'); vg.addColorStop(0.55, 'rgba(0,0,0,1)'); vg.addColorStop(1, 'rgba(0,0,0,0)');
  lc.fillStyle = vg; lc.fillRect(-2000 * u, -2000 * u, 4000 * u, 4000 * u);
  lc.restore();
  lc.save(); lc.globalCompositeOperation = 'destination-out';
  const hf = lc.createLinearGradient(0, hz - 2 * u, 0, hz + 90 * u); hf.addColorStop(0, 'rgba(0,0,0,0.85)'); hf.addColorStop(1, 'rgba(0,0,0,0)');
  lc.fillStyle = hf; lc.fillRect(0, hz - 2 * u, W, 92 * u);
  lc.restore();
  ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.drawImage(L, 0, 0); ctx.restore();
  // the title, drawn last so the masks above never touch it
  syncText(ctx, 'THE AI AGENT CLOUD', 500 * u, 64 * u, 40 * u, WHITE, 'center', 0.16);
  text(ctx, 'SANDBOXES · VOLUMES · INFERENCE', 500 * u, 160 * u, { font: `500 ${17 * u}px ${F.mono}`, color: rgba(WHITE, 0.72), ls: 5 * u, align: 'center' });
}

/** Left chest: the lockup, small. 400 × 120. */
function lockupChest(ctx: C, W: number) {
  const cap = W / lockupWidth(1) * 0.94;
  lockup(ctx, W * 0.03, (W * 0.3 - 1.45 * cap) / 2, cap, '#ececef');
}

// ── 9. Reveal (the site's footer, worn) ───────────────────────────────────

/** PLATINUM across the back, edge to edge, with the grain glowing up behind
 *  it and one small line under. 1000 × 560. */
function revealBack(ctx: C, W: number, H: number, F: Fonts) {
  const u = W / 1000, r = rng(21);
  // grain rising from below the word: a soft ellipse, feathered everywhere
  const cx = 500 * u, cy = H * 0.86, rx = 560 * u, ry = H * 0.55;
  for (let i = 0; i < 52000; i++) {
    const a = r() * Math.PI * 2, d = Math.sqrt(r());
    const x = cx + Math.cos(a) * d * rx, y = cy + Math.sin(a) * d * ry;
    if (y > H || x < 0 || x > W) continue;
    const w = Math.pow(1 - d, 1.4);
    if (r() > w) continue;
    ctx.fillStyle = rgba(VIOLET, 0.2 + 0.7 * w);
    const s = (0.8 + r() * 1.1) * u; ctx.fillRect(x, y, s, s);
  }
  ctx.save(); ctx.globalCompositeOperation = 'destination-out';
  const g = ctx.createLinearGradient(0, H * 0.82, 0, H); g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(1, 'rgba(0,0,0,1)');
  ctx.fillStyle = g; ctx.fillRect(0, H * 0.82, W, H * 0.18); ctx.restore();
  const cap = (W * 0.96) / SYNC_WIDTH * SYNC_CAP, top = 150 * u;
  ctx.save(); ctx.translate(W * 0.02, top); ctx.scale(cap / SYNC_CAP, cap / SYNC_CAP);
  ctx.fillStyle = '#f2f2f5'; ctx.fill(new Path2D(SYNC_PATH)); ctx.restore();
  text(ctx, 'THE AI AGENT CLOUD', 20 * u, top + cap + 64 * u, { font: `500 ${15 * u}px ${F.mono}`, color: rgba(WHITE, 0.85), ls: 4 * u });
  text(ctx, 'PLATINUM.DEV', W - 20 * u, top + cap + 64 * u, { font: `500 ${15 * u}px ${F.mono}`, color: rgba(WHITE, 0.85), ls: 4 * u, align: 'right' });
}

// ── 7. Mission stickers (each a die-cut piece on transparency) ────────────

export const STICKERS = ['mark', 'patch', 'rocket', 'satellite', 'cli', 'ms', 'iso'] as const;
export type StickerId = (typeof STICKERS)[number];

/** Draw one sticker centred in a box; returns nothing, adds a white die-cut border. */
function sticker(ctx: C, id: StickerId, x: number, y: number, s: number, F: Fonts) {
  const art = document.createElement('canvas');
  const px = Math.max(8, Math.round(s * (ctx.getTransform().a || 1)));
  art.width = px; art.height = px;
  const a = art.getContext('2d')!;
  const k = px / 400;
  a.scale(k, k);
  const T = (t: string, xx: number, yy: number, font: string, color: string, align: CanvasTextAlign = 'center', ls = 0) => text(a, t, xx, yy, { font, color, align, ls });
  switch (id) {
    case 'mark':
      a.fillStyle = '#f4f4f7'; a.fillRect(40, 40, 320, 320);
      mark(a, 70, 70, 260, INK);
      break;
    case 'patch':
      patch(a, 200, 200, 170, F);
      break;
    case 'rocket':
      a.fillStyle = '#16131f'; a.fillRect(70, 20, 260, 360);
      launchTower(a, 200, 330, 290, F, { lw: 3, cloud: true, bg: '#16131f' });
      break;
    case 'satellite':
      a.fillStyle = '#1b1830'; a.beginPath(); a.arc(200, 200, 170, 0, Math.PI * 2); a.fill();
      computeUnit(a, 200, 215, 26, F, 0.4, false);
      break;
    case 'cli':
      a.fillStyle = '#0e0e12'; a.fillRect(10, 140, 380, 110);
      T('$', 40, 208, `700 34px ${F.mono}`, '#4dff9a', 'left');
      T('pt sandbox create', 72, 208, `500 30px ${F.mono}`, '#f4f4f7', 'left');
      break;
    case 'ms':
      a.fillStyle = VIOLET; a.fillRect(30, 110, 340, 180);
      T('ON DEMAND', 200, 230, `300 56px ${F.display}`, INK);
      break;
    case 'iso':
      a.fillStyle = '#f4f4f7'; a.fillRect(20, 120, 360, 160);
      T('Isolation,', 200, 192, `500 44px ${F.mono}`, INK);
      T('by design.', 200, 244, `500 44px ${F.mono}`, INK);
      break;
  }
  // die-cut: dilate the art's alpha into a white border + soft shadow
  const cut = document.createElement('canvas');
  cut.width = px; cut.height = px;
  const c = cut.getContext('2d')!;
  const b = Math.max(2, px * 0.03);
  for (let i = 0; i < 16; i++) {
    const t = (i / 16) * Math.PI * 2;
    c.drawImage(art, Math.cos(t) * b, Math.sin(t) * b);
  }
  c.globalCompositeOperation = 'source-in';
  c.fillStyle = '#ffffff'; c.fillRect(0, 0, px, px);
  c.globalCompositeOperation = 'source-over';
  c.drawImage(art, 0, 0);
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.35)'; ctx.shadowBlur = s * 0.03; ctx.shadowOffsetY = s * 0.012;
  ctx.drawImage(cut, x, y, s, s);
  ctx.restore();
}

/** Stickers as they land on a laptop lid: the patch covers the lid's logo. */
function laptopStickers(ctx: C, W: number, _H: number, F: Fonts) {
  const u = W / 1000;
  const lay: [StickerId, number, number, number, number][] = [
    ['patch', 445, 545, 390, -0.06], ['mark', 150, 200, 150, 0.1], ['rocket', 790, 260, 190, -0.08],
    ['ms', 170, 840, 200, 0.12], ['cli', 760, 870, 300, -0.04], ['satellite', 830, 610, 170, 0.05], ['iso', 380, 230, 250, -0.03],
  ];
  for (const [id, cx, cy, s, rot] of lay) {
    ctx.save();
    ctx.translate(cx * u, cy * u);
    ctx.rotate(rot);
    sticker(ctx, id, -s / 2 * u, -s / 2 * u, s * u, F);
    ctx.restore();
  }
}

function stickerSheet(ctx: C, W: number, H: number, F: Fonts) {
  const u = W / 1000;
  const lay: [StickerId, number, number, number, number][] = [
    ['patch', 40, 40, 440, -0.05], ['mark', 520, 60, 300, 0.08], ['rocket', 520, 380, 330, -0.06],
    ['satellite', 60, 500, 340, 0.04], ['ms', 380, 560, 280, -0.1], ['cli', 600, 700, 380, 0.03], ['iso', 70, 820, 380, 0.07],
  ];
  for (const [id, x, y, s, rot] of lay) {
    ctx.save();
    ctx.translate((x + s / 2) * u, (y + s / 2) * u);
    ctx.rotate(rot);
    sticker(ctx, id, -s / 2 * u, -s / 2 * u, s * u, F);
    ctx.restore();
  }
  void H;
}

// ── registry ──────────────────────────────────────────────────────────────

export type PrintKey =
  | 'pcu-blueprint' | 'chest-mark' | 'laptop-stickers' | 'patch-back' | 'patch-chest' | 'scale-back'
  | 'swarm-back' | 'cap-front' | 'sticker-sheet' | 'dev-back' | 'dev-poster'
  | 'cloud-back' | 'lockup-chest' | 'reveal-back' | 'dev-zip-back' | 'plain-chest';

type PrintSpec = { w: number; h: number; draw: (ctx: C, W: number, H: number, F: Fonts) => void; assets?: string[] };

export const PRINTS: Record<PrintKey, PrintSpec> = {
  'dev-back': { w: 1000, h: 1130, draw: devBack, assets: DEV_ASSETS },
  'dev-poster': { w: 1000, h: 1414, draw: devPoster, assets: DEV_ASSETS },
  'pcu-blueprint': { w: 1000, h: 1250, draw: pcuBlueprint },
  'laptop-stickers': { w: 1000, h: 1000, draw: laptopStickers },
  'chest-mark': { w: 400, h: 200, draw: (c, W) => chestMark(c, W) },
  'patch-back': { w: 1000, h: 1100, draw: patchBack },
  'patch-chest': { w: 400, h: 400, draw: patchChest },
  'scale-back': { w: 1000, h: 1250, draw: scaleBack },
  'swarm-back': { w: 1000, h: 1250, draw: swarmBack },
  'cap-front': { w: 400, h: 400, draw: (c, W) => capFront(c, W) },
  'sticker-sheet': { w: 1000, h: 1100, draw: stickerSheet },
  'cloud-back': { w: 1000, h: 1250, draw: cloudBack },
  'lockup-chest': { w: 400, h: 120, draw: (c, W) => lockupChest(c, W) },
  'reveal-back': { w: 1000, h: 560, draw: revealBack },
  'dev-zip-back': { w: 1000, h: 1120, draw: devZipBack, assets: DEV_ASSETS },
  'plain-chest': { w: 400, h: 400, draw: (c, W) => plainChest(c, W) },
};

export function printSize(key: PrintKey) { return PRINTS[key]; }

export function renderPrint(key: PrintKey, scale = 1) {
  const spec = PRINTS[key];
  const c = document.createElement('canvas');
  c.width = Math.round(spec.w * scale); c.height = Math.round(spec.h * scale);
  const ctx = c.getContext('2d')!;
  ctx.scale(scale, scale);
  spec.draw(ctx, spec.w, spec.h, readFonts());
  return c;
}

/** Fonts loaded and the print's image tiles decoded: renderPrint can run. */
function ready(key: PrintKey) {
  // canvas text only uses a webfont once it is loaded: ask for the display face
  const display = readFonts().display;
  return Promise.all([document.fonts.load(`300 48px ${display}`).catch(() => []), document.fonts.ready, loadAssets(PRINTS[key].assets ?? [])]);
}

const cache = new Map<string, Promise<HTMLCanvasElement>>();
/** The print at mockup resolution, once fonts and tiles are ready. Cached per key. */
export function printCanvas(key: PrintKey, scale = 2): Promise<HTMLCanvasElement> {
  const id = `${key}@${scale}`;
  let hit = cache.get(id);
  if (!hit) {
    hit = ready(key).then(() => renderPrint(key, scale));
    cache.set(id, hit);
    hit.catch(() => cache.delete(id));
  }
  return hit;
}

/** The print as a PNG data URL (for <image> tags), once fonts are ready. */
export function printUrl(key: PrintKey, scale = 1): Promise<string> {
  if (!(key in PRINTS)) return Promise.resolve('');
  return printCanvas(key, scale).then((c) => c.toDataURL('image/png'));
}

export function downloadPrint(key: PrintKey, scale: number, name: string) {
  ready(key).then(() => {
    renderPrint(key, scale).toBlob((b) => {
      if (!b) return;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(b);
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    }, 'image/png');
  });
}
