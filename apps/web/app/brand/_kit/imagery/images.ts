// Brand imagery: flat, editorial textures for covers, backgrounds and social
// cards — the 2D counterpart to the 3D models. Every image is seeded and
// drawn at any size, in one product light (violet, cobalt, phosphor) or bare
// metal, with quiet HUD details set in IBM Plex Mono. Nothing busy: one idea
// per image, density doing the work.

import { cssFamily, fbm, noise3, rgba, rng } from '../gen';

export type Draw = (ctx: CanvasRenderingContext2D, w: number, h: number, accent: string, seed: number) => void;

const INK = '#0b0b0d';
const METAL = '#e8e8ec';

function ink(ctx: CanvasRenderingContext2D, w: number, h: number) {
  ctx.fillStyle = INK;
  ctx.fillRect(0, 0, w, h);
}

function hexRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Corner ticks and two mono labels, scaled to the image. */
function hud(ctx: CanvasRenderingContext2D, w: number, h: number, tl: string, br: string) {
  const u = Math.min(w, h) / 100, m = 4 * u, L = 2.2 * u;
  ctx.strokeStyle = rgba(METAL, 0.55);
  ctx.lineWidth = Math.max(1, u * 0.12);
  ctx.beginPath();
  for (const [x, y, dx, dy] of [[m, m, 1, 1], [w - m, m, -1, 1], [m, h - m, 1, -1], [w - m, h - m, -1, -1]]) {
    ctx.moveTo(x, y + dy * L); ctx.lineTo(x, y); ctx.lineTo(x + dx * L, y);
  }
  ctx.stroke();
  const mono = cssFamily('--font-plex-mono', 'ui-monospace, monospace');
  ctx.font = `500 ${Math.max(9, 1.5 * u)}px ${mono}`;
  ctx.fillStyle = rgba(METAL, 0.6);
  (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = `${0.3 * u}px`;
  ctx.textBaseline = 'top'; ctx.textAlign = 'left';
  ctx.fillText(tl.toUpperCase(), m + 1.2 * u, m + 1.2 * u);
  ctx.textBaseline = 'alphabetic'; ctx.textAlign = 'right';
  ctx.fillText(br.toUpperCase(), w - m - 1.2 * u, h - m - 1.2 * u);
  (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = '0px';
}

/** Per-pixel writer into an ImageData at a reduced resolution, then upscaled crisp. */
function pixels(ctx: CanvasRenderingContext2D, w: number, h: number, cell: number, fn: (x: number, y: number, W: number, H: number) => [number, number, number] | null) {
  const W = Math.ceil(w / cell), H = Math.ceil(h / cell);
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const k = c.getContext('2d')!;
  const img = k.createImageData(W, H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const v = fn(x, y, W, H);
    const o = (y * W + x) * 4;
    if (v) { img.data[o] = v[0]; img.data[o + 1] = v[1]; img.data[o + 2] = v[2]; img.data[o + 3] = 255; }
    else { img.data[o] = 11; img.data[o + 1] = 11; img.data[o + 2] = 13; img.data[o + 3] = 255; }
  }
  k.putImageData(img, 0, 0);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(c, 0, 0, W * cell, H * cell);
  ctx.imageSmoothingEnabled = true;
}

const mix = (a: [number, number, number], b: [number, number, number], t: number): [number, number, number] =>
  [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const INK3: [number, number, number] = [11, 11, 13];
const METAL3: [number, number, number] = [232, 232, 236];

// ── 1. horizon — a grain sky over a flat sea, the sun dithered ──────────────
const horizon: Draw = (ctx, w, h, accent, seed) => {
  const r = rng(seed), A = hexRgb(accent);
  const hy = 0.64, sx = 0.3 + r() * 0.4, sr = 0.11;
  pixels(ctx, w, h, Math.max(1, Math.round(Math.min(w, h) / 500)), (x, y, W, H) => {
    const u = x / W, v = y / H, asp = W / H;
    if (v > hy) {
      // the sea: sparse grain, reflections thinning with depth
      const d = (v - hy) / (1 - hy);
      const refl = Math.exp(-Math.pow((u - sx) * asp / (0.05 + d * 0.12), 2)) * (1 - d) * 0.5;
      return r() < 0.02 + refl * (0.6 + 0.4 * noise3(u * 40, v * 140, 0, seed)) ? mix(INK3, A, 0.5 + r() * 0.5) : null;
    }
    const sd = Math.hypot((u - sx) * asp, (v - (hy - 0.06)) * 1);
    if (sd < sr) return r() < 0.55 + (1 - sd / sr) * 0.45 ? mix(A, METAL3, 0.35) : null;
    const glow = Math.exp(-Math.pow(sd / 0.42, 2)), band = Math.pow(v / hy, 3.2);
    const dens = 0.015 + band * 0.42 + glow * 0.3;
    return r() < dens ? mix(INK3, A, 0.35 + r() * 0.65) : null;
  });
  ctx.strokeStyle = rgba(METAL, 0.45); ctx.lineWidth = Math.max(1, h / 900);
  ctx.beginPath(); ctx.moveTo(0, h * hy + 0.5); ctx.lineTo(w, h * hy + 0.5); ctx.stroke();
  hud(ctx, w, h, 'Horizon · fig. 01', 'Platinum');
};

// ── 2. field — a soft diagonal band of grain, two densities ────────────────
const field: Draw = (ctx, w, h, accent, seed) => {
  const r = rng(seed), A = hexRgb(accent);
  const ang = -0.9 + (r() - 0.5) * 0.5, ca = Math.cos(ang), sa = Math.sin(ang);
  pixels(ctx, w, h, Math.max(1, Math.round(Math.min(w, h) / 520)), (x, y, W, H) => {
    const s = Math.max(W, H), u = (x - W / 2) / s, v = (y - H / 2) / s;
    const d = u * ca + v * sa + (fbm(u * 2, v * 2, 1, seed, 3) - 0.5) * 0.25;
    const core = Math.exp(-Math.pow(d / 0.16, 2)), halo = Math.exp(-Math.pow(d / 0.42, 2));
    if (r() < core * 0.34) return mix(A, METAL3, r() * 0.2);
    return r() < halo * 0.07 + 0.006 ? mix(INK3, A, 0.4 + r() * 0.4) : null;
  });
  hud(ctx, w, h, 'Field · fig. 02', 'Platinum');
};

// ── 3. survey — a contour map, one basin in the light ──────────────────────
const survey: Draw = (ctx, w, h, accent, seed) => {
  ink(ctx, w, h);
  const cell = Math.max(3, Math.round(Math.min(w, h) / 180));
  const cols = Math.ceil(w / cell) + 1, rows = Math.ceil(h / cell) + 1, sc = 2.2 / Math.max(w, h);
  const F = new Float32Array(cols * rows);
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) F[j * cols + i] = fbm(i * cell * sc * 1.4, j * cell * sc * 1.4, 2.7, seed, 5);
  const levels = 22;
  for (let L = 0; L < levels; L++) {
    const iso = 0.26 + (L / levels) * 0.5;
    ctx.beginPath();
    for (let j = 0; j < rows - 1; j++) for (let i = 0; i < cols - 1; i++) {
      const a = F[j * cols + i], b = F[j * cols + i + 1], c = F[(j + 1) * cols + i + 1], d = F[(j + 1) * cols + i];
      const idx = (a > iso ? 8 : 0) | (b > iso ? 4 : 0) | (c > iso ? 2 : 0) | (d > iso ? 1 : 0);
      if (idx === 0 || idx === 15) continue;
      const x = i * cell, y = j * cell;
      const T = [x + cell * (iso - a) / (b - a), y], R = [x + cell, y + cell * (iso - b) / (c - b)];
      const Bt = [x + cell * (iso - d) / (c - d), y + cell], Le = [x, y + cell * (iso - a) / (d - a)];
      const s = (p: number[], q: number[]) => { ctx.moveTo(p[0], p[1]); ctx.lineTo(q[0], q[1]); };
      switch (idx) { case 1: case 14: s(Le, Bt); break; case 2: case 13: s(Bt, R); break; case 3: case 12: s(Le, R); break; case 4: case 11: s(T, R); break; case 5: s(Le, T); s(Bt, R); break; case 6: case 9: s(T, Bt); break; case 7: case 8: s(Le, T); break; case 10: s(Le, Bt); s(T, R); break; }
    }
    ctx.strokeStyle = L < 3 ? rgba(accent, 0.9) : rgba(METAL, L % 5 === 0 ? 0.62 : 0.24);
    ctx.lineWidth = Math.max(1, Math.min(w, h) / (L % 5 === 0 ? 700 : 1100));
    ctx.stroke();
  }
  hud(ctx, w, h, 'Survey · fig. 03', 'Contour interval 1');
};

// ── 4. body — a lit sphere, ordered-dithered ───────────────────────────────
const BAYER8 = (() => { const m = [0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38, 60, 28, 52, 20, 62, 30, 54, 22, 3, 35, 11, 43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57, 25, 15, 47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23, 61, 29, 53, 21]; return m.map((v) => (v + 0.5) / 64); })();
const body: Draw = (ctx, w, h, accent, seed) => {
  const A = hexRgb(accent), r = rng(seed);
  const cx = 0.62 + (r() - 0.5) * 0.1, R = 0.36;
  pixels(ctx, w, h, Math.max(2, Math.round(Math.min(w, h) / 260)), (x, y, W, H) => {
    const asp = W / H, u = (x / W - cx) * asp, v = y / H - 0.5;
    const d = Math.hypot(u, v) / R;
    const th = BAYER8[(y & 7) * 8 + (x & 7)];
    if (d > 1) {
      const halo = Math.exp(-Math.pow((d - 1) / 0.25, 2)) * 0.35;
      return halo > th ? mix(INK3, A, 0.6) : null;
    }
    const z = Math.sqrt(1 - d * d);
    const lit = Math.max(0, -u * 0.55 / R - v * 0.6 / R + z * 0.58) * 0.95 + fbm(u * 6, v * 6, z * 6, seed, 3) * 0.12;
    const rim = Math.pow(d, 6) * 0.6;
    const lum = Math.min(1, lit + rim);
    return lum > th ? mix(A, METAL3, Math.min(0.55, lum * 0.5)) : null;
  });
  hud(ctx, w, h, 'Body · fig. 04', 'Bayer 8 × 8');
};

// ── 5. ridgelines — one line per node, hidden-line ─────────────────────────
const ridgelines: Draw = (ctx, w, h, accent, seed) => {
  ink(ctx, w, h);
  const lines = 44, top = h * 0.18, gap = (h * 0.7) / lines, mx = w * 0.2, r = rng(seed), hot = 10 + ((r() * 20) | 0);
  for (let l = 0; l < lines; l++) {
    const y0 = top + l * gap;
    ctx.beginPath(); ctx.moveTo(mx, y0);
    for (let x = mx; x <= w - mx; x += 2) {
      const u = (x - mx) / (w - 2 * mx), env = Math.exp(-Math.pow((u - 0.5) * 3, 2));
      ctx.lineTo(x, y0 - (fbm(u * 8, l * 0.31, 0, seed, 3) * 0.9 + Math.pow(noise3(u * 26, l * 1.1, 2, seed), 5) * 2.4) * env * gap * 6);
    }
    ctx.lineTo(w - mx, y0); ctx.fillStyle = INK; ctx.fill();
    ctx.strokeStyle = l === hot ? accent : rgba(METAL, 0.85);
    ctx.lineWidth = Math.max(1, h / (l === hot ? 500 : 800));
    ctx.stroke();
  }
  hud(ctx, w, h, 'Telemetry · fig. 05', '44 nodes');
};

// ── 6. columns — data receding, one column per host ────────────────────────
const columns: Draw = (ctx, w, h, accent, seed) => {
  ink(ctx, w, h);
  const r = rng(seed), N = 72;
  for (let i = 0; i < N; i++) {
    const k = i / (N - 1), x = w * (0.06 + 0.9 * Math.pow(k, 1.8)), ch = h * (0.1 + 0.7 * Math.pow(k, 1.3)), cw = Math.max(1, 1 + k * k * w / 110), y0 = h / 2 - ch / 2;
    const hotCol = r() < 0.1, step = Math.max(2, Math.round(cw / 2.5));
    for (let y = 0; y < ch; y += step) {
      const v = noise3(i * 0.7, y * 0.04, 1, seed);
      if (v < 0.42) continue;
      ctx.fillStyle = hotCol && v > 0.64 ? rgba(accent, Math.min(1, (v - 0.42) * 2.6)) : rgba(METAL, (v - 0.42) * 1.6 * (0.3 + k * 0.7));
      ctx.fillRect(x, y0 + y, cw, step - 1);
    }
  }
  hud(ctx, w, h, 'Columns · fig. 06', 'One per host');
};

// ── 7. glyphs — the mark as a character-cell field (ambient: ascii-mark) ───
const RAMP = ' .:-=+*#%@';
const glyphs: Draw = (ctx, w, h, accent, seed) => {
  ink(ctx, w, h);
  const mono = cssFamily('--font-plex-mono', 'ui-monospace, monospace');
  const cs = Math.max(8, Math.round(Math.min(w, h) / 46)), cols = Math.floor(w / (cs * 0.62)), rows = Math.floor(h / cs);
  ctx.font = `500 ${cs}px ${mono}`; ctx.textBaseline = 'top';
  const S = 0.62, side = 0.72;
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    // measure in pixels so the square stays square on any canvas
    const px = (i + 0.5) * cs * S - w / 2, py = (j + 0.5) * cs - h / 2, half = (Math.min(w, h) * side) / 2;
    const ax = Math.abs(px) / half, ay = Math.abs(py) / half;
    const inSq = Math.max(ax, ay) < 1, inHole = Math.max(ax, ay) < 1 / 6;
    const field = inHole ? 1 : inSq ? 0.78 + noise3(i * 0.3, j * 0.3, 0, seed) * 0.22 : 0.06 + Math.max(0, 0.5 - Math.max(ax, ay) * 0.35) * noise3(i * 0.2, j * 0.2, 1, seed) * 0.5;
    const ch = RAMP[Math.min(RAMP.length - 1, Math.floor(field * RAMP.length))];
    if (ch === ' ') continue;
    ctx.fillStyle = inHole ? accent : inSq ? rgba(METAL, 0.9) : rgba(METAL, 0.3);
    ctx.fillText(ch, i * cs * S, j * cs);
  }
  hud(ctx, w, h, 'Glyphs · fig. 07', RAMP.trim());
};

// ── 8. halftone — the mark as a pattern of squares ─────────────────────────
const halftone: Draw = (ctx, w, h, accent, seed) => {
  ink(ctx, w, h);
  const p = Math.max(10, Math.round(Math.min(w, h) / 26)), cols = Math.ceil(w / p), rows = Math.ceil(h / p), r = rng(seed);
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    const u = i / cols, v = j / rows;
    const t = Math.min(1, Math.max(0, 0.15 + (1 - Math.hypot(u - 0.72, v - 0.62)) * 0.9 + (fbm(u * 3, v * 3, 0, seed, 2) - 0.5) * 0.4) - 0.35);
    const s = p * 0.86 * t;
    if (s < 1.2) continue;
    const x = i * p + (p - s) / 2, y = j * p + (p - s) / 2;
    const lit = r() < 0.025;
    ctx.fillStyle = lit ? accent : rgba(METAL, 0.85);
    ctx.fillRect(x, y, s, s);
  }
  hud(ctx, w, h, 'Halftone · fig. 08', 'Plain squares');
};

// ── 9. orbits — an editorial orbit diagram ─────────────────────────────────
const orbits: Draw = (ctx, w, h, accent, seed) => {
  ink(ctx, w, h);
  const r = rng(seed), cx = w * 0.5, cy = h * 0.5, R = Math.min(w, h) * 0.1, lw = Math.max(1, Math.min(w, h) / 900);
  const mono = cssFamily('--font-plex-mono', 'ui-monospace, monospace');
  ctx.strokeStyle = rgba(METAL, 0.85); ctx.lineWidth = lw;
  ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.stroke();
  [[2.0, 0.42], [2.9, 0.38], [3.9, 0.34]].forEach(([k, e], oi) => {
    ctx.save(); ctx.translate(cx, cy); ctx.rotate(-0.18 + oi * 0.12);
    ctx.strokeStyle = rgba(METAL, 0.32); ctx.beginPath(); ctx.ellipse(0, 0, R * k, R * k * e, 0, 0, Math.PI * 2); ctx.stroke();
    const n = 10 + oi * 8;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + r() * 0.2, x = Math.cos(a) * R * k, y = Math.sin(a) * R * k * e, s = Math.max(3, R * 0.07);
      const lit = i === 3 && oi === 1;
      ctx.fillStyle = lit ? accent : INK; ctx.fillRect(x - s / 2, y - s / 2, s, s);
      ctx.strokeStyle = lit ? accent : rgba(METAL, 0.9); ctx.strokeRect(x - s / 2, y - s / 2, s, s);
    }
    ctx.restore();
    // the key, bottom-left, one line per orbit
    const fs = Math.max(9, Math.min(w, h) * 0.018);
    ctx.fillStyle = rgba(METAL, 0.6); ctx.font = `500 ${fs}px ${mono}`; ctx.textAlign = 'left';
    ctx.fillText(`ORBIT 0${oi + 1} · ${n} BOXES`, Math.min(w, h) * 0.08, h - Math.min(w, h) * 0.1 - (2 - oi) * fs * 1.6);
  });
  hud(ctx, w, h, 'Orbits · fig. 09', 'Not to scale');
};

// ── 10. spectrum — emission lines over a grain gradient ────────────────────
const spectrum: Draw = (ctx, w, h, accent, seed) => {
  const A = hexRgb(accent), r = rng(seed);
  pixels(ctx, w, h, Math.max(1, Math.round(Math.min(w, h) / 480)), (x, y, W, H) => {
    const u = x / W, v = y / H;
    const dens = 0.02 + Math.pow(Math.sin(u * Math.PI), 2) * 0.12 * (0.6 + fbm(u * 5, v * 2, 0, seed, 2) * 0.8);
    return r() < dens ? mix(INK3, A, 0.4 + r() * 0.5) : null;
  });
  const lines = 26;
  for (let i = 0; i < lines; i++) {
    const x = w * (0.08 + 0.84 * r()), bw = Math.max(1, (w / 900) * (1 + r() * 4)), bright = r();
    ctx.fillStyle = bright > 0.88 ? accent : rgba(METAL, 0.25 + bright * 0.6);
    ctx.fillRect(x, h * 0.22, bw, h * 0.56);
  }
  ctx.strokeStyle = rgba(METAL, 0.4); ctx.lineWidth = Math.max(1, h / 900);
  ctx.beginPath(); ctx.moveTo(w * 0.08, h * 0.8); ctx.lineTo(w * 0.92, h * 0.8); ctx.stroke();
  hud(ctx, w, h, 'Spectrum · fig. 10', 'Pt · 78');
};

export const IMAGES: { id: string; name: string; use: string; draw: Draw }[] = [
  { id: 'horizon', name: 'Horizon', use: 'Hero and launch backgrounds', draw: horizon },
  { id: 'field', name: 'Field', use: 'Section backdrops, social', draw: field },
  { id: 'survey', name: 'Survey', use: 'Volumes, maps, scale', draw: survey },
  { id: 'body', name: 'Body', use: 'Covers with one subject', draw: body },
  { id: 'ridgelines', name: 'Ridgelines', use: 'Telemetry, engineering posts', draw: ridgelines },
  { id: 'columns', name: 'Columns', use: 'Fleet and infrastructure', draw: columns },
  { id: 'glyphs', name: 'Glyphs', use: 'Terminals, CLI, ambient display', draw: glyphs },
  { id: 'halftone', name: 'Halftone', use: 'Pattern, merch, print', draw: halftone },
  { id: 'orbits', name: 'Orbits', use: 'Swarms, diagrams', draw: orbits },
  { id: 'spectrum', name: 'Spectrum', use: 'The element, research', draw: spectrum },
];
