// Element 78 plates. Lab instruments pointed at platinum: an X-ray powder
// ring pattern, an emission spectrum, a hallmarked ingot, a sample tray, a
// specimen jar, and the kit's FCC lattice. Each draws on ink in metal-grey
// with exactly one accent, and the specimen-label cover sits on top.

import { GENERATORS, rng } from '../../_kit/gen';

export type Draw78 = (ctx: CanvasRenderingContext2D, w: number, h: number, accent: string, seed: number) => void;

const INK = '#0c0c0d';
const METAL = '#d4d4da';
const STOCK = '#ebe7dc';
const STOCK_INK = '#1a1916';

function rgba(hex: string, a: number) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

export function fam(v: '--e78-mono' | '--e78-sans' | '--e78-wide', fb: string) {
  const el = document.querySelector('.e78') ?? document.body;
  const f = getComputedStyle(el).getPropertyValue(v).trim();
  return f ? `${f}, ${fb}` : fb;
}

function bg(ctx: CanvasRenderingContext2D, w: number, h: number) {
  ctx.fillStyle = INK;
  ctx.fillRect(0, 0, w, h);
}

function ruler(ctx: CanvasRenderingContext2D, x0: number, x1: number, y: number, n: number, label: (i: number) => string, size: number) {
  const mono = fam('--e78-mono', 'monospace');
  ctx.strokeStyle = rgba(METAL, 0.55);
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x0, y + 0.5); ctx.lineTo(x1, y + 0.5);
  for (let i = 0; i <= n * 5; i++) {
    const x = Math.round(x0 + ((x1 - x0) * i) / (n * 5)) + 0.5;
    const big = i % 5 === 0;
    ctx.moveTo(x, y); ctx.lineTo(x, y + (big ? size * 0.8 : size * 0.4));
  }
  ctx.stroke();
  ctx.font = `400 ${size}px ${mono}`;
  ctx.fillStyle = rgba(METAL, 0.7);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (let i = 0; i <= n; i++) ctx.fillText(label(i), x0 + ((x1 - x0) * i) / n, y + size * 1.2);
}

// ── X-ray powder diffraction: Debye–Scherrer rings of an FCC metal ─────────
// FCC allows reflections whose Miller indices are all odd or all even:
// (111) (200) (220) (311) (222) (400) … ring radius ∝ √(h²+k²+l²).
const FCC_RINGS: [string, number, number][] = [
  ['111', 3, 1], ['200', 4, 0.55], ['220', 8, 0.38], ['311', 11, 0.42], ['222', 12, 0.18], ['400', 16, 0.1], ['331', 19, 0.2],
];

export const powder: Draw78 = (ctx, w, h, accent, seed) => {
  bg(ctx, w, h);
  const r = rng(seed);
  const cx = w * 0.5, cy = h * 0.5, R = Math.max(w, h) * 0.12;
  for (const [hkl, s, I] of FCC_RINGS) {
    const rad = R * Math.sqrt(s);
    const strong = hkl === '111';
    const dots = Math.round(rad * 9 * (0.4 + I));
    for (let i = 0; i < dots; i++) {
      const th = r() * Math.PI * 2;
      const jit = (r() + r() - 1) * R * 0.035;
      ctx.fillStyle = strong ? rgba(accent, 0.35 + r() * 0.65) : rgba(METAL, (0.15 + r() * 0.6) * (0.5 + I));
      const sz = r() < 0.1 ? 2 : 1.2;
      ctx.fillRect(cx + Math.cos(th) * (rad + jit), cy + Math.sin(th) * (rad + jit), sz, sz);
    }
  }
  // background fluorescence + beam stop
  for (let i = 0; i < w * h * 0.004; i++) { ctx.fillStyle = rgba(METAL, r() * 0.18); ctx.fillRect(r() * w, r() * h, 1, 1); }
  ctx.fillStyle = INK;
  ctx.beginPath(); ctx.arc(cx, cy, R * 0.5, 0, Math.PI * 2); ctx.fill();
  ctx.fillRect(cx - R * 0.08, cy, R * 0.16, h);
  ctx.strokeStyle = rgba(METAL, 0.5); ctx.lineWidth = 1;
  ctx.beginPath(); ctx.arc(cx, cy, R * 0.5, 0, Math.PI * 2); ctx.stroke();
  // index labels along one radius
  const mono = fam('--e78-mono', 'monospace');
  const fs = Math.max(9, Math.min(w, h) * 0.022);
  ctx.font = `400 ${fs}px ${mono}`;
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  for (const [hkl, s] of FCC_RINGS.slice(0, 4)) {
    const rad = R * Math.sqrt(s);
    const a = -0.62;
    ctx.fillStyle = hkl === '111' ? accent : rgba(METAL, 0.8);
    ctx.fillText(`(${hkl})`, cx + Math.cos(a) * rad + 6, cy + Math.sin(a) * rad);
  }
};

// ── emission spectrum: lines in a band, intensity trace above, nm ruler ─────
export const spectrum: Draw78 = (ctx, w, h, accent, seed) => {
  bg(ctx, w, h);
  const r = rng(seed);
  const x0 = w * 0.08, x1 = w * 0.92, band = h * 0.16, by = h * 0.5 - band / 2;
  const lines: [number, number][] = [];
  for (let i = 0; i < 46; i++) lines.push([r(), Math.pow(r(), 3)]);
  lines.sort((a, b) => b[1] - a[1]);
  const top = lines.slice(0, 3);
  // trace
  ctx.beginPath();
  const base = by - h * 0.05;
  ctx.moveTo(x0, base);
  for (let x = x0; x <= x1; x += 1) {
    const u = (x - x0) / (x1 - x0);
    let v = 0;
    for (const [p, I] of lines) v += I * Math.exp(-Math.pow((u - p) / 0.0025, 2));
    ctx.lineTo(x, base - Math.min(1, v) * h * 0.26);
  }
  ctx.strokeStyle = rgba(METAL, 0.85); ctx.lineWidth = 1; ctx.stroke();
  // band
  ctx.fillStyle = '#050506';
  ctx.fillRect(x0, by, x1 - x0, band);
  for (const [p, I] of lines) {
    const x = x0 + p * (x1 - x0);
    const hot = top.some((t) => t[0] === p);
    ctx.fillStyle = hot ? accent : rgba(METAL, 0.2 + I * 0.8);
    ctx.fillRect(x, by, hot ? 2.5 : 1.2, band);
  }
  ctx.strokeStyle = rgba(METAL, 0.4);
  ctx.strokeRect(x0 + 0.5, by + 0.5, x1 - x0, band);
  ruler(ctx, x0, x1, by + band + h * 0.06, 5, (i) => `${200 + i * 100}`, Math.min(13, Math.max(9, h * 0.028)));
  const mono = fam('--e78-mono', 'monospace');
  ctx.font = `400 ${Math.min(13, Math.max(9, h * 0.028))}px ${mono}`;
  ctx.textAlign = 'right'; ctx.fillStyle = rgba(METAL, 0.6);
  ctx.fillText('λ / nm · schematic', x1, by + band + h * 0.2);
};

// ── hallmarked ingot ────────────────────────────────────────────────────────
export const ingot: Draw78 = (ctx, w, h, accent, seed) => {
  bg(ctx, w, h);
  const r = rng(seed);
  const iw = w * 0.74, ih = Math.min(h * 0.46, iw * 0.42), x = (w - iw) / 2, y = (h - ih) / 2;
  const bevel = ih * 0.12;
  // body: brushed metal
  const g = ctx.createLinearGradient(0, y, 0, y + ih);
  g.addColorStop(0, '#e8e8ec'); g.addColorStop(0.45, '#9c9ca3'); g.addColorStop(0.55, '#b9b9bf'); g.addColorStop(1, '#5a5a60');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.moveTo(x + bevel, y); ctx.lineTo(x + iw - bevel, y); ctx.lineTo(x + iw, y + ih); ctx.lineTo(x, y + ih); ctx.closePath();
  ctx.fill();
  for (let i = 0; i < ih * 3; i++) {
    const yy = y + r() * ih;
    ctx.fillStyle = `rgba(255,255,255,${r() * 0.12})`;
    ctx.fillRect(x + r() * iw * 0.2, yy, iw * (0.3 + r() * 0.6), 1);
  }
  // top face
  ctx.fillStyle = 'rgba(255,255,255,0.18)';
  ctx.beginPath(); ctx.moveTo(x + bevel, y); ctx.lineTo(x + iw - bevel, y); ctx.lineTo(x + iw - bevel * 1.6, y + bevel * 0.8); ctx.lineTo(x + bevel * 1.6, y + bevel * 0.8); ctx.closePath(); ctx.fill();
  // stamps: debossed cartouches
  const wide = fam('--e78-wide', 'sans-serif'), mono = fam('--e78-mono', 'monospace');
  const sh = ih * 0.3, sy = y + ih * 0.42;
  const stamps: [string, number, boolean?][] = [['■', sh, true], ['Pt', sh * 1.3], ['78', sh * 1.3], ['195.084', sh * 2.6]];
  let sx = x + iw * 0.12;
  for (const [txt, sw, isMark] of stamps) {
    ctx.strokeStyle = 'rgba(0,0,0,0.55)'; ctx.lineWidth = 2;
    ctx.strokeRect(sx, sy, sw, sh);
    ctx.strokeStyle = 'rgba(255,255,255,0.35)'; ctx.lineWidth = 1;
    ctx.strokeRect(sx + 1.5, sy + 1.5, sw, sh);
    if (isMark) {
      const m = sh * 0.56, mx = sx + (sw - m) / 2, my = sy + (sh - m) / 2;
      ctx.fillStyle = 'rgba(30,30,34,0.85)'; ctx.fillRect(mx, my, m, m);
      ctx.fillStyle = '#a5a5ab'; ctx.fillRect(mx + (m * 5) / 12, my + (m * 5) / 12, m / 6, m / 6);
    } else {
      ctx.font = `300 ${sh * 0.5}px ${txt.length > 3 ? mono : wide}`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(255,255,255,0.4)'; ctx.fillText(txt, sx + sw / 2 + 1, sy + sh / 2 + 1);
      ctx.fillStyle = 'rgba(25,25,28,0.85)'; ctx.fillText(txt, sx + sw / 2, sy + sh / 2);
    }
    sx += sw + sh * 0.25;
  }
  // assay tag in accent
  ctx.fillStyle = accent;
  ctx.fillRect(x + iw * 0.12, y + ih * 0.8, iw * 0.08, 3);
  // shadow
  const sg = ctx.createLinearGradient(0, y + ih, 0, y + ih + ih * 0.3);
  sg.addColorStop(0, 'rgba(0,0,0,0.6)'); sg.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = sg; ctx.fillRect(x, y + ih, iw, ih * 0.3);
};

// ── sample tray: a fleet as wells, A1–D8 ────────────────────────────────────
export const tray: Draw78 = (ctx, w, h, accent, seed) => {
  bg(ctx, w, h);
  const r = rng(seed);
  const cols = 8, rows = 5;
  const cell = Math.min((w * 0.8) / cols, (h * 0.72) / rows);
  const ox = (w - cell * cols) / 2, oy = (h - cell * rows) / 2 + cell * 0.2;
  const mono = fam('--e78-mono', 'monospace');
  ctx.font = `400 ${cell * 0.18}px ${mono}`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.strokeStyle = rgba(METAL, 0.35); ctx.lineWidth = 1;
  ctx.strokeRect(ox - cell * 0.35, oy - cell * 0.55, cell * cols + cell * 0.7, cell * rows + cell * 0.9);
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    const cx = ox + i * cell + cell / 2, cy = oy + j * cell + cell / 2, rad = cell * 0.36;
    const v = r();
    ctx.beginPath(); ctx.arc(cx, cy, rad, 0, Math.PI * 2);
    ctx.strokeStyle = rgba(METAL, 0.6); ctx.stroke();
    if (v > 0.72) { ctx.fillStyle = accent; ctx.beginPath(); ctx.arc(cx, cy, rad * 0.62, 0, Math.PI * 2); ctx.fill(); }
    else if (v > 0.3) { ctx.fillStyle = rgba(METAL, 0.2 + v * 0.5); ctx.beginPath(); ctx.arc(cx, cy, rad * 0.62 * v, 0, Math.PI * 2); ctx.fill(); }
    if (j === 0) { ctx.fillStyle = rgba(METAL, 0.6); ctx.fillText(String(i + 1), cx, oy - cell * 0.32); }
    if (i === 0) { ctx.fillStyle = rgba(METAL, 0.6); ctx.fillText('ABCDE'[j], ox - cell * 0.18, cy); }
  }
};

// ── specimen jar with a crystal cluster inside ──────────────────────────────
export const jar: Draw78 = (ctx, w, h, accent, seed) => {
  bg(ctx, w, h);
  const r = rng(seed);
  const jh = h * 0.72, jw = jh * 0.56, x = w / 2 - jw / 2, y = h * 0.16;
  ctx.strokeStyle = rgba(METAL, 0.85); ctx.lineWidth = 1.2;
  // lid
  ctx.strokeRect(x + jw * 0.06, y - jh * 0.08, jw * 0.88, jh * 0.08);
  for (let i = 1; i < 10; i++) { const xx = x + jw * 0.06 + (jw * 0.88 * i) / 10; ctx.beginPath(); ctx.moveTo(xx, y - jh * 0.08); ctx.lineTo(xx, y); ctx.stroke(); }
  // body
  ctx.beginPath();
  ctx.moveTo(x, y + jh * 0.04); ctx.lineTo(x, y + jh - jw * 0.12); ctx.quadraticCurveTo(x, y + jh, x + jw * 0.12, y + jh);
  ctx.lineTo(x + jw * 0.88, y + jh); ctx.quadraticCurveTo(x + jw, y + jh, x + jw, y + jh - jw * 0.12); ctx.lineTo(x + jw, y + jh * 0.04);
  ctx.moveTo(x, y + jh * 0.04); ctx.lineTo(x + jw * 0.06, y); ctx.moveTo(x + jw, y + jh * 0.04); ctx.lineTo(x + jw * 0.94, y);
  ctx.stroke();
  // glass highlight
  ctx.strokeStyle = rgba(METAL, 0.25);
  ctx.beginPath(); ctx.moveTo(x + jw * 0.1, y + jh * 0.12); ctx.lineTo(x + jw * 0.1, y + jh * 0.55); ctx.stroke();
  // crystals: little isometric cubes stacked at the bottom
  const s = jw * 0.11;
  const iso = (cx: number, cy: number, k: number, hot: boolean) => {
    const top = [[cx, cy - k], [cx + k * 0.87, cy - k * 0.5], [cx, cy], [cx - k * 0.87, cy - k * 0.5]];
    const left = [[cx - k * 0.87, cy - k * 0.5], [cx, cy], [cx, cy + k], [cx - k * 0.87, cy + k * 0.5]];
    const right = [[cx + k * 0.87, cy - k * 0.5], [cx, cy], [cx, cy + k], [cx + k * 0.87, cy + k * 0.5]];
    for (const [f, a] of [[left, 0.35], [right, 0.2], [top, 0.6]] as const) {
      ctx.beginPath(); f.forEach(([px, py], i) => (i ? ctx.lineTo(px, py) : ctx.moveTo(px, py))); ctx.closePath();
      ctx.fillStyle = hot ? rgba(accent, a + 0.3) : rgba(METAL, a); ctx.fill();
      ctx.strokeStyle = rgba(METAL, 0.8); ctx.lineWidth = 0.8; ctx.stroke();
    }
  };
  const base = y + jh - s * 1.4;
  const cubes: [number, number, number][] = [];
  for (let i = 0; i < 16; i++) cubes.push([x + jw * (0.22 + r() * 0.56), base - Math.pow(r(), 2) * jh * 0.32, s * (0.55 + r() * 0.6)]);
  cubes.sort((a, b) => a[1] - b[1]).forEach(([cx, cy, k], i) => iso(cx, cy, k, i === 9));
  // paper label on the jar
  const lw = jw * 0.7, lh = jh * 0.2, lx = x + (jw - lw) / 2, ly = y + jh * 0.18;
  ctx.fillStyle = STOCK; ctx.fillRect(lx, ly, lw, lh);
  ctx.fillStyle = accent; ctx.fillRect(lx, ly, lw, lh * 0.1);
  const mono = fam('--e78-mono', 'monospace'), wide = fam('--e78-wide', 'sans-serif');
  ctx.fillStyle = STOCK_INK; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
  ctx.font = `300 ${lh * 0.34}px ${wide}`; ctx.fillText('Pt', lx + lw * 0.07, ly + lh * 0.62);
  ctx.font = `400 ${lh * 0.13}px ${mono}`; ctx.fillText('NO. 78 · FCC', lx + lw * 0.4, ly + lh * 0.48);
  ctx.fillText('195.084 u', lx + lw * 0.4, ly + lh * 0.68);
  ctx.fillText('SANDBOX GRADE', lx + lw * 0.07, ly + lh * 0.88);
};

export const lattice: Draw78 = (ctx, w, h, accent, seed) => GENERATORS.lattice.draw({ ctx, w, h, seed, t: 3.2, accent });

export type PlateId = 'powder' | 'spectrum' | 'ingot' | 'tray' | 'jar' | 'lattice';
export const BY_ID: Record<PlateId, Draw78> = { powder, spectrum, ingot, tray, jar, lattice };
/** Server components pass a plate by id; client code may pass the function. */
export const resolve = (d: Draw78 | PlateId): Draw78 => (typeof d === 'string' ? BY_ID[d] : d);

export const PLATES: { id: string; name: string; caption: string; draw: Draw78; accent: string }[] = [
  { id: 'powder', name: 'Powder ring', caption: 'X-ray diffraction of an FCC metal: (111), (200), (220), (311). The rings are the real FCC series.', draw: powder, accent: '#ff4f2e' },
  { id: 'spectrum', name: 'Emission', caption: 'A spectral band and its intensity trace. Schematic, never claimed as measured.', draw: spectrum, accent: '#3157ff' },
  { id: 'ingot', name: 'Ingot', caption: 'Brushed bar, debossed with the mark, Pt, 78, 195.084: the hallmark set.', draw: ingot, accent: '#c6f432' },
  { id: 'tray', name: 'Sample tray', caption: 'A fleet drawn as wells. Filled wells are running sandboxes.', draw: tray, accent: '#c6f432' },
  { id: 'jar', name: 'Specimen jar', caption: 'Crystals under glass, labelled on label stock.', draw: jar, accent: '#ff4f2e' },
  { id: 'lattice', name: 'Unit cell', caption: 'Face-centred cubic, a = 3.92 Å. Lit cells: sandboxes running.', draw: lattice, accent: '#3157ff' },
];

// ── the cover: a plate with a specimen label pinned bottom-left ─────────────
export type Cover78 = { plate: Draw78; accent: string; seed: number; title: string; cat: string; tag: string; date: string };

export function drawCover78(ctx: CanvasRenderingContext2D, w: number, h: number, c: Cover78) {
  c.plate(ctx, w, h, c.accent, c.seed);
  const u = w / 100;
  const mono = fam('--e78-mono', 'monospace'), sans = fam('--e78-sans', 'sans-serif'), wide = fam('--e78-wide', 'sans-serif');
  const lw = Math.min(w * 0.5, 44 * u), lx = 4 * u;
  const p = lw * 0.06, fs = lw * 0.062, lineH = lw * 0.075;
  // wrap the title first so the label grows to fit it (max three lines)
  ctx.font = `400 ${fs}px ${sans}`;
  const lines: string[] = [];
  let line = '';
  for (const wd of c.title.split(' ')) {
    const test = line ? `${line} ${wd}` : wd;
    if (ctx.measureText(test).width > lw - p * 2 - lw * 0.02 && line) { lines.push(line); line = wd; } else line = test;
  }
  lines.push(line);
  if (lines.length > 3) { lines.length = 3; lines[2] = lines[2].replace(/\s*\S*$/, ' …'); }
  const lh = p + lw * 0.13 + (lines.length - 1) * lineH + p * 2.6;
  const ly = h - lh - 4 * u;
  ctx.fillStyle = 'rgba(0,0,0,0.45)'; ctx.fillRect(lx + 0.6 * u, ly + 0.6 * u, lw, lh);
  ctx.fillStyle = STOCK; ctx.fillRect(lx, ly, lw, lh);
  ctx.fillStyle = c.accent; ctx.fillRect(lx, ly, lw * 0.025, lh);
  ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#6b675d';
  ctx.font = `500 ${lw * 0.032}px ${mono}`;
  ctx.fillText(c.cat, lx + p, ly + p + lw * 0.02);
  ctx.textAlign = 'right';
  ctx.fillText(c.date, lx + lw - p, ly + p + lw * 0.02);
  ctx.textAlign = 'left';
  ctx.fillStyle = STOCK_INK;
  ctx.font = `400 ${fs}px ${sans}`;
  lines.forEach((l, i) => ctx.fillText(l, lx + p, ly + p + lw * 0.13 + i * lineH));
  ctx.strokeStyle = '#c9c3b3'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(lx + p, ly + lh - p * 1.6); ctx.lineTo(lx + lw - p, ly + lh - p * 1.6); ctx.stroke();
  ctx.fillStyle = '#6b675d';
  ctx.font = `500 ${lw * 0.03}px ${mono}`;
  ctx.fillText(c.tag.toUpperCase(), lx + p, ly + lh - p * 0.7);
  ctx.textAlign = 'right'; ctx.fillStyle = STOCK_INK;
  ctx.font = `300 ${lw * 0.05}px ${wide}`;
  ctx.fillText('PLATINUM', lx + lw - p, ly + lh - p * 0.6);
  // corner registration ticks on the plate
  ctx.strokeStyle = 'rgba(212,212,218,0.7)'; ctx.lineWidth = 1;
  const m = 3 * u, L = 2 * u;
  ctx.beginPath();
  for (const [x, yy, dx, dy] of [[m, m, 1, 1], [w - m, m, -1, 1], [w - m, h - m, -1, -1]]) { ctx.moveTo(x, yy + dy * L); ctx.lineTo(x, yy); ctx.lineTo(x + dx * L, yy); }
  ctx.stroke();
  ctx.font = `500 ${1.4 * u}px ${mono}`; ctx.textAlign = 'right'; ctx.textBaseline = 'top'; ctx.fillStyle = 'rgba(212,212,218,0.7)';
  ctx.fillText(`ELEMENT 78 · ${c.cat}`, w - m - 0.6 * u, m + 0.8 * u);
}
