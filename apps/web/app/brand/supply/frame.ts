// Product shots on one studio sweep. Every photo blank was shot on its own
// backdrop, at its own distance: the tees fill their frame, the hoodie sits
// small, the cap is on a brighter card. Here each composed mockup is re-lit
// onto one shared sweep and scaled so its subject takes the same share of a
// square frame:
//
//   out = sweep × photo ÷ backdrop
//
// where `backdrop` is the photo's own backdrop, from a low-res map of it
// (blanks/*.bg.png: cell medians of the backdrop, the garment's cells filled
// in by diffusion). On backdrop pixels the ratio is 1, so the old backdrop
// becomes the sweep exactly; the garment, its folds and its floor shadow
// carry over. Near the photo's own edges the result fades into the sweep so
// no rectangle shows. Flat products (the poster, the sticker sheet) sit on the same
// sweep with a soft cast shadow.

/** Subject bounding box per blank, in blank pixels (measured on the blanks),
 *  and the share of the frame it may fill. The cap photo crops the cap at
 *  both sides, so it is framed full-bleed across: its cut edges become the
 *  frame's edges instead of fading out mid-air. */
const SUBJECT: Record<string, { box: [number, number, number, number]; w?: number }> = {
  'tee-back-studio.jpg': { box: [50, 63, 1413, 1441] },
  'tee-front-studio.jpg': { box: [50, 63, 1413, 1441] },
  // drop 003 colourways, recoloured from the black tee blanks (same geometry)
  'tee-back-bone-studio.jpg': { box: [50, 63, 1413, 1441] },
  'tee-front-bone-studio.jpg': { box: [50, 63, 1413, 1441] },
  'tee-back-heather-studio.jpg': { box: [50, 63, 1413, 1441] },
  'tee-front-heather-studio.jpg': { box: [50, 63, 1413, 1441] },
  'hoodie-front-studio.jpg': { box: [89, 120, 999, 1339] },
  'hoodie-back-studio.jpg': { box: [89, 120, 999, 1339] },
  'hoodie-zip-front-studio.jpg': { box: [89, 120, 999, 1339] },
  'cap.jpg': { box: [0, 246, 1400, 1153], w: 1 },
};

/** Output size of a framed shot, and the box a subject is fitted into. */
export const FRAME = 1400;
const BOX_W = 0.78, BOX_H = 0.8, CY = 0.515;

const imgs = new Map<string, Promise<HTMLImageElement>>();
function load(src: string) {
  let p = imgs.get(src);
  if (!p) {
    p = new Promise((res, rej) => {
      const im = new Image();
      im.decoding = 'async';
      im.onload = () => res(im);
      im.onerror = rej;
      im.src = src;
    });
    imgs.set(src, p);
  }
  return p;
}

const canvas = (w: number, h: number) => {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
};

let sweepData: Uint8ClampedArray | null = null;
/** The shared studio sweep: light at the top, a touch darker toward the floor
 *  and the corners, with a fine grain so it reads as paper, not a gradient. */
function sweep(): Uint8ClampedArray {
  if (sweepData) return sweepData;
  const S = FRAME, d = new Uint8ClampedArray(S * S * 4);
  let seed = 2026;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  for (let y = 0; y < S; y++) {
    const v = y / S;
    for (let x = 0; x < S; x++) {
      const u = x / S - 0.5;
      const l = 234 - 20 * Math.pow(v, 1.6) - 26 * u * u * (0.35 + 0.65 * v) + (rnd() - 0.5) * 2.2;
      const o = (y * S + x) * 4;
      d[o] = l; d[o + 1] = l; d[o + 2] = l - 2.5; d[o + 3] = 255;
    }
  }
  sweepData = d;
  return d;
}

const smooth = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

const cache = new Map<string, Promise<string>>();

/** Whether a blank is a studio shot this module can re-light (scene photos,
 *  like the laptop lid, stay as photographed). */
export function isStudioBlank(src: string) {
  return src.split('/').pop()! in SUBJECT;
}

/** A composed photo mockup, re-lit onto the sweep at the house scale. */
export function framePhoto(key: string, url: string, blankSrc: string): Promise<string> {
  let p = cache.get(key);
  if (p) return p;
  p = (async () => {
    const name = blankSrc.split('/').pop()!;
    const [photo, bg] = await Promise.all([load(url), load(blankSrc.replace(/\.jpg$/, '.bg.png'))]);
    const subj = SUBJECT[name] ?? { box: [0, 0, photo.width, photo.height] };
    const [x0, y0, x1, y1] = subj.box;
    const S = FRAME;
    const k = Math.min(((subj.w ?? BOX_W) * S) / (x1 - x0), (BOX_H * S) / (y1 - y0));
    const ox = S / 2 - ((x0 + x1) / 2) * k, oy = CY * S - ((y0 + y1) / 2) * k;
    const pw = photo.width * k, ph = photo.height * k;

    const draw = (src: CanvasImageSource) => {
      const c = canvas(S, S), x = c.getContext('2d')!;
      x.imageSmoothingQuality = 'high';
      x.drawImage(src, ox, oy, pw, ph);
      return x.getImageData(0, 0, S, S).data;
    };
    const I = draw(photo), B = draw(bg), N = sweep();
    const out = new ImageData(S, S), O = out.data;
    // feather only the photo edges that land inside the frame
    const fade = S * 0.045, IN = 1e9;
    const eL = ox > 0.5 ? ox : -IN, eR = ox + pw < S - 0.5 ? ox + pw : IN;
    const eT = oy > 0.5 ? oy : -IN, eB = oy + ph < S - 0.5 ? oy + ph : IN;
    for (let y = 0; y < S; y++) {
      const dy = Math.min(y - eT, eB - y);
      for (let x = 0; x < S; x++) {
        const o = (y * S + x) * 4;
        const dx = Math.min(x - eL, eR - x);
        const w = smooth(0, fade, Math.min(dx, dy));
        if (w <= 0) { O[o] = N[o]; O[o + 1] = N[o + 1]; O[o + 2] = N[o + 2]; O[o + 3] = 255; continue; }
        for (let c = 0; c < 3; c++) {
          const lit = (N[o + c] * I[o + c]) / Math.max(24, B[o + c]);
          O[o + c] = N[o + c] + (lit - N[o + c]) * w;
        }
        O[o + 3] = 255;
      }
    }
    const c = canvas(S, S);
    c.getContext('2d')!.putImageData(out, 0, 0);
    return c.toDataURL('image/jpeg', 0.9);
  })();
  cache.set(key, p);
  return p;
}

/** A flat product (poster, sticker sheet, cover) laid on the sweep. */
export function frameFlat(key: string, art: HTMLCanvasElement, tilt = 0): Promise<string> {
  let p = cache.get(key);
  if (p) return p;
  p = (async () => {
    const S = FRAME, c = canvas(S, S), x = c.getContext('2d')!;
    x.putImageData(new ImageData(new Uint8ClampedArray(sweep()), S, S), 0, 0);
    const k = Math.min((0.64 * S) / art.width, (0.74 * S) / art.height);
    const w = art.width * k, h = art.height * k, cx = S / 2, cy = CY * S;
    x.save();
    x.translate(cx, cy);
    x.rotate(tilt);
    // a long, soft cast shadow and a tight contact shadow, then the piece
    x.shadowColor = 'rgba(0,0,0,0.22)'; x.shadowBlur = S * 0.035; x.shadowOffsetY = S * 0.018;
    x.fillStyle = '#ccc';
    x.fillRect(-w / 2, -h / 2, w, h);
    x.shadowColor = 'rgba(0,0,0,0.25)'; x.shadowBlur = S * 0.004; x.shadowOffsetY = S * 0.002;
    x.fillRect(-w / 2, -h / 2, w, h);
    x.shadowColor = 'transparent';
    x.imageSmoothingQuality = 'high';
    x.drawImage(art, -w / 2, -h / 2, w, h);
    x.restore();
    return c.toDataURL('image/jpeg', 0.9);
  })();
  cache.set(key, p);
  return p;
}
