// Hardware imagery: the compute under every sandbox, drawn flat. Die shots,
// floorplans, boards, wafers and racks in the same language as images.ts —
// platinum hairlines over ink, one product light, HUD labels in Plex Mono.
// Labels are stylistic ("CORE 0–63"), never a claim about our capacity.

import { cssFamily, fbm, rgba, rng } from '../gen';
import type { Draw } from './images';

const INK = '#0b0b0d';
const METAL = '#e8e8ec';
type LS = CanvasRenderingContext2D & { letterSpacing: string };

function ink(ctx: CanvasRenderingContext2D, w: number, h: number) {
  ctx.fillStyle = INK;
  ctx.fillRect(0, 0, w, h);
}

const mono = () => cssFamily('--font-plex-mono', 'ui-monospace, monospace');

/** Corner ticks and two mono labels, as in images.ts. */
function hud(ctx: CanvasRenderingContext2D, w: number, h: number, tl: string, br: string) {
  const u = Math.min(w, h) / 100, m = 4 * u, L = 2.2 * u;
  ctx.strokeStyle = rgba(METAL, 0.55);
  ctx.lineWidth = Math.max(1, u * 0.12);
  ctx.beginPath();
  for (const [x, y, dx, dy] of [[m, m, 1, 1], [w - m, m, -1, 1], [m, h - m, 1, -1], [w - m, h - m, -1, -1]]) {
    ctx.moveTo(x, y + dy * L); ctx.lineTo(x, y); ctx.lineTo(x + dx * L, y);
  }
  ctx.stroke();
  ctx.font = `500 ${Math.max(9, 1.5 * u)}px ${mono()}`;
  ctx.fillStyle = rgba(METAL, 0.6);
  (ctx as LS).letterSpacing = `${0.3 * u}px`;
  ctx.textBaseline = 'top'; ctx.textAlign = 'left';
  ctx.fillText(tl.toUpperCase(), m + 1.2 * u, m + 1.2 * u);
  ctx.textBaseline = 'alphabetic'; ctx.textAlign = 'right';
  ctx.fillText(br.toUpperCase(), w - m - 1.2 * u, h - m - 1.2 * u);
  (ctx as LS).letterSpacing = '0px';
}

function label(ctx: CanvasRenderingContext2D, s: string, x: number, y: number, size: number, color: string, align: CanvasTextAlign = 'left') {
  ctx.font = `500 ${size}px ${mono()}`;
  (ctx as LS).letterSpacing = `${size * 0.14}px`;
  ctx.fillStyle = color; ctx.textAlign = align; ctx.textBaseline = 'middle';
  ctx.fillText(s.toUpperCase(), x, y);
  (ctx as LS).letterSpacing = '0px';
}

/** The mark: the plain, filled square. */
function mark(ctx: CanvasRenderingContext2D, x: number, y: number, s: number, fill: string) {
  ctx.fillStyle = fill;
  ctx.fillRect(x, y, s, s);
}

/** A soft radial glow in the accent, behind a focal point. */
function glow(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, accent: string, a = 0.22) {
  const g = ctx.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, rgba(accent, a)); g.addColorStop(1, rgba(accent, 0));
  ctx.fillStyle = g; ctx.fillRect(x - r, y - r, r * 2, r * 2);
}

// ── 1. die shot — a grid of cores, one lit: a sandbox ──────────────────────
const dieShot: Draw = (ctx, w, h, accent, seed) => {
  ink(ctx, w, h);
  const u = Math.min(w, h) / 100, r = rng(seed);
  const S = Math.min(w * 0.62, h * 0.78), x0 = (w - S) / 2, y0 = (h - S) / 2;
  const cols = 8, gap = S * 0.012, cs = (S - gap * (cols + 1)) / cols;
  const lit = (r() * cols * cols) | 0;
  glow(ctx, x0 + S / 2, y0 + S / 2, S * 0.9, accent, 0.06);
  ctx.strokeStyle = rgba(METAL, 0.7); ctx.lineWidth = Math.max(1, u * 0.14);
  ctx.strokeRect(x0, y0, S, S);
  for (let j = 0; j < cols; j++) for (let i = 0; i < cols; i++) {
    const x = x0 + gap + i * (cs + gap), y = y0 + gap + j * (cs + gap), n = j * cols + i;
    // each core: an outline, a cache block, and a fine register grid
    ctx.strokeStyle = rgba(METAL, n === lit ? 0 : 0.32); ctx.lineWidth = Math.max(1, u * 0.08);
    ctx.strokeRect(x, y, cs, cs);
    if (n === lit) {
      ctx.fillStyle = rgba(accent, 0.18); ctx.fillRect(x, y, cs, cs);
      ctx.strokeStyle = accent; ctx.lineWidth = Math.max(1, u * 0.16); ctx.strokeRect(x, y, cs, cs);
      glow(ctx, x + cs / 2, y + cs / 2, cs * 1.4, accent, 0.25);
    }
    ctx.fillStyle = rgba(n === lit ? accent : METAL, n === lit ? 0.5 : 0.09);
    ctx.fillRect(x + cs * 0.1, y + cs * 0.62, cs * 0.8, cs * 0.28);
    ctx.strokeStyle = rgba(n === lit ? accent : METAL, n === lit ? 0.6 : 0.13); ctx.lineWidth = 1;
    ctx.beginPath();
    for (let k = 1; k < 5; k++) { const yy = y + cs * 0.1 + (cs * 0.45 * k) / 5; ctx.moveTo(x + cs * 0.1, yy); ctx.lineTo(x + cs * 0.9, yy); }
    ctx.stroke();
  }
  label(ctx, 'Core 0–63', x0, y0 - 2.4 * u, 1.5 * u, rgba(METAL, 0.6));
  label(ctx, `Core ${lit} · running`, x0 + S, y0 - 2.4 * u, 1.5 * u, accent, 'right');
  hud(ctx, w, h, 'Die shot', 'One core, one sandbox');
};

// ── 2. floorplan — cores, caches and an interconnect ring ──────────────────
const floorplan: Draw = (ctx, w, h, accent, seed) => {
  ink(ctx, w, h);
  const u = Math.min(w, h) / 100, r = rng(seed);
  const W = w * 0.7, H = h * 0.66, x0 = (w - W) / 2, y0 = (h - H) / 2;
  ctx.strokeStyle = rgba(METAL, 0.7); ctx.lineWidth = Math.max(1, u * 0.14);
  ctx.strokeRect(x0, y0, W, H);
  // cache (L3) as a central band, cores either side
  const band = H * 0.22, by = y0 + H / 2 - band / 2;
  ctx.fillStyle = rgba(METAL, 0.06); ctx.fillRect(x0 + W * 0.04, by, W * 0.92, band);
  ctx.strokeStyle = rgba(METAL, 0.4); ctx.lineWidth = 1; ctx.strokeRect(x0 + W * 0.04, by, W * 0.92, band);
  for (let k = 1; k < 16; k++) { const x = x0 + W * 0.04 + (W * 0.92 * k) / 16; ctx.beginPath(); ctx.moveTo(x, by); ctx.lineTo(x, by + band); ctx.strokeStyle = rgba(METAL, 0.14); ctx.stroke(); }
  label(ctx, 'L3 · shared', x0 + W / 2, by + band / 2, 1.4 * u, rgba(METAL, 0.55), 'center');
  const n = 8, cw = (W * 0.92) / n, ch = (H / 2 - band / 2 - H * 0.08);
  const hot = (r() * n * 2) | 0;
  for (let row = 0; row < 2; row++) for (let i = 0; i < n; i++) {
    const x = x0 + W * 0.04 + i * cw, y = row === 0 ? y0 + H * 0.05 : by + band + H * 0.03, id = row * n + i;
    ctx.strokeStyle = id === hot ? accent : rgba(METAL, 0.45); ctx.lineWidth = id === hot ? Math.max(1, u * 0.16) : 1;
    ctx.strokeRect(x + cw * 0.08, y, cw * 0.84, ch);
    if (id === hot) { ctx.fillStyle = rgba(accent, 0.16); ctx.fillRect(x + cw * 0.08, y, cw * 0.84, ch); }
    // L2 slice and the link down to the ring
    ctx.strokeStyle = rgba(METAL, 0.22); ctx.strokeRect(x + cw * 0.2, row === 0 ? y + ch * 0.62 : y + ch * 0.08, cw * 0.6, ch * 0.3);
    ctx.beginPath(); const lx = x + cw / 2;
    ctx.moveTo(lx, row === 0 ? y + ch : y); ctx.lineTo(lx, row === 0 ? by : by + band);
    ctx.strokeStyle = id === hot ? accent : rgba(METAL, 0.3); ctx.stroke();
  }
  // IO along the edges
  ctx.fillStyle = rgba(METAL, 0.18);
  for (let k = 0; k < 40; k++) { ctx.fillRect(x0 + (W * (k + 0.3)) / 40, y0 - u * 1.2, (W / 40) * 0.4, u * 0.9); ctx.fillRect(x0 + (W * (k + 0.3)) / 40, y0 + H + u * 0.3, (W / 40) * 0.4, u * 0.9); }
  hud(ctx, w, h, 'Floorplan · 16 cores', 'Interconnect · L3 ring');
};

// ── 3. traces — a board routing into a die ─────────────────────────────────
const traces: Draw = (ctx, w, h, accent, seed) => {
  ink(ctx, w, h);
  const u = Math.min(w, h) / 100, r = rng(seed);
  const S = Math.min(w, h) * 0.26, cx = w * 0.62, cy = h / 2;
  const pitch = Math.max(5, u * 1.1);
  // traces: 45°-routed polylines from the left edge and top/bottom into the die's pads
  const lines = 72;
  for (let i = 0; i < lines; i++) {
    const side = i % 3, t = (i + 0.5) / lines;
    const lit = r() < 0.05;
    ctx.strokeStyle = lit ? accent : rgba(METAL, 0.18 + 0.2 * r());
    ctx.lineWidth = lit ? Math.max(1, u * 0.18) : Math.max(1, u * 0.08);
    ctx.beginPath();
    if (side === 0) {
      const py = cy - S / 2 + S * ((i / 3 + 0.5) / (lines / 3));
      const sy = h * (0.08 + 0.84 * t);
      const bend = w * (0.25 + 0.15 * r());
      ctx.moveTo(0, sy); ctx.lineTo(bend, sy);
      const dy = py - sy; ctx.lineTo(bend + Math.abs(dy), py); ctx.lineTo(cx - S / 2, py);
    } else {
      const top = side === 1;
      const px = cx - S / 2 + S * (((i / 3) | 0) + 0.5) / (lines / 3);
      const sx = w * (0.38 + 0.6 * ((i / 3) | 0) / (lines / 3));
      const ey = top ? 0 : h, by2 = top ? cy - S / 2 - h * 0.1 : cy + S / 2 + h * 0.1;
      ctx.moveTo(sx, ey); ctx.lineTo(sx, by2 + (top ? -Math.abs(px - sx) : Math.abs(px - sx)));
      ctx.lineTo(px, by2); ctx.lineTo(px, top ? cy - S / 2 : cy + S / 2);
    }
    ctx.stroke();
  }
  // vias
  ctx.strokeStyle = rgba(METAL, 0.35); ctx.lineWidth = 1;
  for (let k = 0; k < 60; k++) { const x = r() * w * 0.45, y = r() * h; ctx.beginPath(); ctx.arc(x, y, pitch * 0.35, 0, Math.PI * 2); ctx.stroke(); }
  glow(ctx, cx, cy, S * 1.4, accent, 0.18);
  ctx.fillStyle = INK; ctx.fillRect(cx - S / 2, cy - S / 2, S, S);
  ctx.strokeStyle = rgba(METAL, 0.85); ctx.lineWidth = Math.max(1, u * 0.18); ctx.strokeRect(cx - S / 2, cy - S / 2, S, S);
  mark(ctx, cx - S * 0.22, cy - S * 0.22, S * 0.44, rgba(METAL, 0.92));
  hud(ctx, w, h, 'Board · 72 nets', 'Into the die');
};

// ── 4. HBM — a stack in cross-section beside the die ───────────────────────
const hbm: Draw = (ctx, w, h, accent, seed) => {
  ink(ctx, w, h);
  const u = Math.min(w, h) / 100, r = rng(seed);
  const base = h * 0.72, sub = h * 0.06;
  // substrate + interposer
  ctx.strokeStyle = rgba(METAL, 0.6); ctx.lineWidth = Math.max(1, u * 0.14);
  ctx.strokeRect(w * 0.08, base, w * 0.84, sub);
  ctx.strokeRect(w * 0.14, base - h * 0.035, w * 0.72, h * 0.035);
  for (let k = 0; k < 60; k++) { const x = w * 0.09 + (w * 0.82 * k) / 60; ctx.beginPath(); ctx.arc(x, base + sub + u * 0.9, u * 0.5, 0, Math.PI * 2); ctx.strokeStyle = rgba(METAL, 0.4); ctx.stroke(); }
  // the die (centre) and two stacks each side
  const dW = w * 0.22, dH = h * 0.22, dx = w / 2 - dW / 2, dy = base - h * 0.035 - dH;
  glow(ctx, w / 2, dy + dH / 2, dW, accent, 0.16);
  ctx.fillStyle = INK; ctx.fillRect(dx, dy, dW, dH);
  ctx.strokeStyle = rgba(METAL, 0.85); ctx.strokeRect(dx, dy, dW, dH);
  label(ctx, 'Logic die', w / 2, dy + dH / 2, 1.5 * u, rgba(METAL, 0.65), 'center');
  const layers = 8, lh = (dH * 1.25) / layers, sW = w * 0.1;
  const hot = (r() * 4) | 0;
  [w * 0.17, w * 0.28, w * 0.62, w * 0.73].forEach((sx, si) => {
    for (let l = 0; l < layers; l++) {
      const y = base - h * 0.035 - (l + 1) * lh;
      const on = si === hot && l === layers - 1;
      ctx.fillStyle = on ? rgba(accent, 0.25) : rgba(METAL, 0.04 + 0.02 * (l % 2));
      ctx.fillRect(sx, y, sW, lh - 1.5);
      ctx.strokeStyle = si === hot ? rgba(accent, 0.8) : rgba(METAL, 0.45); ctx.lineWidth = 1;
      ctx.strokeRect(sx, y, sW, lh - 1.5);
    }
    // TSVs through the stack
    ctx.strokeStyle = si === hot ? rgba(accent, 0.7) : rgba(METAL, 0.18);
    ctx.beginPath();
    for (let k = 1; k < 5; k++) { const x = sx + (sW * k) / 5; ctx.moveTo(x, base - h * 0.035); ctx.lineTo(x, base - h * 0.035 - layers * lh); }
    ctx.stroke();
  });
  label(ctx, 'HBM · 4 stacks', w * 0.17, base - h * 0.035 - layers * lh - 2.4 * u, 1.4 * u, rgba(METAL, 0.55));
  hud(ctx, w, h, 'Package · cross-section', 'Memory beside the compute');
};

// ── 5. wafer — a circle of dies, some lit ──────────────────────────────────
const wafer: Draw = (ctx, w, h, accent, seed) => {
  ink(ctx, w, h);
  const u = Math.min(w, h) / 100, r = rng(seed);
  const R = Math.min(w, h) * 0.4, cx = w / 2, cy = h / 2;
  glow(ctx, cx, cy, R * 1.3, accent, 0.07);
  ctx.strokeStyle = rgba(METAL, 0.7); ctx.lineWidth = Math.max(1, u * 0.14);
  ctx.beginPath(); ctx.arc(cx, cy, R, 0.08, Math.PI * 2 - 0.08); ctx.stroke(); // the notch
  const d = R / 11;
  for (let j = -11; j <= 11; j++) for (let i = -11; i <= 11; i++) {
    const x = cx + i * d, y = cy + j * d;
    if (Math.hypot(Math.max(Math.abs(i), Math.abs(i + 1)) * d, Math.max(Math.abs(j), Math.abs(j + 1)) * d) > R * 0.98) continue;
    const v = r();
    if (v < 0.07) { ctx.fillStyle = rgba(accent, 0.75); ctx.fillRect(x + 1.5, y + 1.5, d - 3, d - 3); }
    else { ctx.strokeStyle = rgba(METAL, v < 0.4 ? 0.36 : 0.18); ctx.lineWidth = 1; ctx.strokeRect(x + 1.5, y + 1.5, d - 3, d - 3); }
  }
  hud(ctx, w, h, 'Wafer · 300 mm', 'Lit: dies running');
};

// ── 6. heatmap — cores under load as agents run ────────────────────────────
const heatmap: Draw = (ctx, w, h, accent, seed) => {
  ink(ctx, w, h);
  const u = Math.min(w, h) / 100;
  const cols = 32, rows = 16, gap = Math.max(2, u * 0.35);
  const cw = (w * 0.84 - gap * (cols - 1)) / cols, chh = (h * 0.62 - gap * (rows - 1)) / rows;
  const x0 = w * 0.08, y0 = h * 0.2;
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    const v = fbm(i * 0.13, j * 0.2, 0.7, seed, 3);
    const t = Math.max(0, Math.min(1, (v - 0.35) / 0.4));
    ctx.fillStyle = t > 0.82 ? rgba(accent, 0.55 + 0.4 * t) : rgba(METAL, 0.04 + 0.4 * t * t);
    ctx.fillRect(x0 + i * (cw + gap), y0 + j * (chh + gap), cw, chh);
  }
  label(ctx, 'Core 0', x0, y0 - 2.4 * u, 1.4 * u, rgba(METAL, 0.55));
  label(ctx, 'Core 511', x0 + w * 0.84, y0 + h * 0.62 + 2.6 * u, 1.4 * u, rgba(METAL, 0.55), 'right');
  hud(ctx, w, h, 'Load · per core', 'Agents running');
};

// ── 7. rack — a front elevation, LED states ────────────────────────────────
const rack: Draw = (ctx, w, h, accent, seed) => {
  ink(ctx, w, h);
  const u = Math.min(w, h) / 100, r = rng(seed);
  const racks = 3, RW = w * 0.2, gapX = w * 0.06, total = racks * RW + (racks - 1) * gapX;
  const RH = h * 0.78, y0 = (h - RH) / 2;
  for (let k = 0; k < racks; k++) {
    const x0 = (w - total) / 2 + k * (RW + gapX);
    ctx.strokeStyle = rgba(METAL, 0.7); ctx.lineWidth = Math.max(1, u * 0.14);
    ctx.strokeRect(x0, y0, RW, RH);
    const units = 20, uh = (RH - u * 2) / units;
    for (let n = 0; n < units; n++) {
      const y = y0 + u + n * uh;
      ctx.strokeStyle = rgba(METAL, 0.28); ctx.lineWidth = 1;
      ctx.strokeRect(x0 + u, y + 1, RW - 2 * u, uh - 2);
      // vents
      ctx.beginPath();
      for (let v = 0; v < 10; v++) { const vx = x0 + RW * 0.22 + v * RW * 0.05; ctx.moveTo(vx, y + uh * 0.3); ctx.lineTo(vx, y + uh * 0.7); }
      ctx.strokeStyle = rgba(METAL, 0.14); ctx.stroke();
      // LEDs
      for (let l = 0; l < 3; l++) {
        const lx = x0 + RW - u * 2.6 - l * u * 1.4, ly = y + uh / 2, v = r();
        ctx.fillStyle = v < 0.12 ? accent : rgba(METAL, v < 0.7 ? 0.5 : 0.15);
        ctx.fillRect(lx - u * 0.35, ly - u * 0.35, u * 0.7, u * 0.7);
      }
    }
    label(ctx, `Rack ${String.fromCharCode(65 + k)}`, x0, y0 - 2 * u, 1.4 * u, rgba(METAL, 0.55));
  }
  hud(ctx, w, h, 'Rack elevation', 'Lit: hosts serving agents');
};

// ── 8. exploded CPU — the layers floating apart ────────────────────────────
const exploded: Draw = (ctx, w, h, accent) => {
  ink(ctx, w, h);
  const u = Math.min(w, h) / 100;
  const cx = w / 2, S = Math.min(w, h) * 0.34;
  // isometric squares: lid, die, substrate, socket
  const iso = (y: number, s: number, stroke: string, fill: string | null, lw = 1) => {
    const pts = [[cx, y - s * 0.5], [cx + s, y], [cx, y + s * 0.5], [cx - s, y]];
    ctx.beginPath(); pts.forEach(([x, yy], i) => (i ? ctx.lineTo(x, yy) : ctx.moveTo(x, yy))); ctx.closePath();
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.stroke();
    return pts;
  };
  const ys = [h * 0.2, h * 0.38, h * 0.56, h * 0.76];
  // guide lines through the corners
  ctx.strokeStyle = rgba(METAL, 0.12); ctx.lineWidth = 1; ctx.setLineDash([u * 0.6, u * 0.6]);
  for (const [dx, dy] of [[0, -0.5], [1, 0], [0, 0.5], [-1, 0]]) { ctx.beginPath(); ctx.moveTo(cx + dx * S, ys[0] + dy * S); ctx.lineTo(cx + dx * S, ys[3] + dy * S); ctx.stroke(); }
  ctx.setLineDash([]);
  iso(ys[3], S, rgba(METAL, 0.45), INK);
  for (let k = 0; k < 12; k++) for (let l = 0; l < 12; l++) {
    const a = -1 + (2 * (k + 0.5)) / 12, b = -1 + (2 * (l + 0.5)) / 12;
    const x = cx + (a - b) * S * 0.45, y = ys[3] + (a + b) * S * 0.225;
    ctx.fillStyle = rgba(METAL, 0.4); ctx.fillRect(x - 1, y - 1, 2, 2);
  }
  iso(ys[2], S * 0.92, rgba(METAL, 0.55), INK);
  glow(ctx, cx, ys[1], S * 0.9, accent, 0.18);
  iso(ys[1], S * 0.42, accent, rgba(accent, 0.14), Math.max(1, u * 0.18));
  iso(ys[0], S * 0.86, rgba(METAL, 0.85), INK, Math.max(1, u * 0.16));
  // the mark engraved on the lid, in iso
  iso(ys[0], S * 0.22, rgba(METAL, 0.9), null, Math.max(1, u * 0.14));
  const names = ['Heat spreader', 'Die', 'Substrate', 'Socket'];
  ys.forEach((y, i) => label(ctx, names[i], cx + S * 1.12, y, 1.4 * u, i === 1 ? accent : rgba(METAL, 0.55)));
  hud(ctx, w, h, 'Exploded · CPU', 'Lid, die, substrate, socket');
};

export const HARDWARE_IMAGES: { id: string; name: string; use: string; draw: Draw }[] = [
  { id: 'die-shot', name: 'Die shot', use: 'Sixty-four cores; one lit is one sandbox.', draw: dieShot },
  { id: 'floorplan', name: 'Floorplan', use: 'Cores around a shared cache ring.', draw: floorplan },
  { id: 'traces', name: 'Traces', use: 'A board routing into the die.', draw: traces },
  { id: 'hbm', name: 'Package', use: 'Memory stacks beside the logic die.', draw: hbm },
  { id: 'wafer', name: 'Wafer', use: 'A field of dies; the lit ones are running.', draw: wafer },
  { id: 'heatmap', name: 'Load', use: 'Cores under load as agents run.', draw: heatmap },
  { id: 'rack', name: 'Racks', use: 'Front elevation, LEDs as live state.', draw: rack },
  { id: 'exploded', name: 'Exploded', use: 'Lid, die, substrate, socket.', draw: exploded },
];

// ── symbols: the mark, as hardware ─────────────────────────────────────────

/** The mark as a chip: the square with pins on four sides. */
export const chipMark: Draw = (ctx, w, h, accent) => {
  ink(ctx, w, h);
  const S = Math.min(w, h) * 0.42, x = (w - S) / 2, y = (h - S) / 2;
  const pins = 7, pl = S * 0.14, pw = S / (pins * 2 + 1);
  ctx.fillStyle = '#e8e8ec';
  for (let i = 0; i < pins; i++) {
    const o = pw * (1 + i * 2);
    ctx.fillRect(x + o, y - pl - S * 0.04, pw, pl); ctx.fillRect(x + o, y + S + S * 0.04, pw, pl);
    ctx.fillRect(x - pl - S * 0.04, y + o, pl, pw); ctx.fillRect(x + S + S * 0.04, y + o, pl, pw);
  }
  mark(ctx, x, y, S, '#e8e8ec');
  ctx.fillStyle = accent;
  const k = S / 6;
  ctx.fillRect(x + (S - k) / 2, y + (S - k) / 2, k, k);
};

/** The mark as a die on a wafer: one lit square among a field of dies. */
export const waferMark: Draw = (ctx, w, h, accent) => {
  ink(ctx, w, h);
  const R = Math.min(w, h) * 0.4, cx = w / 2, cy = h / 2, d = R / 3.2;
  ctx.strokeStyle = 'rgba(232,232,236,.75)'; ctx.lineWidth = Math.max(1, R * 0.02);
  ctx.beginPath(); ctx.arc(cx, cy, R, 0.12, Math.PI * 2 - 0.12); ctx.stroke();
  for (let j = -3; j <= 2; j++) for (let i = -3; i <= 2; i++) {
    const x = cx + i * d + d * 0.08, y = cy + j * d + d * 0.08, s = d * 0.84;
    if (Math.hypot(Math.max(Math.abs(x - cx), Math.abs(x + s - cx)), Math.max(Math.abs(y - cy), Math.abs(y + s - cy))) > R * 0.97) continue;
    if ((i === -1 || i === 0) && (j === -1 || j === 0)) continue;
    ctx.strokeStyle = 'rgba(232,232,236,.35)'; ctx.lineWidth = Math.max(1, R * 0.012); ctx.strokeRect(x, y, s, s);
  }
  const s = d * 1.84, x = cx - d + d * 0.08, y = cy - d + d * 0.08;
  mark(ctx, x, y, s, '#e8e8ec');
};

export const HARDWARE_MARKS: { id: string; name: string; use: string; draw: Draw }[] = [
  { id: 'mark-chip', name: 'Mark · chip', use: 'The square with pins: compute, as a symbol.', draw: chipMark },
  { id: 'mark-wafer', name: 'Mark · wafer', use: 'One die lit among many.', draw: waferMark },
];
