// Images as plain arrays: a small PNG decoder (8-bit, non-interlaced: what Chromium screenshots are),
// grayscale and Sobel edges. No native dependency, so the library runs anywhere Node or Bun does.
import { inflateSync } from 'node:zlib';

export interface Rgba { width: number; height: number; data: Uint8Array } // 4 bytes per pixel
export interface Gray { width: number; height: number; data: Float32Array }

export function decodePng(buf: Uint8Array): Rgba {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (b.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let off = 8, width = 0, height = 0, depth = 0, ctype = 0, interlace = 0;
  let palette: Buffer | undefined, trns: Buffer | undefined;
  const idat: Buffer[] = [];
  while (off < b.length) {
    const len = b.readUInt32BE(off), type = b.toString('latin1', off + 4, off + 8), body = b.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') { width = body.readUInt32BE(0); height = body.readUInt32BE(4); depth = body[8]; ctype = body[9]; interlace = body[12]; }
    else if (type === 'PLTE') palette = body;
    else if (type === 'tRNS') trns = body;
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (depth !== 8 || interlace !== 0) throw new Error(`unsupported PNG (depth ${depth}, interlace ${interlace})`);
  const ch = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[ctype];
  if (!ch) throw new Error(`unsupported PNG colour type ${ctype}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * ch;
  const px = new Uint8Array(stride * height);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = px.subarray(y * stride, (y + 1) * stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? cur[i - ch] : 0, up = prev[i], c = i >= ch ? prev[i - ch] : 0;
      let v = line[i];
      if (f === 1) v += a;
      else if (f === 2) v += up;
      else if (f === 3) v += (a + up) >> 1;
      else if (f === 4) { const p = a + up - c, pa = Math.abs(p - a), pb = Math.abs(p - up), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c; }
      cur[i] = v & 255;
    }
    prev = cur;
  }
  const data = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < width * height; i++, j += ch) {
    let r, g, bl, al = 255;
    if (ctype === 0) { r = g = bl = px[j]; }
    else if (ctype === 4) { r = g = bl = px[j]; al = px[j + 1]; }
    else if (ctype === 3) { const k = px[j]; r = palette![k * 3]; g = palette![k * 3 + 1]; bl = palette![k * 3 + 2]; al = trns && k < trns.length ? trns[k] : 255; }
    else { r = px[j]; g = px[j + 1]; bl = px[j + 2]; if (ctype === 6) al = px[j + 3]; }
    data[i * 4] = r; data[i * 4 + 1] = g; data[i * 4 + 2] = bl; data[i * 4 + 3] = al;
  }
  return { width, height, data };
}

export function toGray(img: Rgba): Gray {
  const out = new Float32Array(img.width * img.height);
  for (let i = 0; i < out.length; i++) out[i] = 0.299 * img.data[i * 4] + 0.587 * img.data[i * 4 + 1] + 0.114 * img.data[i * 4 + 2];
  return { width: img.width, height: img.height, data: out };
}

/** Alpha as a 0..1 mask. */
export function alphaMask(img: Rgba): Gray {
  const out = new Float32Array(img.width * img.height);
  for (let i = 0; i < out.length; i++) out[i] = img.data[i * 4 + 3] / 255;
  return { width: img.width, height: img.height, data: out };
}

/** Sobel gradient magnitude, and optionally only its horizontal (vertical-edge) part. */
export function sobel(g: Gray, which: 'mag' | 'x' = 'mag'): Gray {
  const { width: w, height: h, data: d } = g;
  const out = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = -d[i - w - 1] - 2 * d[i - 1] - d[i + w - 1] + d[i - w + 1] + 2 * d[i + 1] + d[i + w + 1];
      if (which === 'x') { out[i] = Math.abs(gx); continue; }
      const gy = -d[i - w - 1] - 2 * d[i - w] - d[i - w + 1] + d[i + w - 1] + 2 * d[i + w] + d[i + w + 1];
      out[i] = Math.hypot(gx, gy);
    }
  }
  return { width: w, height: h, data: out };
}

export function crop(g: Gray, x0: number, y0: number, w: number, h: number): Gray {
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[y * w + x] = g.data[(y0 + y) * g.width + x0 + x];
  return { width: w, height: h, data: out };
}

/** The bounding box of mask pixels above `t`. */
export function maskBounds(m: Gray, t = 0.5): { x: number; y: number; width: number; height: number } | undefined {
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
  for (let y = 0; y < m.height; y++) for (let x = 0; x < m.width; x++) {
    if (m.data[y * m.width + x] > t) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  }
  return x1 < 0 ? undefined : { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}
