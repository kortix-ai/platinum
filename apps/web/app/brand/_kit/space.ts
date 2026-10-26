// The space plates — Platinum's own subject matter, from the live site: the
// compute-unit satellite over the violet grain field (landing), the rocket on
// its launch tower in exhaust (sign-in), and the swarm: a fleet of sandboxes
// in orbit. CAD-wireframe style: dark fills, platinum edges, orthographic.

import { INK, noise3, rgba, rng, type DrawArgs } from './gen';

type V3 = [number, number, number];
type Quad = { p: V3[]; grid?: [number, number]; label?: [string, string]; accent?: boolean };
const LINE = '#dcdce2';

// ── the violet grain field ──────────────────────────────────────────────────

const grainCache = new Map<string, HTMLCanvasElement>();

/** A diagonal band of film grain in the accent: the landing's left pane. */
export function grainField(w: number, h: number, seed: number, accent: string) {
  const key = `${w}x${h}:${seed}:${accent}`;
  const hit = grainCache.get(key);
  if (hit) return hit;
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h));
  const k = c.getContext('2d')!;
  const img = k.createImageData(c.width, c.height);
  const n = parseInt(accent.slice(1), 16);
  const ar = (n >> 16) & 255, ag = (n >> 8) & 255, ab = n & 255;
  const r = rng(seed);
  const ang = -1.05 + (r() - 0.5) * 0.4, ca = Math.cos(ang), sa = Math.sin(ang);
  const s = Math.max(c.width, c.height);
  for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) {
    const u = (x - c.width / 2) / s, v = (y - c.height / 2) / s;
    const d = u * ca + v * sa;
    const warp = noise3(u * 3, v * 3, seed, 7) - 0.5;
    const dens = 0.62 * Math.exp(-Math.pow((d + warp * 0.2) / 0.2, 2)) + 0.05 * noise3(u * 9, v * 9, 1, seed);
    const o = (y * c.width + x) * 4;
    if (r() < dens) {
      const m = 0.35 + r() * 0.65;
      img.data[o] = 11 + (ar - 11) * m; img.data[o + 1] = 11 + (ag - 11) * m; img.data[o + 2] = 13 + (ab - 13) * m;
    } else { img.data[o] = 11; img.data[o + 1] = 11; img.data[o + 2] = 13; }
    img.data[o + 3] = 255;
  }
  k.putImageData(img, 0, 0);
  if (grainCache.size > 16) grainCache.clear();
  grainCache.set(key, c);
  return c;
}

export function grain({ ctx, w, h, seed, accent }: DrawArgs) {
  ctx.drawImage(grainField(w, h, seed, accent), 0, 0, w, h);
}

// ── orthographic CAD renderer ───────────────────────────────────────────────

function camera(yaw: number, pitch: number, s: number, cx: number, cy: number) {
  const cyw = Math.cos(yaw), syw = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
  return (p: V3): V3 => {
    const x1 = p[0] * cyw - p[2] * syw, z1 = p[0] * syw + p[2] * cyw;
    const y1 = p[1] * cp - z1 * sp, z2 = p[1] * sp + z1 * cp;
    return [cx + x1 * s, cy - y1 * s, z2];
  };
}

function box(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, front?: Quad['label']): Quad[] {
  return [
    { p: [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]], label: front },
    { p: [[x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0]] },
    { p: [[x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0]] },
    { p: [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]] },
    { p: [[x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1]] },
    { p: [[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]] },
  ];
}

function drawQuads(ctx: CanvasRenderingContext2D, quads: Quad[], proj: (p: V3) => V3, accent: string, lw: number) {
  const P = quads.map((q) => ({ q, s: q.p.map(proj) }));
  P.sort((a, b) => b.s.reduce((m, p) => m + p[2], 0) - a.s.reduce((m, p) => m + p[2], 0));
  for (const { q, s } of P) {
    ctx.beginPath();
    s.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
    ctx.closePath();
    ctx.fillStyle = q.accent ? rgba(accent, 0.18) : INK;
    ctx.fill();
    ctx.strokeStyle = q.accent ? accent : LINE;
    ctx.lineWidth = lw;
    ctx.stroke();
    if (q.grid) {
      const [gu, gv] = q.grid;
      ctx.beginPath();
      for (let i = 1; i < gu; i++) {
        const f = i / gu;
        const a = lerp2(s[0], s[1], f), b = lerp2(s[3], s[2], f);
        ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]);
      }
      for (let j = 1; j < gv; j++) {
        const f = j / gv;
        const a = lerp2(s[0], s[3], f), b = lerp2(s[1], s[2], f);
        ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]);
      }
      ctx.strokeStyle = rgba(LINE, 0.55);
      ctx.lineWidth = lw * 0.6;
      ctx.stroke();
    }
    if (q.label) faceText(ctx, s, q.label, lw);
  }
}

const lerp2 = (a: V3, b: V3, f: number): [number, number] => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];

/** Text laid onto a projected face: the stencil on the compute unit's bus. */
function faceText(ctx: CanvasRenderingContext2D, s: V3[], [l1, l2]: [string, string], lw: number) {
  const ux = s[1][0] - s[0][0], uy = s[1][1] - s[0][1], vx = s[3][0] - s[0][0], vy = s[3][1] - s[0][1];
  if (ux * vy - uy * vx > 0) return; // back-facing
  ctx.save();
  ctx.setTransform(ctx.getTransform().multiply(new DOMMatrix([ux / 100, uy / 100, vx / 100, vy / 100, s[0][0], s[0][1]])));
  ctx.fillStyle = LINE;
  ctx.textAlign = 'center';
  ctx.font = `500 9px ${MONO()}`;
  ctx.fillText(l1, 50, 58);
  ctx.font = `500 6.5px ${MONO()}`;
  ctx.fillText(l2, 50, 72);
  ctx.strokeStyle = LINE; ctx.lineWidth = lw * 0.8;
  for (const [x, y] of [[8, 8], [84, 8], [8, 84], [84, 84]]) ctx.strokeRect(x, y, 8, 8);
  ctx.restore();
}

let monoCache = '';
function MONO() {
  if (monoCache) return monoCache;
  const el = document.querySelector('.bb') ?? document.body;
  const v = getComputedStyle(el).getPropertyValue('--font-jetbrains').trim();
  monoCache = `${v ? v + ', ' : ''}ui-monospace, monospace`;
  return monoCache;
}

// ── 09 SATELLITE — the Platinum compute unit ────────────────────────────────

function satelliteQuads(): Quad[] {
  const q: Quad[] = [...box(-0.7, -0.7, -0.7, 0.7, 0.7, 0.7, ['PLATINUM', 'COMPUTE UNIT']), ...box(-0.45, 0.7, -0.45, 0.45, 1.05, 0.45)];
  for (const side of [-1, 1]) {
    // truss stub, then six panels per wing with small gaps
    q.push(...box(side > 0 ? 0.7 : -1.05, -0.06, -0.06, side > 0 ? 1.05 : -0.7, 0.06, 0.06));
    for (let i = 0; i < 6; i++) {
      const a = 1.1 + i * 0.62, b = a + 0.56;
      const [x0, x1] = side > 0 ? [a, b] : [-b, -a];
      q.push({ p: [[x0, 0, -0.62], [x1, 0, -0.62], [x1, 0, 0.62], [x0, 0, 0.62]], grid: [2, 4] });
    }
  }
  return q;
}
const SAT = typeof document !== 'undefined' ? satelliteQuads() : [];

export function satellite(a: DrawArgs) {
  const { ctx, w, h, seed, t, accent } = a;
  grain(a);
  const s = Math.min(w / 8.6, h / 3.6);
  const proj = camera(0.55 + Math.sin(t * 0.12) * 0.35 + seed * 0.01, 0.42, s, w / 2, h / 2 + s * 0.2);
  drawQuads(ctx, SAT, proj, accent, Math.max(0.8, s / 90));
  // high-gain dish on the top module: rim ring, ribs, feed
  const rim: V3[] = [], c: V3 = [0, 1.55, 0.15];
  for (let i = 0; i <= 28; i++) {
    const th = (i / 28) * Math.PI * 2;
    rim.push(proj([c[0] + Math.cos(th) * 0.62, c[1] + Math.sin(th) * 0.62 * 0.92, c[2] + Math.sin(th) * 0.2]));
  }
  const feed = proj([0, 1.55, 0.75]), base = proj([0, 1.05, 0]);
  ctx.beginPath(); rim.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]))); ctx.closePath();
  ctx.fillStyle = INK; ctx.fill(); ctx.strokeStyle = LINE; ctx.lineWidth = Math.max(0.8, s / 90); ctx.stroke();
  ctx.beginPath();
  for (let i = 0; i < 28; i += 4) { ctx.moveTo(rim[i][0], rim[i][1]); ctx.lineTo(feed[0], feed[1]); }
  for (const r of [0.33, 0.66]) {
    for (let i = 0; i <= 28; i++) {
      const p = [feed[0] + (rim[i][0] - feed[0]) * r, feed[1] + (rim[i][1] - feed[1]) * r];
      if (i) ctx.lineTo(p[0], p[1]); else ctx.moveTo(p[0], p[1]);
    }
  }
  ctx.moveTo(base[0], base[1]); ctx.lineTo(proj(c)[0], proj(c)[1]);
  ctx.strokeStyle = rgba(LINE, 0.7); ctx.stroke();
  // two whip antennae
  ctx.beginPath();
  for (const [p, q] of [[[0.5, -0.7, 0.5], [1.4, -1.6, 0.9]], [[-0.5, -0.7, -0.5], [-1.1, -1.9, -0.8]]] as [V3, V3][]) {
    const A = proj(p), B = proj(q); ctx.moveTo(A[0], A[1]); ctx.lineTo(B[0], B[1]);
  }
  ctx.strokeStyle = LINE; ctx.stroke();
  // status lamp: the one accent
  const lamp = proj([0.7, 0.45, 0.45]);
  ctx.fillStyle = accent;
  ctx.fillRect(lamp[0] - 2.5, lamp[1] - 2.5, 5, 5);
}

// ── 10 ROCKET — the stack on its launch tower, in exhaust ───────────────────

function rocketQuads(): Quad[] {
  const q: Quad[] = [];
  // tower: a square truss, 0.9 wide, 10 tall, cross-braced
  for (let y = 0; y < 10; y += 1) q.push(...box(-2.4, y, -0.45, -1.5, y + 0.06, 0.45));
  for (const [x, z] of [[-2.4, -0.45], [-1.5, -0.45], [-2.4, 0.45], [-1.5, 0.45]]) q.push(...box(x - 0.04, 0, z - 0.04, x + 0.04, 10, z + 0.04));
  // service arms
  for (const y of [6.6, 8.4]) q.push(...box(-1.5, y, -0.12, -0.55, y + 0.14, 0.12));
  // pad
  q.push(...box(-3, -0.35, -1.4, 1.6, 0, 1.4));
  return q;
}
const ROCKET = typeof document !== 'undefined' ? rocketQuads() : [];

export function rocket(a: DrawArgs) {
  const { ctx, w, h, seed, t, accent } = a;
  grain({ ...a, seed: seed + 3 });
  const s = Math.min(h / 12.5, w / 7.5);
  const proj = camera(0.5, 0.18, s, w / 2 + s * 0.4, h * 0.86);
  const lw = Math.max(0.8, s / 70);
  drawQuads(ctx, ROCKET, proj, accent, lw);
  // the stack: cylinder 0.5 radius, x = 0, from 0.3 to 8.6, ogive to 10.4
  const R = 0.5, rings = [0.3, 1.2, 3.9, 4.2, 7.0, 8.6];
  const L = proj([-R, 0.3, 0]), Rr = proj([R, 0.3, 0]), Lt = proj([-R, 8.6, 0]), Rt = proj([R, 8.6, 0]), tip = proj([0, 10.4, 0]);
  ctx.beginPath();
  ctx.moveTo(L[0], L[1]); ctx.lineTo(Lt[0], Lt[1]);
  ctx.quadraticCurveTo(L[0], tip[1] + (Lt[1] - tip[1]) * 0.2, tip[0], tip[1]);
  ctx.quadraticCurveTo(Rr[0], tip[1] + (Rt[1] - tip[1]) * 0.2, Rt[0], Rt[1]);
  ctx.lineTo(Rr[0], Rr[1]); ctx.closePath();
  ctx.fillStyle = INK; ctx.fill(); ctx.strokeStyle = LINE; ctx.lineWidth = lw; ctx.stroke();
  ctx.beginPath();
  for (const y of rings) {
    for (let i = 0; i <= 16; i++) {
      const th = Math.PI + (i / 16) * Math.PI;
      const p = proj([Math.cos(th) * R, y, Math.sin(th) * R]);
      if (i) ctx.lineTo(p[0], p[1]); else ctx.moveTo(p[0], p[1]);
    }
  }
  ctx.strokeStyle = rgba(LINE, 0.75); ctx.stroke();
  // fins
  ctx.beginPath();
  for (const k of [-1, 1]) {
    const a0 = proj([k * R, 1.6, 0]), a1 = proj([k * (R + 0.6), 0.3, 0]), a2 = proj([k * R, 0.3, 0]);
    ctx.moveTo(a0[0], a0[1]); ctx.lineTo(a1[0], a1[1]); ctx.lineTo(a2[0], a2[1]);
  }
  ctx.fillStyle = INK; ctx.fill(); ctx.strokeStyle = LINE; ctx.stroke();
  // the stencil + accent band on the interstage
  const band = [proj([-R, 4.2, 0]), proj([R, 4.2, 0]), proj([R, 3.9, 0]), proj([-R, 3.9, 0])];
  ctx.beginPath(); band.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]))); ctx.closePath();
  ctx.fillStyle = accent; ctx.fill();
  // exhaust: billows of grain rolling out from the pad
  const r = rng(seed + 11);
  const pad = proj([0, 0, 0]);
  for (let i = 0; i < 26; i++) {
    const dir = r() < 0.5 ? -1 : 1, life = (t * 0.08 + r()) % 1;
    const bx = pad[0] + dir * (0.4 + life * 4.2) * s * (0.6 + r() * 0.6);
    const by = pad[1] - (0.2 + Math.sin(life * Math.PI) * 0.9 + r() * 0.6) * s;
    const br = (0.5 + life * 1.6) * s * (0.5 + r() * 0.5);
    const dots = Math.round(br * br * 0.16);
    for (let k = 0; k < dots; k++) {
      const an = r() * Math.PI * 2, rr = Math.sqrt(r()) * br;
      ctx.fillStyle = rgba(LINE, (1 - life * 0.7) * 0.8 * (1 - rr / br));
      ctx.fillRect(bx + Math.cos(an) * rr, by + Math.sin(an) * rr * 0.75, 1.2, 1.2);
    }
  }
}

// ── 11 SWARM — a fleet of sandboxes in orbital shells ───────────────────────

export function swarm(a: DrawArgs) {
  const { ctx, w, h, seed, t, accent } = a;
  grain({ ...a, seed: seed + 5 });
  const cx = w / 2, cy = h / 2, R = Math.min(w, h) * 0.17;
  const lw = Math.max(0.8, R / 120);
  // planet: wire globe
  ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.fillStyle = INK; ctx.fill(); ctx.strokeStyle = LINE; ctx.lineWidth = lw; ctx.stroke();
  ctx.beginPath();
  for (let i = -2; i <= 2; i++) { const y = (i / 3) * R; const rx = Math.sqrt(R * R - y * y); ctx.ellipse(cx, cy + y, rx, rx * 0.18, 0, 0, Math.PI * 2); }
  for (let i = 0; i < 4; i++) { const k = Math.cos((i / 4) * Math.PI + t * 0.1); ctx.moveTo(cx + R * k, cy); ctx.ellipse(cx, cy, Math.abs(R * k), R, 0, 0, Math.PI * 2); }
  ctx.strokeStyle = rgba(LINE, 0.35); ctx.lineWidth = lw * 0.7; ctx.stroke();
  // shells
  const r = rng(seed);
  const shells = [{ rx: 1.7, ry: 0.55, tilt: -0.3, n: 70 }, { rx: 2.3, ry: 0.8, tilt: 0.25, n: 110 }, { rx: 3.0, ry: 1.05, tilt: -0.12, n: 160 }];
  const pts: [number, number, boolean][] = [];
  for (const sh of shells) {
    ctx.save(); ctx.translate(cx, cy); ctx.rotate(sh.tilt);
    ctx.beginPath(); ctx.ellipse(0, 0, sh.rx * R, sh.ry * R, 0, 0, Math.PI * 2);
    ctx.strokeStyle = rgba(LINE, 0.22); ctx.lineWidth = lw * 0.7; ctx.stroke();
    ctx.restore();
    for (let i = 0; i < sh.n; i++) {
      const th = r() * Math.PI * 2 + t * (0.25 / sh.rx);
      const jit = 1 + (r() - 0.5) * 0.08;
      const x = Math.cos(th) * sh.rx * R * jit, y = Math.sin(th) * sh.ry * R * jit;
      const X = cx + x * Math.cos(sh.tilt) - y * Math.sin(sh.tilt), Y = cy + x * Math.sin(sh.tilt) + y * Math.cos(sh.tilt);
      const behind = Math.sin(th) < 0 && Math.hypot(X - cx, Y - cy) < R;
      if (!behind) pts.push([X, Y, r() < 0.06]);
    }
  }
  // agents talking: links between near neighbours that are both lit
  ctx.beginPath();
  const lit = pts.filter((p) => p[2]);
  for (let i = 0; i < lit.length; i++) for (let j = i + 1; j < lit.length; j++) {
    if (Math.hypot(lit[i][0] - lit[j][0], lit[i][1] - lit[j][1]) < R * 1.4) { ctx.moveTo(lit[i][0], lit[i][1]); ctx.lineTo(lit[j][0], lit[j][1]); }
  }
  ctx.strokeStyle = rgba(accent, 0.5); ctx.lineWidth = lw * 0.8; ctx.stroke();
  const sz = Math.max(2.5, R / 28);
  for (const [x, y, on] of pts) {
    if (on) { ctx.fillStyle = accent; ctx.fillRect(x - sz * 0.8, y - sz * 0.8, sz * 1.6, sz * 1.6); }
    else { ctx.fillStyle = INK; ctx.fillRect(x - sz / 2, y - sz / 2, sz, sz); ctx.strokeStyle = LINE; ctx.lineWidth = lw * 0.8; ctx.strokeRect(x - sz / 2, y - sz / 2, sz, sz); }
  }
}
