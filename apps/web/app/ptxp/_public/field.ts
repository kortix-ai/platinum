// The PTXP brand field, the browser's copy of the CLI's (ptxp-ui
// src/brand.rs): a cloud of silver particles drifts right of the mark; for
// the first CONDENSE frames particles leave it and condense into the mark
// cell by cell over a faint ghost of the letters. Then the field is calm: the
// cloud breathes, motes drift into the mark, a pulse runs along the horizon
// and a glint sweeps the metal.
//
// A frame is a pure function of (frame, width, band): integer hashes and the
// same f32 formulas (Math.fround at every step), no clock, no RNG. With the
// default band (6 rows, the 36×4 mark at column 3, row 1) it is the CLI's
// band cell for cell; the page passes a taller band and a scaled mark, and
// every constant tied to the band's height or the mark's width scales with it.

export const MARK = [
  '██▀▀▀▀▄  ▀▀▀██▀▀▀  ▀█▄  ▄█▀  ██▀▀▀▀▄',
  '██▄▄▄▄▀     ██       ▀██▀    ██▄▄▄▄▀',
  '██          ██       ▄██▄    ██     ',
  '██          ██     ▄█▀  ▀█▄  ██     ',
];
export const BAND_H = MARK.length + 2;
export const INDENT = 3;
/** One tick of the field, as in the CLI. */
export const TICK_MS = 120;
/** Frames until every particle has landed (~1.1 s). */
export const CONDENSE = 9;

/** What a cell is, which picks its ink (brand.rs `Layer`). */
export const Layer = { Empty: 0, Dust: 1, Cloud: 2, Ghost: 3, Horizon: 4, Trace: 5, Spark: 6, Mark: 7 } as const;
export type Layer = (typeof Layer)[keyof typeof Layer];

export interface Band {
  /** Rows of the band (CLI: 6). */
  h: number;
  /** Columns left of the mark. */
  indent: number;
  /** The mark's top row. */
  top: number;
  mark: readonly string[];
}

export const CLI_BAND: Band = { h: BAND_H, indent: INDENT, top: 1, mark: MARK };

export interface Frame {
  w: number;
  h: number;
  ch: string[];
  layer: Uint8Array;
}

// ── f32 arithmetic, as the CLI computes it ─────────────────────────────────
const F = Math.fround;
const add = (a: number, b: number) => F(a + b);
const sub = (a: number, b: number) => F(a - b);
const mul = (a: number, b: number) => F(a * b);
const div = (a: number, b: number) => F(a / b);
const sin = (a: number) => F(Math.sin(a));
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
// Rust's f32::round: half away from zero
const round = (v: number) => (v < 0 ? -Math.round(-v) : Math.round(v));

// ── deterministic noise ────────────────────────────────────────────────────
/** lowbias32: a full-avalanche integer hash. */
function hash(x: number): number {
  x >>>= 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}
function h3(a: number, b: number, c: number): number {
  return hash(Math.imul(a, 0x9e3779b1) ^ hash(Math.imul(b, 0x85ebca77) ^ hash((c + 0xc2b2ae3d) >>> 0)));
}
const unit = (h: number) => div(F(h), 4294967296);
function smooth(t: number): number {
  t = clamp(t, 0, 1);
  return mul(mul(t, t), sub(3, mul(2, t)));
}
const lerp = (a: number, b: number, t: number) => add(a, mul(sub(b, a), t));

// ── the cloud ──────────────────────────────────────────────────────────────
const markW = (b: Band) => Array.from(b.mark[0] ?? '').length;
/** Where the cloud begins: right of the mark, at half the band at least. */
const cloudX0 = (w: number, b: Band) => Math.max(b.indent + markW(b) + 4, Math.trunc((w * 50) / 100));

interface Puff { cx: number; cy: number; rx: number; ry: number }

// The cloud's tuning, kept apart from the algorithm because brand.rs tunes
// it: (x along the cloud, row of the centre on the 6-row band, radius as a
// share of the span) per puff, a bank rising from the lower right toward the
// mark; the matter it keeps; the density cut-offs for •, · and haze.
export const CLOUD = {
  puffs: [[0.10, 4.6, 0.12], [0.30, 3.6, 0.17], [0.52, 2.9, 0.19], [0.74, 3.4, 0.17], [0.93, 2.2, 0.13]] as const,
  settled: 0.8,
  shed: 0.2,
  dense: 0.66,
  thin: 0.4,
  haze: 0.2,
  hazeN: 0.22,
};
const AT = CLOUD.puffs.map(([a, b, c]) => [F(a), F(b), F(c)] as const);
const K = { c009: F(0.09), c011: F(0.11), c17: F(1.7), c22: F(2.2), c008: F(0.08), c13: F(1.3), c045: F(0.45), c0065: F(0.065), c21: F(2.1), c23: F(2.3) };

/** Four puffs that breathe and sway in place (y scaled to the band). */
function puffs(frame: number, w: number, b: Band): Puff[] {
  const x0 = F(cloudX0(w, b));
  const span = Math.max(sub(F(w), x0), 0);
  const ys = F(b.h / BAND_H);
  const f = F(frame);
  return AT.map(([px, py, pr], i) => {
    const k = F(i);
    const breathe = add(1, mul(K.c009, sin(add(mul(f, K.c011), mul(k, K.c17)))));
    const rx = Math.max(mul(mul(span, pr), breathe), F(2.5));
    return {
      cx: add(add(x0, mul(span, px)), mul(K.c22, sin(add(mul(f, K.c008), mul(k, K.c13))))),
      cy: mul(add(py, mul(K.c045, sin(add(mul(f, K.c0065), mul(k, K.c21))))), ys),
      rx,
      // cells are about twice as tall as wide
      ry: Math.max(div(rx, K.c23), mul(F(1.3), ys)),
    };
  });
}

function density(ps: Puff[], x: number, y: number): number {
  let best = 0;
  for (const p of ps) {
    const dx = div(sub(x, p.cx), p.rx);
    const dy = div(sub(y, p.cy), p.ry);
    best = Math.max(best, sub(1, F(Math.sqrt(add(mul(dx, dx), mul(dy, dy))))));
  }
  return best;
}

// ── the particles ──────────────────────────────────────────────────────────
interface Particle { dx: number; dy: number; sx: number; sy: number; start: number; arrive: number; ch: string }

const PCACHE = new Map<string, Particle[]>();

/** One particle per letter cell; the right-hand letters land first. */
function particles(w: number, b: Band): Particle[] {
  const key = `${w}:${b.h}:${b.indent}:${b.top}:${b.mark.length}`;
  const hit = PCACHE.get(key);
  if (hit) return hit;
  const cloud = puffs(0, w, b);
  const hasCloud = w > cloudX0(w, b) + 3;
  const MW = markW(b);
  const out: Particle[] = [];
  let i = 0;
  b.mark.forEach((row, y) => {
    Array.from(row).forEach((ch, x) => {
      if (ch === ' ') return;
      const h = hash(Math.imul(i, 0x2545f491) ^ 0x51);
      i += 1;
      const lane = Math.trunc(((MW - 1 - x) * 4) / MW);
      const arrive = Math.min(2 + lane + (h % 3), CONDENSE - 1);
      const travel = 2 + ((h >>> 8) % 3);
      let sx: number;
      let sy: number;
      if (hasCloud) {
        const p = cloud[(h >>> 4) % cloud.length];
        sx = add(p.cx, mul(mul(sub(unit(hash(h ^ 0xa1)), 0.5), p.rx), F(1.2)));
        sy = add(p.cy, mul(mul(sub(unit(hash(h ^ 0xb2)), 0.5), p.ry), F(1.6)));
        sx = Math.min(sx, w - 1);
        sy = clamp(sy, 0, b.h - 1);
      } else {
        sx = Math.max(0, w - (1 + ((h >>> 12) % 5)));
        sy = (h >>> 20) % b.h;
      }
      out.push({ dx: b.indent + x, dy: b.top + y, sx, sy, start: Math.max(0, arrive - travel), arrive, ch });
    });
  });
  PCACHE.set(key, out);
  return out;
}

// ── the canvas ─────────────────────────────────────────────────────────────

/**
 * Frame `frame` of the field, `w` × `band.h` cells. `still` is the frozen
 * field: the cloud as at `frame`, the mark whole, nothing in motion.
 */
export function field(frame: number, w: number, band: Band = CLI_BAND, still = false): Frame {
  const H = band.h;
  const MW = markW(band);
  const MH = band.mark.length;
  const n = w * H;
  const ch: string[] = new Array(n).fill(' ');
  const layer = new Uint8Array(n);
  const pri = new Uint8Array(n);
  const put = (x: number, y: number, c: string, l: Layer, p: number) => {
    if (x < 0 || y < 0 || y >= H || x >= w) return;
    const k = y * w + x;
    if (pri[k] <= p) { ch[k] = c; layer[k] = l; pri[k] = p; }
  };
  const inMark = (x: number, y: number) => x >= band.indent && x < band.indent + MW && y >= band.top && y < band.top + MH;
  if (w === 0) return { w, h: H, ch, layer };
  const f = frame;
  const settled = still || f >= CONDENSE;

  // haze: sparse twinkling dots everywhere but the letters
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < w; x++) {
      if (!inMark(x, y) && h3(x, y, Math.trunc(f / 4)) % 109 < 2) put(x, y, '·', Layer.Dust, 1);
    }
  }

  // the cloud gives up some of its matter while the mark condenses
  const x0 = cloudX0(w, band);
  if (w > x0 + 3) {
    const ps = puffs(f, w, band);
    const matter = settled ? F(CLOUD.settled) : sub(1, div(mul(F(CLOUD.shed), F(f)), F(CONDENSE)));
    for (let y = 0; y < H; y++) {
      for (let x = Math.max(0, x0 - 3); x < w; x++) {
        const taper = clamp(div(add(sub(F(x), F(x0)), 3), 7), 0, 1);
        const nz = unit(h3(x, y, Math.trunc(f / 3) + 7));
        const v = add(mul(mul(density(ps, F(x), F(y)), matter), taper), mul(sub(nz, 0.5), F(0.32)));
        if (v > F(CLOUD.dense)) put(x, y, '•', Layer.Cloud, 2);
        else if (v > F(CLOUD.thin)) put(x, y, '·', Layer.Cloud, 2);
        else if (v > F(CLOUD.haze) && nz < F(CLOUD.hazeN)) put(x, y, '·', Layer.Dust, 1);
      }
    }
  }

  // the horizon: drawn in from the left while the mark forms, then a slow
  // drift and an accent pulse running right
  const hy = H - 1;
  const reveal = settled ? w : Math.trunc(((f + 1) * w) / CONDENSE);
  const pulse = settled && !still ? ((f * 3) % (w + 30)) - 15 : null;
  for (let x = 0; x < Math.min(w, reveal); x++) {
    if (pulse !== null && Math.abs(x - pulse) <= 1) put(x, hy, '━', Layer.Horizon, 3);
    else if ((x + Math.trunc(f / 2)) % 4 !== 3) put(x, hy, '─', Layer.Horizon, 3);
  }

  for (const p of particles(w, band)) {
    if (settled || f > p.arrive) { put(p.dx, p.dy, p.ch, Layer.Mark, 8); continue; }
    if (f === p.arrive) { put(p.dx, p.dy, p.ch, Layer.Spark, 8); continue; }
    put(p.dx, p.dy, '·', Layer.Ghost, 4);
    if (f < p.start) {
      // waiting in the cloud: a dense grain
      put(round(p.sx), round(p.sy), '•', Layer.Cloud, 3);
      continue;
    }
    const span = F(p.arrive - p.start);
    const at = (t: number): [number, number] => {
      const e = smooth(t);
      return [round(lerp(p.sx, F(p.dx), e)), round(lerp(p.sy, F(p.dy), e))];
    };
    const t = div(F(f - p.start), span);
    const [hx, hyy] = at(t);
    if (t > 0) {
      const [tx, ty] = at(sub(t, div(F(0.5), span)));
      put(tx, ty, '·', Layer.Trace, 5);
    }
    put(hx, hyy, '•', Layer.Trace, 6);
  }

  // motes: once settled, three grains at a time drift from the cloud into
  // the mark's right edge, each on its own period
  if (settled && !still && w > x0 + 3) {
    const since = f - CONDENSE;
    const TRAVEL = 16;
    for (let m = 0; m < 3; m++) {
      const period = 34 + m * 9;
      const t = since + m * 13;
      const age = t % period;
      if (age >= TRAVEL) continue;
      const hm = h3(m, Math.trunc(t / period), 0x3c);
      const y = band.top + (hm % MH);
      const sx = add(F(x0), mul(mul(unit(hash(hm)), F(w - x0)), F(0.5)));
      const ex = F(band.indent + MW + 1);
      const pos = (a: number) => round(lerp(sx, ex, smooth(div(a, F(TRAVEL)))));
      put(pos(F(age)), y, '•', Layer.Trace, 6);
      if (age > 0) put(pos(sub(F(age), F(0.6))), y, '·', Layer.Trace, 5);
    }
  }
  return { w, h: H, ch, layer };
}

/**
 * The glint over the mark at `frame`: 2 its core, 1 its edge, 0 none. A
 * diagonal sweep every 40 frames (~5 s), starting shortly after the mark
 * forms; on a scaled mark it sweeps and spreads by the scale.
 */
export function glint(frame: number, x: number, y: number, band: Band = CLI_BAND): number {
  const FIRST = CONDENSE + 3;
  const MW = markW(band);
  const s = Math.max(1, Math.round(MW / 36));
  if (frame < FIRST || x < band.indent || x >= band.indent + MW || y < band.top || y >= band.top + band.mark.length) return 0;
  const g = (frame - FIRST) % 40;
  if (g >= 12) return 0;
  const sweep = (g * 4 - 4) * s;
  const d = Math.abs(x - band.indent + (y - band.top) * 2 - sweep);
  return d <= s ? 2 : d <= 3 * s ? 1 : 0;
}

/** One frame as plain text rows (tests, parity with the CLI). */
export function rows(fr: Frame): string[] {
  const out: string[] = [];
  for (let y = 0; y < fr.h; y++) out.push(fr.ch.slice(y * fr.w, (y + 1) * fr.w).join(''));
  return out;
}

// Half-block cell → its two pixels (top, bottom).
const PIX: Record<string, [number, number]> = { '█': [1, 1], '▀': [1, 0], '▄': [0, 1], ' ': [0, 0] };

/**
 * The mark scaled by `s`, still in half-blocks: every pixel of the 36×8 art
 * becomes s×s, so the scaled mark stays on the field's grid (36s × 4s cells).
 */
export function scaleMark(s: number, mark: readonly string[] = MARK): string[] {
  if (s <= 1) return [...mark];
  const px: number[][] = [];
  for (const row of mark) {
    const top: number[] = [];
    const bot: number[] = [];
    for (const c of row) {
      const [a, b] = PIX[c] ?? [0, 0];
      for (let i = 0; i < s; i++) { top.push(a); bot.push(b); }
    }
    for (let i = 0; i < s; i++) px.push(top);
    for (let i = 0; i < s; i++) px.push(bot);
  }
  const out: string[] = [];
  for (let y = 0; y < px.length; y += 2) {
    let line = '';
    for (let x = 0; x < px[y].length; x++) {
      const a = px[y][x];
      const b = px[y + 1]?.[x] ?? 0;
      line += a && b ? '█' : a ? '▀' : b ? '▄' : ' ';
    }
    out.push(line);
  }
  return out;
}

/** The pixels of a half-block glyph, for drawing the mark as rects. */
export function pixels(c: string): [number, number] {
  return PIX[c] ?? [0, 0];
}

/** brand.rs inks, rgb. The mark is lit from above: one shade per mark row band. */
export const INKS = {
  dark: {
    mark: ['rgb(238,240,245)', 'rgb(212,215,224)', 'rgb(184,188,199)', 'rgb(158,162,175)'],
    glint: ['rgb(250,251,255)', 'rgb(255,255,255)'],
    spark: 'rgb(160,214,255)',
    head: 'rgb(110,190,255)',
    tail: 'rgb(58,104,142)',
    cloudHi: 'rgb(170,174,186)',
    cloudLo: 'rgb(112,114,126)',
    dust: 'rgb(82,82,91)',
    ghost: 'rgb(64,64,72)',
    horizon: 'rgb(56,56,64)',
    pulse: 'rgb(110,190,255)',
  },
  light: {
    mark: ['rgb(36,38,46)', 'rgb(58,61,72)', 'rgb(82,86,99)', 'rgb(104,108,122)'],
    glint: ['rgb(44,120,200)', 'rgb(28,100,190)'],
    spark: 'rgb(30,120,210)',
    head: 'rgb(40,130,220)',
    tail: 'rgb(140,180,220)',
    cloudHi: 'rgb(120,124,136)',
    cloudLo: 'rgb(165,168,178)',
    dust: 'rgb(196,196,204)',
    ghost: 'rgb(205,205,212)',
    horizon: 'rgb(208,208,214)',
    pulse: 'rgb(40,130,220)',
  },
};
export type Inks = (typeof INKS)['dark'];

/** A cell's ink (brand.rs `ink_of`); null for an empty cell. */
export function inkOf(fr: Frame, x: number, y: number, frame: number, band: Band, k: Inks, glints = true): string | null {
  const i = y * fr.w + x;
  const c = fr.ch[i];
  switch (fr.layer[i]) {
    case Layer.Empty: return null;
    case Layer.Mark: {
      const g = glints ? glint(frame, x, y, band) : 0;
      if (g) return k.glint[g - 1];
      const s = Math.max(1, Math.round(band.mark.length / MARK.length));
      return k.mark[Math.min(3, Math.trunc((y - band.top) / s))];
    }
    case Layer.Spark: return k.spark;
    case Layer.Trace: return c === '•' ? k.head : k.tail;
    case Layer.Cloud: return c === '•' ? k.cloudHi : k.cloudLo;
    case Layer.Dust: return k.dust;
    case Layer.Ghost: return k.ghost;
    case Layer.Horizon: return c === '━' ? k.pulse : k.horizon;
    default: return null;
  }
}
