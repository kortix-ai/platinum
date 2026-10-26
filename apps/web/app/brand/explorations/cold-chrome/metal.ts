// Cold Chrome renderers: procedural metal, no textures. Brushed (linear and
// spin-polished) surfaces, liquid chrome from a metaball field reflected into
// a studio environment, chrome-rod lattices, a stamped ingot. Every renderer
// draws in CSS px into a ctx the caller already scaled for DPR, and caches
// its expensive pixel work by (kind, size, seed, accent).

import { fbm, noise3, rng } from '../../_kit/gen';
import { markPathAt } from '../../_kit/wordmark-geometry.mjs';

export const INK = '#0e0f11';
export const COBALT = '#2f5bff';
export const INFRARED = '#ff4a1c';
export const LUMEN = '#d7ff3a';

type RGB = [number, number, number];
const hex = (h: string): RGB => { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
const clamp = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v);
const cache = new Map<string, HTMLCanvasElement>();
function cached(key: string, w: number, h: number, paint: (img: ImageData, w: number, h: number) => void) {
  const hit = cache.get(key);
  if (hit) return hit;
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h));
  const k = c.getContext('2d')!;
  const img = k.createImageData(c.width, c.height);
  paint(img, c.width, c.height);
  k.putImageData(img, 0, 0);
  if (cache.size > 48) cache.clear();
  cache.set(key, c);
  return c;
}

// ── brushed metal (linear) ──────────────────────────────────────────────────
// Streaks run along x, so the field is computed at 1/4 horizontal resolution
// and stretched: brushed grain has almost no x frequency to lose.

export function brushed(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, o: { seed?: number; tone?: number; contrast?: number; light?: number; dark?: boolean } = {}) {
  const seed = o.seed ?? 1, tone = o.tone ?? (o.dark ? 0.2 : 0.8), con = o.contrast ?? 0.16, lx = o.light ?? 0.62;
  const cw = Math.max(8, Math.round(w / 4)), ch = Math.max(8, Math.round(Math.min(h, 1400)));
  const tex = cached(`br:${cw}x${ch}:${seed}:${tone}:${con}:${lx}`, cw, ch, (img, W, H) => {
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
      const u = i / W, v = j / H;
      const s = noise3(u * 3, j * 0.55, seed, seed) * 0.6 + noise3(u * 11, j * 1.7, seed + 1, seed) * 0.4;
      const band = Math.exp(-Math.pow((u - lx) / 0.18, 2)) * 0.55 + Math.exp(-Math.pow((u - lx + 0.42) / 0.3, 2)) * 0.18;
      const vgrad = 1 - Math.abs(v - 0.5) * 0.25;
      const L = (tone * (0.82 + band * 0.5) * vgrad + (s - 0.5) * con) * 255;
      const o4 = (j * W + i) * 4;
      // platinum is very slightly warm-cool split: highlights cool, shadows neutral
      img.data[o4] = clamp(L * 0.985); img.data[o4 + 1] = clamp(L * 0.995); img.data[o4 + 2] = clamp(L * 1.02 + 2); img.data[o4 + 3] = 255;
    }
  });
  ctx.drawImage(tex, x, y, w, h);
}

// ── spin-polished disc: concentric grain, bow-tie highlight ─────────────────

export function spinDisc(ctx: CanvasRenderingContext2D, w: number, h: number, seed: number, accent: string) {
  ctx.fillStyle = INK; ctx.fillRect(0, 0, w, h);
  const R = Math.min(w, h) * 0.42, size = Math.round(R * 2);
  const px = Math.min(size, 700);
  const tex = cached(`disc:${px}:${seed}`, px, px, (img, W) => {
    const c = W / 2;
    for (let j = 0; j < W; j++) for (let i = 0; i < W; i++) {
      const dx = i - c, dy = j - c, r = Math.hypot(dx, dy) / c;
      const o4 = (j * W + i) * 4;
      if (r > 1) { img.data[o4 + 3] = 0; continue; }
      const a = Math.atan2(dy, dx);
      const grain = noise3(r * 160, a * 0.6, seed, seed) * 0.6 + noise3(r * 420, a * 2, seed + 2, seed) * 0.4;
      const bow = Math.pow(Math.abs(Math.cos(a - 0.9)), 6) * 0.75 + Math.pow(Math.abs(Math.cos(a + 0.7)), 10) * 0.25;
      const hub = r < 0.12 ? 0.35 : r < 0.14 ? 0.9 : 1;
      const L = (0.22 + bow * 0.62 + (grain - 0.5) * 0.18) * hub * 255;
      img.data[o4] = clamp(L); img.data[o4 + 1] = clamp(L * 1.005); img.data[o4 + 2] = clamp(L * 1.03 + 3);
      img.data[o4 + 3] = r > 0.995 ? 120 : 255;
    }
  });
  ctx.drawImage(tex, w / 2 - R, h / 2 - R, R * 2, R * 2);
  // one accent: a status ring on the rim
  ctx.strokeStyle = accent; ctx.lineWidth = Math.max(1.5, R * 0.012);
  ctx.beginPath(); ctx.arc(w / 2, h / 2, R * 1.06, -0.5, 0.25); ctx.stroke();
  ctx.strokeStyle = 'rgba(232,232,236,.35)'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.arc(w / 2, h / 2, R * 1.06, 0.4, Math.PI * 2 - 0.65); ctx.stroke();
}

// ── liquid chrome: metaballs reflected into a studio sky ────────────────────

export function liquid(ctx: CanvasRenderingContext2D, w: number, h: number, seed: number, accent: string, opts: { light?: boolean } = {}) {
  const k = Math.max(w, h) > 900 ? 3 : 2;
  const W = Math.round(w / k), H = Math.round(h / k);
  const [ar, ag, ab] = hex(accent);
  const bg = opts.light ? hex('#e9eaeb') : hex(INK);
  const tex = cached(`liq:${W}x${H}:${seed}:${accent}:${opts.light ? 1 : 0}`, W, H, (img) => {
    const r = rng(seed);
    const blobs = Array.from({ length: 7 }, () => [0.2 + r() * 0.6, 0.25 + r() * 0.5, 0.08 + r() * 0.12] as const);
    const field = new Float32Array(W * H);
    const s = Math.min(W, H);
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
      const u = i / W, v = j / H;
      let f = 0;
      for (const [bx, by, br] of blobs) {
        const dx = (u - bx) * (W / s), dy = (v - by) * (H / s);
        f += (br * br) / (dx * dx + dy * dy + 1e-4);
      }
      f += (fbm(u * 3, v * 3, 0.5, seed, 3) - 0.5) * 0.35;
      field[j * W + i] = f;
    }
    const thr = 1.0;
    // height keeps rising toward the blob centres (log), plus a fine ripple,
    // so the interior is curved metal rather than a flat slab
    const hgt = (q: number, i: number, j: number) => Math.log(Math.max(q, thr) / thr) * 0.7 + (q > thr ? noise3(i * 0.03, j * 0.03, 3, seed) * 0.03 : 0);
    for (let j = 1; j < H - 1; j++) for (let i = 1; i < W - 1; i++) {
      const o4 = (j * W + i) * 4, f = field[j * W + i];
      if (f < thr) {
        // a soft contact shadow around the metal on light ground
        const sh = opts.light ? Math.max(0, Math.min(1, (f - 0.55) / 0.45)) * 0.18 : 0;
        img.data[o4] = bg[0] * (1 - sh); img.data[o4 + 1] = bg[1] * (1 - sh); img.data[o4 + 2] = bg[2] * (1 - sh); img.data[o4 + 3] = 255;
        continue;
      }
      const k = s * 0.045;
      const nx = (hgt(field[j * W + i - 1], i - 1, j) - hgt(field[j * W + i + 1], i + 1, j)) * k;
      const ny = (hgt(field[(j - 1) * W + i], i, j - 1) - hgt(field[(j + 1) * W + i], i, j + 1)) * k;
      const nl = Math.hypot(nx, ny, 1);
      const Nx = nx / nl, Ny = ny / nl, Nz = 1 / nl;
      // reflect view (0,0,1): R = 2N(N·V) - V
      const Rx = 2 * Nx * Nz, Ry = 2 * Ny * Nz;
      // studio environment: dark zenith, a bright horizon band, a vertical
      // softbox on the right, a mid-grey floor, and one accent kicker on the left
      // smooth falloffs only: hard steps alias into bright squiggles at 1/3 res
      let L = 24 + 226 * Math.exp(-Math.pow((Ry + 0.02) / 0.11, 2)) + 70 * Math.min(1, Math.max(0, -Ry * 1.4)) + 18 * Math.max(0, 1 - Math.abs(Ry));
      const box = Math.exp(-Math.pow((Rx - 0.42) / 0.1, 2)) * Math.exp(-Math.pow((Ry + 0.1) / 0.5, 2));
      L = Math.max(16, Math.min(252, L * (1 - box) + 250 * box));
      const side = Math.exp(-Math.pow((Rx + 0.62) / 0.1, 2)) * Math.exp(-Math.pow((Ry + 0.05) / 0.3, 2));
      const fres = Math.pow(1 - Nz, 3) * 0.25;
      const edge = Math.min(1, (f - thr) * 8);
      const mix = (c: number, a: number) => c * (1 - side) + a * side;
      const out = [mix(L * 0.985, ar), mix(L, ag), mix(L * 1.03 + 4, ab)].map((c, idx) => clamp((c + fres * 90) * edge + bg[idx] * (1 - edge)));
      img.data[o4] = out[0]; img.data[o4 + 1] = out[1]; img.data[o4 + 2] = out[2]; img.data[o4 + 3] = 255;
    }
  });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(tex, 0, 0, w, h);
}

// ── chrome lattice: FCC rods as polished cylinders ──────────────────────────

type V3 = [number, number, number];
function fcc(n: number) {
  const atoms: V3[] = [], seen = new Set<string>();
  const add = (p: V3) => { const k = p.join(); if (!seen.has(k)) { seen.add(k); atoms.push(p); } };
  for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) for (let k = 0; k <= n; k++) {
    add([i, j, k]);
    if (i < n && j < n) add([i + 0.5, j + 0.5, k]);
    if (i < n && k < n) add([i + 0.5, j, k + 0.5]);
    if (j < n && k < n) add([i, j + 0.5, k + 0.5]);
  }
  const bonds: [number, number][] = [];
  for (let a = 0; a < atoms.length; a++) for (let b = a + 1; b < atoms.length; b++) {
    const d = atoms[a].reduce((s, v, i) => s + (v - atoms[b][i]) ** 2, 0);
    if (Math.abs(d - 0.5) < 1e-6) bonds.push([a, b]);
  }
  return { atoms, bonds };
}
const LAT = typeof document !== 'undefined' ? fcc(2) : { atoms: [], bonds: [] };

export function chromeLattice(ctx: CanvasRenderingContext2D, w: number, h: number, t: number, accent: string, light = false) {
  if (light) brushed(ctx, 0, 0, w, h, { seed: 4, tone: 0.86, contrast: 0.08 });
  else { ctx.fillStyle = INK; ctx.fillRect(0, 0, w, h); }
  const n = 2, yaw = 0.7 + t * 0.12, pitch = 0.5;
  const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
  const S = Math.min(w, h) * 0.24;
  const P = LAT.atoms.map(([x, y, z]) => {
    x -= n / 2; y -= n / 2; z -= n / 2;
    const x1 = x * cy - z * sy, z1 = x * sy + z * cy;
    const y1 = y * cp - z1 * sp, z2 = y * sp + z1 * cp;
    return [w / 2 + x1 * S, h / 2 + y1 * S, z2] as V3;
  });
  const order = LAT.bonds.map(([a, b]) => ({ a, b, z: (P[a][2] + P[b][2]) / 2 })).sort((p, q) => q.z - p.z);
  const rod = Math.max(3, S * 0.07);
  const litBond = Math.floor(order.length * 0.62);
  order.forEach(({ a, b, z }, idx) => {
    const A = P[a], B = P[b];
    const dx = B[0] - A[0], dy = B[1] - A[1], L = Math.hypot(dx, dy) || 1;
    const nx = -dy / L, ny = dx / L;
    const g = ctx.createLinearGradient(A[0] + nx * rod, A[1] + ny * rod, A[0] - nx * rod, A[1] - ny * rod);
    const k = Math.max(0.35, Math.min(1, 0.75 - z * 0.25));
    const hot = idx === litBond;
    g.addColorStop(0, `rgba(40,42,46,${k})`);
    g.addColorStop(0.32, hot ? accent : `rgba(250,250,252,${k})`);
    g.addColorStop(0.5, `rgba(120,124,130,${k})`);
    g.addColorStop(0.78, `rgba(205,208,214,${k})`);
    g.addColorStop(1, `rgba(30,31,35,${k})`);
    ctx.strokeStyle = g; ctx.lineWidth = rod * 2; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(A[0], A[1]); ctx.lineTo(B[0], B[1]); ctx.stroke();
  });
  P.forEach(([x, y, z]) => {
    const r = rod * 1.7 * (1 - z * 0.1);
    const g = ctx.createRadialGradient(x - r * 0.35, y - r * 0.4, r * 0.1, x, y, r);
    g.addColorStop(0, '#ffffff'); g.addColorStop(0.35, '#c9ccd2'); g.addColorStop(0.75, '#4a4d54'); g.addColorStop(1, '#1b1c20');
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
  });
}

// ── the ingot: a cast bar with a stamped hallmark ───────────────────────────

export function ingot(ctx: CanvasRenderingContext2D, w: number, h: number, o: { accent: string; mono: string; light?: boolean; serial?: string; scale?: number }) {
  if (o.light) brushed(ctx, 0, 0, w, h, { seed: 9, tone: 0.9, contrast: 0.06 });
  else { ctx.fillStyle = INK; ctx.fillRect(0, 0, w, h); }
  const S = Math.min(w / 6.2, h / 3.4) * (o.scale ?? 1);
  const cx = w / 2, cy = h / 2 + S * 0.25;
  // isometric bar: top trapezoid (draft angle), front and side faces
  const iso = (x: number, y: number, z: number): [number, number] => [cx + (x - z) * 0.866 * S, cy + (x + z) * 0.5 * S - y * S];
  const Lx = 2.6, Lz = 1.25, H = 0.62, d = 0.16;
  const top = [iso(-Lx + d, H, -Lz + d), iso(Lx - d, H, -Lz + d), iso(Lx - d, H, Lz - d), iso(-Lx + d, H, Lz - d)];
  const front = [iso(-Lx, 0, Lz), iso(Lx, 0, Lz), iso(Lx - d, H, Lz - d), iso(-Lx + d, H, Lz - d)];
  const side = [iso(Lx, 0, -Lz), iso(Lx, 0, Lz), iso(Lx - d, H, Lz - d), iso(Lx - d, H, -Lz + d)];
  // contact shadow
  const sh = ctx.createRadialGradient(cx, cy + S * 0.9, S * 0.2, cx, cy + S * 0.9, S * 3.6);
  sh.addColorStop(0, o.light ? 'rgba(0,0,0,.28)' : 'rgba(0,0,0,.6)'); sh.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = sh; ctx.beginPath(); ctx.ellipse(cx, cy + S * 0.85, S * 3.6, S * 1.1, 0, 0, Math.PI * 2); ctx.fill();
  const face = (pts: [number, number][], tone: number, seed: number, light: number) => {
    ctx.save();
    ctx.beginPath(); pts.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]))); ctx.closePath(); ctx.clip();
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    const x0 = Math.min(...xs), y0 = Math.min(...ys);
    // rotate the brush grain to run along the bar's long axis
    ctx.translate(x0, y0);
    ctx.transform(0.866, 0.5, 0, 1, 0, 0);
    brushed(ctx, -S, -S * 2, (Math.max(...xs) - x0) * 1.3 + S * 2, (Math.max(...ys) - y0) + S * 4, { seed, tone, contrast: 0.14, light });
    ctx.restore();
    ctx.strokeStyle = 'rgba(255,255,255,.55)'; ctx.lineWidth = 1;
    ctx.beginPath(); pts.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]))); ctx.closePath(); ctx.stroke();
  };
  face(side, 0.42, 3, 0.3);
  face(front, 0.6, 5, 0.55);
  face(top, 0.86, 7, 0.6);
  // stamped hallmark on the top face: affine map from a 100×46 stamp box
  const [p0, p1, , p3] = top;
  const m = new DOMMatrix([(p1[0] - p0[0]) / 100, (p1[1] - p0[1]) / 100, (p3[0] - p0[0]) / 46, (p3[1] - p0[1]) / 46, p0[0], p0[1]]);
  ctx.save();
  ctx.setTransform(ctx.getTransform().multiply(m));
  const stamp = (dx: number, dy: number, color: string) => {
    ctx.save(); ctx.translate(dx, dy);
    ctx.fillStyle = color;
    ctx.fill(new Path2D(markPathAt(13, 13, 20)), 'evenodd');
    ctx.font = `500 7px ${o.mono}`; ctx.textBaseline = 'alphabetic';
    (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = '1.6px';
    ctx.fillText('PLATINUM', 40, 21);
    ctx.font = `400 5.2px ${o.mono}`;
    (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = '0.9px';
    ctx.fillText(`PT 999.5 · ${o.serial ?? 'SBX-0400'}`, 40, 30);
    ctx.restore();
  };
  stamp(0.35, 0.45, 'rgba(255,255,255,.75)');
  stamp(-0.3, -0.35, 'rgba(20,22,26,.65)');
  stamp(0, 0, 'rgba(96,100,108,.9)');
  // the accent: one machined dot on the stamp
  ctx.fillStyle = o.accent; ctx.fillRect(84, 14, 3.2, 3.2);
  ctx.restore();
}

// ── fleet: a tray of small ingots, one lit ──────────────────────────────────

export function fleet(ctx: CanvasRenderingContext2D, w: number, h: number, t: number, accent: string) {
  ctx.fillStyle = INK; ctx.fillRect(0, 0, w, h);
  const S = Math.min(w, h) / 13;
  const cx = w / 2, cy = h / 2 - S * 1.5;
  const iso = (x: number, y: number, z: number): [number, number] => [cx + (x - z) * 0.866 * S, cy + (x + z) * 0.5 * S - y * S];
  const N = 7, lit = [(Math.floor(t * 0.5) % N), 3] as const;
  for (let gz = 0; gz < N; gz++) for (let gx = 0; gx < N; gx++) {
    const x = (gx - N / 2) * 1.55, z = (gz - N / 2) * 1.55, a = 0.6, b = 0.38, hh = 0.36;
    const on = gx === lit[0] && gz === lit[1];
    const top = [iso(x - a, hh, z - b), iso(x + a, hh, z - b), iso(x + a, hh, z + b), iso(x - a, hh, z + b)];
    const front = [iso(x - a, 0, z + b), iso(x + a, 0, z + b), iso(x + a, hh, z + b), iso(x - a, hh, z + b)];
    const side = [iso(x + a, 0, z - b), iso(x + a, 0, z + b), iso(x + a, hh, z + b), iso(x + a, hh, z - b)];
    const poly = (pts: [number, number][], fill: string | CanvasGradient) => {
      ctx.beginPath(); pts.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]))); ctx.closePath();
      ctx.fillStyle = fill; ctx.fill();
    };
    const gTop = ctx.createLinearGradient(top[0][0], top[0][1], top[2][0], top[2][1]);
    gTop.addColorStop(0, '#f4f5f7'); gTop.addColorStop(0.5, '#a7abb2'); gTop.addColorStop(1, '#e3e5e9');
    poly(side, '#3a3d43'); poly(front, '#73777f'); poly(top, gTop);
    if (on) {
      ctx.save(); ctx.shadowColor = accent; ctx.shadowBlur = S * 0.8;
      ctx.strokeStyle = accent; ctx.lineWidth = 1.6;
      ctx.beginPath(); top.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]))); ctx.closePath(); ctx.stroke();
      ctx.restore();
    }
  }
}

// ── scan: chrome bars and a single accent specular sweeping across ──────────

export function scan(ctx: CanvasRenderingContext2D, w: number, h: number, t: number, accent: string) {
  ctx.fillStyle = INK; ctx.fillRect(0, 0, w, h);
  const bars = 9, gap = h * 0.018, bh = (h * 0.8 - gap * (bars - 1)) / bars;
  const sweep = ((t * 0.12) % 1.4) - 0.2;
  const r = rng(12);
  for (let i = 0; i < bars; i++) {
    const y = h * 0.1 + i * (bh + gap);
    const x0 = w * (0.06 + r() * 0.08), x1 = w * (0.94 - r() * 0.12);
    const g = ctx.createLinearGradient(0, y, 0, y + bh);
    g.addColorStop(0, '#2b2d31'); g.addColorStop(0.18, '#e9ebee'); g.addColorStop(0.42, '#8a8e95'); g.addColorStop(0.7, '#c4c7cd'); g.addColorStop(1, '#1d1e22');
    ctx.fillStyle = g; ctx.fillRect(x0, y, x1 - x0, bh);
    const sx = x0 + (x1 - x0) * (sweep + i * 0.035);
    const sg = ctx.createLinearGradient(sx - w * 0.08, 0, sx + w * 0.08, 0);
    sg.addColorStop(0, 'rgba(0,0,0,0)'); sg.addColorStop(0.5, i === 4 ? accent : 'rgba(255,255,255,.55)'); sg.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.save(); ctx.globalCompositeOperation = i === 4 ? 'source-over' : 'screen';
    ctx.globalAlpha = i === 4 ? 0.85 : 0.6;
    ctx.fillStyle = sg; ctx.fillRect(Math.max(x0, sx - w * 0.08), y, Math.min(x1, sx + w * 0.08) - Math.max(x0, sx - w * 0.08), bh);
    ctx.restore();
  }
}
