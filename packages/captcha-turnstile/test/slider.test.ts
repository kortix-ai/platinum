import { describe, expect, test } from 'bun:test';
import { deflateSync } from 'node:zlib';
import { decodePng, type Rgba } from '../src/image.ts';
import { findGapByDiff, findGapNoPiece, findGapWithPiece } from '../src/slider.ts';
import { rng } from '../src/human.ts';

/** A smooth random texture, like a photo background. */
function texture(w: number, h: number, seed: number): Rgba {
  const r = rng(seed);
  const waves = Array.from({ length: 8 }, () => ({ fx: r() * 0.08, fy: r() * 0.08, p: r() * 6.3, a: 20 + r() * 30, c: Math.floor(r() * 3) }));
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    const rgb = [110, 120, 130];
    for (const wv of waves) rgb[wv.c] += wv.a * Math.sin(x * wv.fx + y * wv.fy + wv.p);
    for (let c = 0; c < 3; c++) data[i + c] = Math.max(0, Math.min(255, rgb[c] + (r() - 0.5) * 12));
    data[i + 3] = 255;
  }
  return { width: w, height: h, data };
}

/** Puzzle-piece mask: a square with a round knob on the right and top. */
function inPiece(x: number, y: number, s: number): boolean {
  const k = s * 0.18;
  if (x >= 0 && x < s && y >= k && y < s + k) return true;
  if (Math.hypot(x - s, y - k - s / 2) < k) return true; // right knob
  if (Math.hypot(x - s / 2, y - k) < k) return true; // top knob
  return false;
}

function makePuzzle(seed: number, gx: number, gy: number, s = 44) {
  const W = 320, H = 160;
  const full = texture(W, H, seed);
  const bg: Rgba = { width: W, height: H, data: new Uint8Array(full.data) };
  const pw = Math.ceil(s * 1.2), ph = Math.ceil(s * 1.2);
  const piece: Rgba = { width: pw, height: ph, data: new Uint8Array(pw * ph * 4) };
  for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
    if (!inPiece(x, y, s)) continue;
    const bi = ((gy + y) * W + gx + x) * 4, pi = (y * pw + x) * 4;
    for (let c = 0; c < 3; c++) { piece.data[pi + c] = full.data[bi + c]; bg.data[bi + c] = Math.round(full.data[bi + c] * 0.45); }
    piece.data[pi + 3] = 255;
  }
  return { full, bg, piece };
}

function encodePng(img: Rgba): Uint8Array {
  const crc = (buf: Buffer) => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type: string, body: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(body.length);
    const tb = Buffer.concat([Buffer.from(type, 'latin1'), body]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(tb));
    return Buffer.concat([len, tb, c]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(img.width, 0); ihdr.writeUInt32BE(img.height, 4); ihdr[8] = 8; ihdr[9] = 6;
  // rows alternate filter types 0..4 to exercise every unfilter path
  const raw: number[] = [];
  const stride = img.width * 4;
  for (let y = 0; y < img.height; y++) {
    const f = y % 5; raw.push(f);
    for (let i = 0; i < stride; i++) {
      const cur = img.data[y * stride + i], a = i >= 4 ? img.data[y * stride + i - 4] : 0, up = y ? img.data[(y - 1) * stride + i] : 0, c = (i >= 4 && y) ? img.data[(y - 1) * stride + i - 4] : 0;
      let pred = 0;
      if (f === 1) pred = a; else if (f === 2) pred = up; else if (f === 3) pred = (a + up) >> 1;
      else if (f === 4) { const p = a + up - c, pa = Math.abs(p - a), pb = Math.abs(p - up), pc = Math.abs(p - c); pred = pa <= pb && pa <= pc ? a : pb <= pc ? up : c; }
      raw.push((cur - pred) & 255);
    }
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.from(raw))), chunk('IEND', Buffer.alloc(0))]);
}

describe('png', () => {
  test('decodes every filter type exactly', () => {
    const img = texture(37, 23, 7);
    const back = decodePng(encodePng(img));
    expect(back.width).toBe(37);
    expect(back.height).toBe(23);
    expect(Buffer.from(back.data).equals(Buffer.from(img.data))).toBe(true);
  });
});

describe('gap finding', () => {
  const cases = Array.from({ length: 12 }, (_, i) => ({ seed: 100 + i, gx: 90 + ((i * 37) % 170), gy: 20 + ((i * 13) % 70) }));

  test('template match finds the gap within 3 px on 12 synthetic puzzles', () => {
    let hits = 0;
    for (const c of cases) {
      const { bg, piece } = makePuzzle(c.seed, c.gx, c.gy);
      const g = findGapWithPiece(bg, piece, { minX: 60 });
      if (Math.abs(g.x - c.gx) <= 3) hits++;
    }
    expect(hits).toBe(cases.length);
  });

  test('template match with the row known', () => {
    const c = cases[3];
    const { bg, piece } = makePuzzle(c.seed, c.gx, c.gy);
    const g = findGapWithPiece(bg, piece, { yRange: [c.gy - 2, c.gy + 2] });
    expect(Math.abs(g.x - c.gx)).toBeLessThanOrEqual(3);
    expect(Math.abs(g.y - c.gy)).toBeLessThanOrEqual(3);
  });

  test('background-only finds the gap on most puzzles', () => {
    let hits = 0;
    for (const c of cases) {
      const { bg } = makePuzzle(c.seed, c.gx, c.gy);
      const s = 44, k = s * 0.18;
      const g = findGapNoPiece(bg, s, { band: [Math.round(c.gy + k), Math.round(c.gy + k + s)], minX: 60 });
      if (Math.abs(g.x - c.gx) <= 3) hits++;
    }
    expect(hits).toBeGreaterThanOrEqual(10);
  });

  test('diff of the two renders is exact', () => {
    const c = cases[5];
    const { full, bg } = makePuzzle(c.seed, c.gx, c.gy);
    expect(Math.abs(findGapByDiff(full, bg).x - c.gx)).toBeLessThanOrEqual(1);
  });
});
