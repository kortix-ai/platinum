import { satellite, rocket, swarm, grain } from './space';
import { CAP, MARK_GAP, STROKE, layoutWord, markPathAt } from './wordmark-geometry.mjs';

// Platinum generative imagery — the twelve "plates" every cover, banner,
// poster and garment print is drawn from. Pure canvas-2D, seeded, no assets:
// the same (generator, seed, accent, t) always draws the same picture, so a
// cover exported today re-renders identically tomorrow.
//
// Every generator draws into CSS-pixel space (the caller scales for DPR) on
// the ink background, in platinum white, with at most one accent color.

export type DrawArgs = {
  ctx: CanvasRenderingContext2D;
  w: number;
  h: number;
  seed: number;
  t: number;
  accent: string;
};

export type Generator = {
  id: GenId;
  name: string;
  fig: string;
  /** the SCALE readout shown with the plate, as on the landing's HUD */
  scale: string;
  caption: string;
  animated: boolean;
  draw: (a: DrawArgs) => void;
};

export type GenId = 'satellite' | 'rocket' | 'swarm' | 'grain' | 'lattice' | 'contour' | 'dither' | 'streaks' | 'circuit' | 'ridges' | 'globe' | 'boot';

export const INK = '#0b0b0d';
export const PAPER = '#f4f4f7';

// Violet is the brand's one colour (the landing's grain field, the ion
// engine's glow). The rest are status lights: they mark state, never decorate.
export const ACCENTS = [
  { id: 'violet', name: 'Ion Violet', hex: '#8b7bff', use: 'The brand colour. Grain fields, the live cell, the one highlight.' },
  { id: 'none', name: 'Bare Metal', hex: '#e8e8ec', use: 'No accent. Platinum line art on ink.' },
  { id: 'phosphor', name: 'Go', hex: '#4dff9a', use: 'Status only: running, healthy, shipped.' },
  { id: 'ember', name: 'Abort', hex: '#ff5b35', use: 'Status only: errors, alarms, abort.' },
] as const;

// ── seeded randomness + value noise ─────────────────────────────────────────

export function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = s;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

function hash3(x: number, y: number, z: number, seed: number) {
  let h = (x * 374761393 + y * 668265263 + z * 2147483647 + seed * 144665) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

const fade = (t: number) => t * t * (3 - 2 * t);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

export function noise3(x: number, y: number, z: number, seed = 0) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const xf = fade(x - xi), yf = fade(y - yi), zf = fade(z - zi);
  const c = (dx: number, dy: number, dz: number) => hash3(xi + dx, yi + dy, zi + dz, seed);
  return lerp(
    lerp(lerp(c(0, 0, 0), c(1, 0, 0), xf), lerp(c(0, 1, 0), c(1, 1, 0), xf), yf),
    lerp(lerp(c(0, 0, 1), c(1, 0, 1), xf), lerp(c(0, 1, 1), c(1, 1, 1), xf), yf),
    zf,
  );
}

export function fbm(x: number, y: number, z: number, seed = 0, oct = 4) {
  let v = 0, a = 0.5, f = 1, n = 0;
  for (let i = 0; i < oct; i++) {
    v += a * noise3(x * f, y * f, z * f, seed + i * 17);
    n += a; a *= 0.5; f *= 2.03;
  }
  return v / n;
}

export function rgba(hex: string, a: number) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

function hexRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const WHITE = '#e8e8ec';

function clear({ ctx, w, h }: DrawArgs) {
  ctx.fillStyle = INK;
  ctx.fillRect(0, 0, w, h);
}

/** Hairline survey grid + corner ticks — the "plate" furniture. */
export function surveyGrid(ctx: CanvasRenderingContext2D, w: number, h: number, step: number, alpha = 0.07) {
  ctx.strokeStyle = rgba(WHITE, alpha);
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = step; x < w; x += step) { ctx.moveTo(Math.round(x) + 0.5, 0); ctx.lineTo(Math.round(x) + 0.5, h); }
  for (let y = step; y < h; y += step) { ctx.moveTo(0, Math.round(y) + 0.5); ctx.lineTo(w, Math.round(y) + 0.5); }
  ctx.stroke();
}

// ── 01 LATTICE — the face-centred cubic crystal of platinum ────────────────

type V3 = [number, number, number];
const latticeCache = new Map<number, { atoms: V3[]; face: boolean[]; bonds: [number, number][] }>();

function fccLattice(n: number) {
  const hit = latticeCache.get(n);
  if (hit) return hit;
  const atoms: V3[] = [], face: boolean[] = [];
  const key = new Map<string, number>();
  const add = (p: V3, f: boolean) => {
    const k = p.join(',');
    if (key.has(k)) return;
    key.set(k, atoms.length); atoms.push(p); face.push(f);
  };
  for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) for (let k = 0; k <= n; k++) {
    add([i, j, k], false);
    if (i < n && j < n) add([i + 0.5, j + 0.5, k], true);
    if (i < n && k < n) add([i + 0.5, j, k + 0.5], true);
    if (j < n && k < n) add([i, j + 0.5, k + 0.5], true);
  }
  const bonds: [number, number][] = [];
  for (let a = 0; a < atoms.length; a++) for (let b = a + 1; b < atoms.length; b++) {
    const dx = atoms[a][0] - atoms[b][0], dy = atoms[a][1] - atoms[b][1], dz = atoms[a][2] - atoms[b][2];
    if (Math.abs(dx * dx + dy * dy + dz * dz - 0.5) < 1e-6) bonds.push([a, b]);
  }
  const out = { atoms, face, bonds };
  latticeCache.set(n, out);
  return out;
}

function lattice(a: DrawArgs) {
  const { ctx, w, h, seed, t, accent } = a;
  clear(a);
  surveyGrid(ctx, w, h, Math.max(48, Math.min(w, h) / 8), 0.05);
  const n = 4;
  const { atoms, face, bonds } = fccLattice(n);
  const r = rng(seed);
  const yaw = r() * 6.28 + t * 0.09, pitch = 0.42 + 0.1 * Math.sin(t * 0.13);
  const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
  const D = n * 2.6, f = Math.min(w, h) * 1.25, ox = w * (0.5 + (r() - 0.5) * 0.18), oy = h * 0.5;
  const proj = (p: V3): V3 => {
    const x = p[0] - n / 2, y = p[1] - n / 2, z = p[2] - n / 2;
    const x1 = x * cy - z * sy, z1 = x * sy + z * cy;
    const y1 = y * cp - z1 * sp, z2 = y * sp + z1 * cp;
    const s = f / (z2 + D);
    return [ox + x1 * s, oy + y1 * s, z2];
  };
  const P = atoms.map(proj);
  const depth = (z: number) => Math.max(0.08, Math.min(1, 0.62 - z / (n * 1.4)));

  // point-cloud dust: atoms smeared into a cloud, the sampled-crystal look
  const dr = rng(seed + 9);
  for (let i = 0; i < 9000; i++) {
    const src = atoms[(dr() * atoms.length) | 0];
    const g = () => (dr() + dr() + dr() - 1.5) * 0.22;
    const q = proj([src[0] + g(), src[1] + g(), src[2] + g()]);
    ctx.fillStyle = rgba(WHITE, depth(q[2]) * 0.22);
    ctx.fillRect(q[0], q[1], 1, 1);
  }

  for (let bucket = 0; bucket < 4; bucket++) {
    ctx.beginPath();
    for (const [i, j] of bonds) {
      const z = (P[i][2] + P[j][2]) / 2;
      const b = Math.min(3, Math.max(0, Math.floor((z / n + 0.7) * 2.8)));
      if (b !== bucket) continue;
      ctx.moveTo(P[i][0], P[i][1]); ctx.lineTo(P[j][0], P[j][1]);
    }
    ctx.strokeStyle = rgba(WHITE, [0.42, 0.28, 0.16, 0.08][bucket]);
    ctx.lineWidth = 0.7;
    ctx.stroke();
  }

  // the lit cells — running sandboxes, one accent
  const lit: V3[] = [];
  for (let i = 0; i < 3; i++) lit.push([(r() * n) | 0, (r() * n) | 0, (r() * n) | 0]);
  lit.forEach((c, li) => {
    const pulse = 0.55 + 0.45 * Math.sin(t * 1.6 + li * 2.1);
    const corners: V3[] = [];
    for (let m = 0; m < 8; m++) corners.push(proj([c[0] + (m & 1), c[1] + ((m >> 1) & 1), c[2] + ((m >> 2) & 1)]));
    // the cell's own bonds, glowing
    ctx.save();
    ctx.shadowColor = accent;
    ctx.shadowBlur = 14 * pulse;
    ctx.strokeStyle = rgba(accent, 0.55 + 0.45 * pulse);
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    for (let m = 0; m < 8; m++) for (const bit of [1, 2, 4]) if (!(m & bit)) {
      ctx.moveTo(corners[m][0], corners[m][1]); ctx.lineTo(corners[m | bit][0], corners[m | bit][1]);
    }
    ctx.stroke();
    ctx.lineWidth = 0.8;
    ctx.strokeStyle = rgba(accent, 0.45 * pulse);
    ctx.beginPath();
    for (const [i, j] of bonds) {
      const inside = (p: V3) => p.every((v, k) => v >= c[k] && v <= c[k] + 1);
      if (inside(atoms[i]) && inside(atoms[j])) { ctx.moveTo(P[i][0], P[i][1]); ctx.lineTo(P[j][0], P[j][1]); }
    }
    ctx.stroke();
    ctx.restore();
  });

  P.map((p, i) => [p, i] as const).sort((x, y) => y[0][2] - x[0][2]).forEach(([p, i]) => {
    const d = depth(p[2]);
    const s = (face[i] ? 3.2 : 2.2) * (0.6 + d);
    const inLit = lit.some((c) => atoms[i].every((v, k) => v >= c[k] && v <= c[k] + 1));
    ctx.fillStyle = inLit ? rgba(accent, 0.95) : rgba(WHITE, 0.25 + d * 0.75);
    ctx.fillRect(p[0] - s / 2, p[1] - s / 2, s, s);
  });
}

// ── 02 CONTOUR — topographic survey of a noise field ───────────────────────

function contour(a: DrawArgs) {
  const { ctx, w, h, seed, t, accent } = a;
  clear(a);
  const cell = Math.max(3, Math.round(Math.min(w, h) / 160));
  const cols = Math.ceil(w / cell) + 1, rows = Math.ceil(h / cell) + 1;
  const F = new Float32Array(cols * rows);
  const sc = 2.6 / Math.max(w, h);
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    const x = i * cell * sc, y = j * cell * sc;
    const wx = fbm(x, y, 3.1, seed + 3, 3) * 1.4;
    F[j * cols + i] = fbm(x * 1.6 + wx, y * 1.6 - wx, t * 0.03, seed, 5);
  }
  const levels = 34;
  for (let L = 0; L < levels; L++) {
    const iso = 0.22 + (L / levels) * 0.56;
    const low = L < 7;
    ctx.beginPath();
    for (let j = 0; j < rows - 1; j++) for (let i = 0; i < cols - 1; i++) {
      const a0 = F[j * cols + i], b0 = F[j * cols + i + 1], c0 = F[(j + 1) * cols + i + 1], d0 = F[(j + 1) * cols + i];
      const idx = (a0 > iso ? 8 : 0) | (b0 > iso ? 4 : 0) | (c0 > iso ? 2 : 0) | (d0 > iso ? 1 : 0);
      if (idx === 0 || idx === 15) continue;
      const x = i * cell, y = j * cell;
      const top: [number, number] = [x + cell * (iso - a0) / (b0 - a0), y];
      const right: [number, number] = [x + cell, y + cell * (iso - b0) / (c0 - b0)];
      const bot: [number, number] = [x + cell * (iso - d0) / (c0 - d0), y + cell];
      const left: [number, number] = [x, y + cell * (iso - a0) / (d0 - a0)];
      const seg = (p: [number, number], q: [number, number]) => { ctx.moveTo(p[0], p[1]); ctx.lineTo(q[0], q[1]); };
      switch (idx) {
        case 1: case 14: seg(left, bot); break;
        case 2: case 13: seg(bot, right); break;
        case 3: case 12: seg(left, right); break;
        case 4: case 11: seg(top, right); break;
        case 5: seg(left, top); seg(bot, right); break;
        case 6: case 9: seg(top, bot); break;
        case 7: case 8: seg(left, top); break;
        case 10: seg(left, bot); seg(top, right); break;
      }
    }
    ctx.strokeStyle = low ? rgba(accent, 0.5 + (7 - L) * 0.06) : rgba(WHITE, L % 5 === 0 ? 0.6 : 0.26);
    ctx.lineWidth = L % 5 === 0 ? 1 : 0.6;
    ctx.stroke();
  }
  surveyGrid(ctx, w, h, Math.max(80, w / 6), 0.14);
}

// ── 03 DITHER — ordered-dither light field ─────────────────────────────────

const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16);
const ditherCanvas = typeof document !== 'undefined' ? document.createElement('canvas') : null;

function dither(a: DrawArgs) {
  const { ctx, w, h, seed, t, accent } = a;
  if (!ditherCanvas) return;
  const px = Math.max(3, Math.round(Math.min(w, h) / 180));
  const cw = Math.ceil(w / px), ch = Math.ceil(h / px);
  ditherCanvas.width = cw; ditherCanvas.height = ch;
  const dctx = ditherCanvas.getContext('2d')!;
  const img = dctx.createImageData(cw, ch);
  const [ar, ag, ab] = hexRgb(accent);
  const sc = 3.2 / Math.max(cw, ch);
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    const u = x * sc, v = y * sc;
    const warp = fbm(u, v, t * 0.05, seed + 5, 3);
    let val = fbm(u * 1.3 + warp * 1.8, v * 1.3 - warp, t * 0.04, seed, 4);
    val = Math.pow(Math.max(0, (val - 0.36) / 0.4), 1.6);
    const th = BAYER[(y & 3) * 4 + (x & 3)];
    const o = (y * cw + x) * 4;
    if (val > th) {
      const hot = val > 0.85;
      img.data[o] = hot ? ar : 232; img.data[o + 1] = hot ? ag : 232; img.data[o + 2] = hot ? ab : 236; img.data[o + 3] = 255;
    } else { img.data[o] = 11; img.data[o + 1] = 11; img.data[o + 2] = 13; img.data[o + 3] = 255; }
  }
  dctx.putImageData(img, 0, 0);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(ditherCanvas, 0, 0, cw * px, ch * px);
  ctx.imageSmoothingEnabled = true;
}

// ── 04 STREAKS — data columns receding to a vanishing point ────────────────

function streaks(a: DrawArgs) {
  const { ctx, w, h, seed, t, accent } = a;
  clear(a);
  const r = rng(seed);
  const N = 64;
  for (let i = 0; i < N; i++) {
    const k = i / (N - 1);
    const x = w * (0.04 + 0.94 * Math.pow(k, 1.7));
    const colH = h * (0.12 + 0.85 * Math.pow(k, 1.25));
    const colW = Math.max(1, 1 + k * k * 14);
    const y0 = h / 2 - colH / 2;
    const hot = r() < 0.12;
    const step = Math.max(2, Math.round(colW / 3));
    for (let y = 0; y < colH; y += step) {
      const v = noise3(i * 0.7, (y + t * 60 * (0.5 + k)) * 0.05, t * 0.2, seed);
      if (v < 0.38) continue;
      const al = (v - 0.38) * 1.5 * (0.35 + k * 0.65);
      ctx.fillStyle = hot && v > 0.62 ? rgba(accent, Math.min(1, al * 1.4)) : rgba(WHITE, al);
      ctx.fillRect(x, y0 + y, colW, step - (step > 2 ? 1 : 0));
    }
  }
  // the horizon hairline
  ctx.strokeStyle = rgba(WHITE, 0.1);
  ctx.beginPath(); ctx.moveTo(0, h / 2 + 0.5); ctx.lineTo(w, h / 2 + 0.5); ctx.stroke();
}

// ── 05 CIRCUIT — routed swarm of sandboxes, packets in flight ──────────────

const circuitCache = new Map<string, { nodes: [number, number, number][]; edges: [number, number, number, number][] }>();

function circuit(a: DrawArgs) {
  const { ctx, w, h, seed, t, accent } = a;
  clear(a);
  const key = `${w}x${h}:${seed}`;
  let net = circuitCache.get(key);
  if (!net) {
    const r = rng(seed);
    const g = Math.max(14, Math.min(w, h) / 22);
    const nodes: [number, number, number][] = [];
    const count = Math.round((w * h) / (g * g * 5));
    for (let i = 0; i < count; i++) {
      // clustered: a few hubs pull nodes toward them
      const hx = (0.2 + 0.6 * ((i * 0.618 + r()) % 1)) * w, hy = (0.2 + 0.6 * r()) * h;
      const x = Math.round((r() < 0.5 ? hx + (r() - 0.5) * w * 0.4 : r() * w) / g) * g;
      const y = Math.round((r() < 0.5 ? hy + (r() - 0.5) * h * 0.4 : r() * h) / g) * g;
      nodes.push([x, y, r() < 0.14 ? 1 : 0]);
    }
    const edges: [number, number, number, number][] = [];
    nodes.forEach((p, i) => {
      const near = nodes.map((q, j) => [j, Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1])] as const)
        .filter(([j, d]) => j !== i && d > 0).sort((x, y) => x[1] - y[1]).slice(0, 2);
      near.forEach(([j]) => { if (j > i || r() < 0.3) edges.push([i, j, r() < 0.5 ? 0 : 1, r()]); });
    });
    net = { nodes, edges };
    if (circuitCache.size > 24) circuitCache.clear();
    circuitCache.set(key, net);
  }
  const { nodes, edges } = net;
  const path = (e: [number, number, number, number]) => {
    const p = nodes[e[0]], q = nodes[e[1]];
    return e[2] ? [p, [q[0], p[1]], q] : [p, [p[0], q[1]], q];
  };
  ctx.lineWidth = 0.8;
  ctx.strokeStyle = rgba(WHITE, 0.22);
  ctx.beginPath();
  edges.forEach((e) => { const [p, m, q] = path(e); ctx.moveTo(p[0], p[1]); ctx.lineTo(m[0], m[1]); ctx.lineTo(q[0], q[1]); });
  ctx.stroke();
  nodes.forEach(([x, y, hot]) => {
    const s = hot ? 9 : 4;
    ctx.fillStyle = hot ? rgba(accent, 0.9) : rgba(WHITE, 0.7);
    ctx.fillRect(x - s / 2, y - s / 2, s, s);
    if (hot) { ctx.strokeStyle = rgba(accent, 0.4); ctx.strokeRect(x - 9.5, y - 9.5, 19, 19); }
  });
  // packets
  edges.forEach((e, k) => {
    if (e[3] > 0.45) return;
    const [p, m, q] = path(e);
    const l1 = Math.abs(m[0] - p[0]) + Math.abs(m[1] - p[1]), l2 = Math.abs(q[0] - m[0]) + Math.abs(q[1] - m[1]);
    const L = l1 + l2 || 1;
    const u = ((t * 0.35 + e[3] * 7 + k * 0.13) % 1) * L;
    const pt = u < l1 ? [p[0] + (m[0] - p[0]) * (u / (l1 || 1)), p[1] + (m[1] - p[1]) * (u / (l1 || 1))]
      : [m[0] + (q[0] - m[0]) * ((u - l1) / (l2 || 1)), m[1] + (q[1] - m[1]) * ((u - l1) / (l2 || 1))];
    ctx.fillStyle = rgba(accent, 1);
    ctx.fillRect(pt[0] - 1.5, pt[1] - 1.5, 3, 3);
  });
}

// ── 06 RIDGES — telemetry ridgelines (one line per host) ───────────────────

function ridges(a: DrawArgs) {
  const { ctx, w, h, seed, t, accent } = a;
  clear(a);
  const lines = Math.max(28, Math.round(h / 11));
  const top = h * 0.14, gap = (h * 0.8) / lines, mx = w * 0.16;
  const r = rng(seed);
  const hotLine = (r() * lines) | 0;
  for (let l = 0; l < lines; l++) {
    const y0 = top + l * gap;
    ctx.beginPath();
    ctx.moveTo(mx, y0);
    const pts: [number, number][] = [];
    for (let x = mx; x <= w - mx; x += 2) {
      const u = (x - mx) / (w - 2 * mx);
      const env = Math.exp(-Math.pow((u - 0.5) * 3.2, 2));
      const n = fbm(u * 9, l * 0.37, t * 0.25, seed, 3);
      const spike = Math.pow(noise3(u * 30, l * 1.3, t * 0.4, seed + 1), 6) * 2.5;
      pts.push([x, y0 - (n * 0.8 + spike) * env * gap * 7]);
    }
    pts.forEach(([x, y]) => ctx.lineTo(x, y));
    ctx.lineTo(w - mx, y0);
    ctx.fillStyle = INK;
    ctx.fill();
    ctx.strokeStyle = l === hotLine ? rgba(accent, 1) : rgba(WHITE, 0.82);
    ctx.lineWidth = l === hotLine ? 1.4 : 1;
    ctx.stroke();
  }
}

// ── 07 GLOBE — point-cloud planet with an orbiting shell of sandboxes ──────

const sphereCache: V3[] = [];
function fibSphere(n: number) {
  if (sphereCache.length === n) return sphereCache;
  sphereCache.length = 0;
  const g = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const y = 1 - (i / (n - 1)) * 2, rad = Math.sqrt(1 - y * y), th = g * i;
    sphereCache.push([Math.cos(th) * rad, y, Math.sin(th) * rad]);
  }
  return sphereCache;
}

function globe(a: DrawArgs) {
  const { ctx, w, h, seed, t, accent } = a;
  clear(a);
  const R = Math.min(w, h) * 0.34, cx = w / 2, cy = h / 2;
  const yaw = t * 0.08 + seed * 0.37, tilt = 0.38;
  const ct = Math.cos(tilt), st = Math.sin(tilt);
  const pts = fibSphere(7000);
  for (const [x, y, z] of pts) {
    const land = fbm(x * 1.7 + 4, y * 1.7, z * 1.7, seed, 4) > 0.52;
    const c = Math.cos(yaw), s = Math.sin(yaw);
    const x1 = x * c - z * s, z1 = x * s + z * c;
    const y1 = y * ct - z1 * st, z2 = y * st + z1 * ct;
    const front = z2 < 0;
    const al = land ? (front ? 0.85 : 0.12) : front ? 0.16 : 0.04;
    ctx.fillStyle = rgba(WHITE, al);
    const sz = land && front ? 1.6 : 1;
    ctx.fillRect(cx + x1 * R, cy + y1 * R, sz, sz);
  }
  // orbital shell: sandboxes in flight
  const r = rng(seed + 2);
  for (let i = 0; i < 900; i++) {
    const th = r() * 6.283 + t * (0.05 + r() * 0.05), ph = (r() - 0.5) * 0.9 + Math.sin(th * 3) * 0.08;
    const rr = R * (1.12 + r() * 0.1);
    const x = Math.cos(th) * Math.cos(ph), y = Math.sin(ph), z = Math.sin(th) * Math.cos(ph);
    const y1 = y * ct - z * st, z2 = y * st + z * ct;
    ctx.fillStyle = rgba(accent, z2 < 0 ? 0.9 : 0.3);
    ctx.fillRect(cx + x * rr, cy + y1 * rr, 2, 2);
  }
  ctx.strokeStyle = rgba(WHITE, 0.5);
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (const [dx, dy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
    ctx.moveTo(cx + dx * R * 0.36, cy + dy * R * 0.36);
    ctx.lineTo(cx + dx * R * 1.05, cy + dy * R * 1.05);
  }
  ctx.stroke();
}

// ── 08 BOOT — a field of cells cold-starting in 400 ms waves ───────────────

function boot(a: DrawArgs) {
  const { ctx, w, h, seed, t, accent } = a;
  clear(a);
  const s = Math.max(9, Math.round(Math.min(w, h) / 34)), gap = Math.max(3, Math.round(s / 3)), p = s + gap;
  const cols = Math.floor(w / p), rows = Math.floor(h / p);
  const offX = (w - cols * p + gap) / 2, offY = (h - rows * p + gap) / 2;
  const r = rng(seed);
  const origins = [0, 1, 2].map(() => [r() * cols, r() * rows, r() * 3] as const);
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    const x = offX + i * p, y = offY + j * p;
    let e = 0;
    for (const [ox, oy, ph] of origins) {
      const d = Math.hypot(i - ox, j - oy);
      const wave = ((t * 0.9 + ph) * 10 - d) % 30;
      if (wave > 0 && wave < 4) e = Math.max(e, 1 - wave / 4);
    }
    const n = noise3(i * 0.21, j * 0.21, 0, seed);
    const running = n > 0.68;
    if (running) {
      ctx.fillStyle = rgba(accent, 0.55 + e * 0.45);
      ctx.fillRect(x, y, s, s);
    } else if (e > 0.02) {
      ctx.fillStyle = rgba(WHITE, 0.1 + e * 0.85);
      ctx.fillRect(x, y, s, s);
    } else {
      ctx.strokeStyle = rgba(WHITE, 0.14);
      ctx.strokeRect(x + 0.5, y + 0.5, s - 1, s - 1);
    }
    if (n > 0.8) { ctx.fillStyle = INK; ctx.fillRect(x + s / 2 - 1, y + s / 2 - 1, 2, 2); }
  }
}

export const GENERATORS: Record<GenId, Generator> = {
  satellite: { id: 'satellite', name: 'Compute unit', fig: 'OBJ. 01', scale: '1.0 m', caption: 'The Platinum compute unit over the grain field.', animated: true, draw: satellite },
  rocket: { id: 'rocket', name: 'Launch', fig: 'OBJ. 02', scale: '42 m', caption: 'The stack on its tower, rolling exhaust.', animated: true, draw: rocket },
  swarm: { id: 'swarm', name: 'Swarm', fig: 'OBJ. 03', scale: '10⁴ boxes', caption: 'A fleet of agents, one sandbox each, in orbit.', animated: true, draw: swarm },
  grain: { id: 'grain', name: 'Grain field', fig: 'OBJ. 04', scale: '∞', caption: 'The violet field everything floats on.', animated: false, draw: grain },
  lattice: { id: 'lattice', name: 'Lattice', fig: 'OBJ. 05', scale: '3.92 Å', caption: 'Face-centred cubic platinum. Lit cells are running sandboxes.', animated: true, draw: lattice },
  boot: { id: 'boot', name: 'Boot', fig: 'OBJ. 06', scale: '400 ms', caption: 'Cold starts propagating in 400 ms waves.', animated: true, draw: boot },
  globe: { id: 'globe', name: 'Globe', fig: 'OBJ. 07', scale: '12,742 km', caption: 'Point-cloud planet and its orbital shell.', animated: true, draw: globe },
  circuit: { id: 'circuit', name: 'Circuit', fig: 'OBJ. 08', scale: '1.0 cm', caption: 'Routed network. Packets in flight between cells.', animated: true, draw: circuit },
  contour: { id: 'contour', name: 'Contour', fig: 'OBJ. 09', scale: '10 km', caption: 'Survey of a load field.', animated: false, draw: contour },
  dither: { id: 'dither', name: 'Dither', fig: 'OBJ. 10', scale: '1.0 mm', caption: 'Ordered-dither light field.', animated: true, draw: dither },
  streaks: { id: 'streaks', name: 'Streaks', fig: 'OBJ. 11', scale: '1 host', caption: 'Data columns receding, one per host.', animated: true, draw: streaks },
  ridges: { id: 'ridges', name: 'Ridges', fig: 'OBJ. 12', scale: '24 h', caption: 'Telemetry ridgelines, one line per node.', animated: true, draw: ridges },
};

export const GEN_IDS = Object.keys(GENERATORS) as GenId[];

// ── covers: a viewfinder over a plate ──────────────────────────────────────
// Not a poster title: a camera frame. Corner brackets, the wordmark top-left,
// the plate's SCALE readout top-right (as on the landing HUD), a crosshair,
// and the title set small and left on the bottom baseline.

export type CoverSpec = {
  gen: GenId;
  seed: number;
  accent: string;
  title: string;
  sub?: string;
  kicker?: string;
  t?: number;
  boxed?: boolean;
};

/** The family next/font registered under `varName` (vars live on the brand layout). */
export function cssFamily(varName: string, fallback: string) {
  if (typeof document === 'undefined') return fallback;
  const el = document.querySelector('.bb') ?? document.body;
  const v = getComputedStyle(el).getPropertyValue(varName).trim();
  return v ? `${v}, ${fallback}` : fallback;
}

type LS = CanvasRenderingContext2D & { letterSpacing: string };

/** The drawn PLATINUM lockup into a canvas, cap height `cap`, top-left at (x, y). */
export function drawWordmark(ctx: CanvasRenderingContext2D, x: number, y: number, cap: number, color: string, mark = true) {
  const k = cap / CAP;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(k, k);
  ctx.fillStyle = color;
  if (mark) ctx.fill(new Path2D(markPathAt(0, 0, CAP)), 'evenodd');
  const { strokes, rects } = layoutWord('PLATINUM', mark ? CAP + MARK_GAP : 0);
  ctx.beginPath(); ctx.rect(0, 0, 1e5, CAP); ctx.clip();
  ctx.strokeStyle = color; ctx.lineWidth = STROKE; ctx.lineCap = 'butt'; ctx.lineJoin = 'miter'; ctx.miterLimit = 10;
  for (const s of strokes) { ctx.save(); ctx.translate(s.x, 0); ctx.stroke(new Path2D(s.d)); ctx.restore(); }
  for (const [rx, ry, rw, rh] of rects) ctx.fillRect(rx, ry, rw, rh);
  ctx.restore();
}

export function drawCover(ctx: CanvasRenderingContext2D, w: number, h: number, c: CoverSpec) {
  const g = GENERATORS[c.gen];
  g.draw({ ctx, w, h, seed: c.seed, t: c.t ?? 4, accent: c.accent });
  const shade = ctx.createLinearGradient(0, h * 0.45, 0, h);
  shade.addColorStop(0, 'rgba(11,11,13,0)');
  shade.addColorStop(1, 'rgba(11,11,13,0.82)');
  ctx.fillStyle = shade;
  ctx.fillRect(0, 0, w, h);

  const mono = cssFamily('--font-jetbrains', "'JetBrains Mono', ui-monospace, monospace");
  const doto = cssFamily('--font-unbounded', 'sans-serif');
  const u = Math.min(w, h) / 100, m = 6 * u, L = 4.5 * u;
  const ls = (v: number) => { (ctx as LS).letterSpacing = `${v}px`; };

  // viewfinder brackets + crosshair
  ctx.strokeStyle = rgba(WHITE, 0.85);
  ctx.lineWidth = Math.max(1, u * 0.22);
  ctx.beginPath();
  for (const [x, y, dx, dy] of [[m, m, 1, 1], [w - m, m, -1, 1], [m, h - m, 1, -1], [w - m, h - m, -1, -1]]) {
    ctx.moveTo(x, y + dy * L); ctx.lineTo(x, y); ctx.lineTo(x + dx * L, y);
  }
  const cx = w / 2, cy = h / 2, ch = 1.6 * u;
  ctx.moveTo(cx - ch, cy); ctx.lineTo(cx - ch * 0.35, cy); ctx.moveTo(cx + ch * 0.35, cy); ctx.lineTo(cx + ch, cy);
  ctx.moveTo(cx, cy - ch); ctx.lineTo(cx, cy - ch * 0.35); ctx.moveTo(cx, cy + ch * 0.35); ctx.lineTo(cx, cy + ch);
  ctx.stroke();

  const pad = m + 3 * u;
  drawWordmark(ctx, pad, pad, 2.1 * u, PAPER);

  // SCALE readout, top right
  ctx.textAlign = 'right'; ctx.textBaseline = 'top';
  ctx.font = `500 ${1.7 * u}px ${mono}`; ls(0.3 * u);
  ctx.fillStyle = rgba(WHITE, 0.7);
  ctx.fillText('SCALE', w - pad, pad - 0.2 * u);
  ctx.font = `300 ${4.4 * u}px ${doto}`; ls(0.1 * u);
  ctx.fillStyle = PAPER;
  ctx.fillText(g.scale, w - pad, pad + 2.4 * u);

  // title on the bottom baseline, left
  const lines = c.title.split('\n');
  const size = 4.6 * u;
  ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
  let y = h - pad;
  if (c.kicker) {
    ctx.font = `500 ${1.7 * u}px ${mono}`; ls(0.3 * u);
    ctx.fillStyle = rgba(WHITE, 0.72);
    ctx.fillText(c.kicker.toUpperCase(), pad, y - lines.length * size * 1.18 - 1.6 * u);
  }
  ctx.font = `500 ${size}px ${mono}`; ls(-0.02 * size);
  ctx.fillStyle = PAPER;
  for (let i = lines.length - 1; i >= 0; i--) { ctx.fillText(lines[i], pad, y); y -= size * 1.18; }

  // sub as a Doto readout in the accent, bottom right
  if (c.sub) {
    ctx.textAlign = 'right';
    ctx.font = `300 ${3.4 * u}px ${doto}`; ls(0.1 * u);
    ctx.fillStyle = c.accent;
    ctx.fillText(c.sub, w - pad, h - pad);
  }
  if (c.boxed) {
    ctx.strokeStyle = rgba(c.accent, 0.9); ctx.lineWidth = Math.max(1, u * 0.25);
    ctx.strokeRect(cx - 9 * u, cy - 9 * u, 18 * u, 18 * u);
  }
  ls(0);
}
