// The Volumes banner: one volume, quiet and luminous, with the fleet around it.
//
// The volume is the face-centred mark, lit cobalt, blooming into a soft halo
// of grain. Sandboxes are a sparse field of tiny hairline squares that fade
// with distance. "Always in sync" is a slow wash of light that expands from
// the volume across the field: no drawn rings, just cells brightening as it
// passes. Now and then a faint point drifts inward: a commit landing.
//
// Geometry and grain are precomputed per size; each frame is stateless in t,
// so a still frame (reduced motion) is just t = 4.

type Cell = { x: number; y: number; d: number; s: number; a: number };
type Geo = { w: number; h: number; cx: number; cy: number; m: number; reach: number; cells: Cell[]; grain: Float32Array };

const INK = '#0a0a0c', LINE = '232,232,236';
const WAVE_T = 7; // seconds for the sync wash to cross the field
const COMMIT_T = 5; // seconds for a commit to drift into the volume

function rgba(hex: string, a: number) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
function hash(i: number) { let x = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b); x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35); return ((x ^ (x >>> 16)) >>> 0) / 4294967296; }
const ease = (v: number) => (v <= 0 ? 0 : v >= 1 ? 1 : v * v * (3 - 2 * v));

let cache: Geo | null = null;

function geometry(w: number, h: number): Geo {
  if (cache && cache.w === w && cache.h === h) return cache;
  const narrow = w < 640;
  const cx = narrow ? w * 0.5 : w * 0.7, cy = h * 0.5;
  const m = Math.max(22, Math.round(h * (narrow ? 0.12 : 0.11)));
  const reach = Math.hypot(Math.max(cx, w - cx), Math.max(cy, h - cy));

  // a sparse, jittered lattice; most points are left empty
  const step = Math.max(16, Math.round(h / (narrow ? 9 : 11)));
  const cells: Cell[] = [];
  let k = 0;
  for (let y = step / 2; y < h; y += step) for (let x = step / 2; x < w; x += step) {
    k++;
    if (hash(k) > 0.42) continue;
    const jx = x + (hash(k * 7 + 1) - 0.5) * step * 0.5, jy = y + (hash(k * 7 + 2) - 0.5) * step * 0.5;
    const d = Math.hypot(jx - cx, jy - cy);
    if (d < m * 2.2) continue; // keep clear air around the volume
    const fall = 1 - Math.min(1, d / reach);
    // fade the field out toward the copy on the left (desktop)
    const side = narrow ? 1 : ease((jx - w * 0.38) / (w * 0.22));
    if (side <= 0.02) continue;
    cells.push({ x: jx, y: jy, d, s: Math.max(2, step * (0.1 + 0.14 * fall)), a: (0.06 + 0.3 * fall * fall) * side });
  }

  // grain halo: dense near the volume, thinning out (gaussian-ish radius)
  const N = narrow ? 3200 : 7000;
  const grain = new Float32Array(N * 3);
  for (let i = 0; i < N; i++) {
    const r = Math.pow(Math.abs(hash(i * 3 + 11) + hash(i * 3 + 12) + hash(i * 3 + 13) - 1.5) / 1.5, 1.6) * reach * 0.62;
    const th = hash(i * 5 + 17) * Math.PI * 2;
    grain[i * 3] = cx + Math.cos(th) * r * 1.25;
    grain[i * 3 + 1] = cy + Math.sin(th) * r * 0.85;
    grain[i * 3 + 2] = Math.max(0, 1 - r / (reach * 0.62));
  }

  cache = { w, h, cx, cy, m, reach, cells, grain };
  return cache;
}

export function drawVolumes(c: CanvasRenderingContext2D, w: number, h: number, t: number, light: string, mono: string) {
  const g = geometry(w, h);
  const { cx, cy, m, reach } = g;
  c.fillStyle = INK; c.fillRect(0, 0, w, h);

  // volumetric halo: a soft radial glow, then grain on top
  const halo = c.createRadialGradient(cx, cy, 0, cx, cy, reach * 0.55);
  halo.addColorStop(0, rgba(light, 0.28));
  halo.addColorStop(0.25, rgba(light, 0.1));
  halo.addColorStop(1, rgba(light, 0));
  c.fillStyle = halo; c.fillRect(0, 0, w, h);
  for (let i = 0; i < g.grain.length; i += 3) {
    const a = g.grain[i + 2];
    c.fillStyle = rgba(light, 0.12 + 0.55 * a * a);
    c.fillRect(g.grain[i], g.grain[i + 1], 1, 1);
  }

  // the sync wash: a soft band of light expanding from the volume
  const front = ((t % WAVE_T) / WAVE_T) * reach * 1.15;
  const band = reach * 0.09;
  c.lineWidth = 1;
  for (const cell of g.cells) {
    const lit = Math.exp(-Math.pow((cell.d - front) / band, 2));
    const half = cell.s / 2;
    c.strokeStyle = lit > 0.08 ? rgba(light, Math.min(1, cell.a * 1.8 + 0.5 * lit)) : `rgba(${LINE},${cell.a})`;
    c.strokeRect(Math.round(cell.x - half) + 0.5, Math.round(cell.y - half) + 0.5, Math.round(cell.s), Math.round(cell.s));
    if (lit > 0.4) {
      c.fillStyle = rgba(light, 0.35 * lit * cell.a * 3);
      c.fillRect(Math.round(cell.x - half) + 1, Math.round(cell.y - half) + 1, Math.round(cell.s) - 1, Math.round(cell.s) - 1);
    }
  }

  // a rare commit: one faint point drifting into the volume
  for (let n = 0; n < 2; n++) {
    const cyc = Math.floor((t + n * COMMIT_T * 0.5) / COMMIT_T);
    const u = ((t + n * COMMIT_T * 0.5) % COMMIT_T) / COMMIT_T;
    const src = g.cells[Math.floor(hash(cyc * 31 + n) * g.cells.length)];
    if (!src) continue;
    const k = ease(u);
    const px = src.x + (cx - src.x) * k, py = src.y + (cy - src.y) * k;
    const a = Math.sin(Math.PI * u) * 0.9;
    c.fillStyle = rgba(light, a);
    c.beginPath(); c.arc(px, py, 1.6, 0, Math.PI * 2); c.fill();
  }

  // the volume: the plain square mark, lit, with a slow breathing bloom
  const breathe = 0.85 + 0.15 * Math.sin(t * 0.9);
  const x0 = Math.round(cx - m / 2), y0 = Math.round(cy - m / 2);
  const bloom = c.createRadialGradient(cx, cy, m * 0.4, cx, cy, m * 4.5);
  bloom.addColorStop(0, rgba(light, 0.55 * breathe));
  bloom.addColorStop(0.35, rgba(light, 0.14 * breathe));
  bloom.addColorStop(1, rgba(light, 0));
  c.fillStyle = bloom; c.fillRect(cx - m * 5, cy - m * 5, m * 10, m * 10);
  c.save();
  c.shadowColor = light; c.shadowBlur = m * 1.8 * breathe;
  c.fillStyle = rgba(light, 0.95);
  c.fillRect(x0, y0, m, m);
  c.restore();
  c.fillStyle = 'rgba(244,244,247,0.9)';
  c.fillRect(x0 + 2, y0 + 2, m - 4, m - 4);
  c.fillStyle = rgba(light, 1);
  c.fillRect(x0 + 3, y0 + 3, m - 6, m - 6);

  c.font = `400 ${Math.max(10, Math.round(m * 0.3))}px ${mono.trim() || 'ui-monospace'}, ui-monospace, monospace`;
  c.textAlign = 'center';
  c.fillStyle = `rgba(${LINE},0.45)`;
  c.fillText('data', cx, cy + m * 1.4);
}
