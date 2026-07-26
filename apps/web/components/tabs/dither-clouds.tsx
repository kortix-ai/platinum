'use client';

// DitherClouds — a REAL cloud photograph pushed through an 8×8 Bayer ordered dither:
// the 1-bit halftone-poster look. The photo carries the morphology (lobed cumulus,
// self-shadowed undersides, clear-sky gaps) — a procedural noise field was tried first
// and read as fog blobs, never as clouds. Strictly binary dots; DENSITY carries the
// tone, exactly like a print:
//   dark theme  — light ink, density = luminance (bright cumulus = dense pale dots)
//   light theme — dark ink, density = 1 − luminance (paper shows through the clouds,
//                 sky goes dense ink)
// The sky is crushed to near-empty by an aggressive black point (stray dots read as
// film grain), and density is CAPPED so even cloud cores keep dither holes — a flat
// fill is what made v1 look like slop. Static poster: renders on mount/resize/theme
// only, zero idle CPU. 1 sample = 3 css px with pixelated upscale.
//
// Photo: "Cumulus congestus early stages" — Wikimedia Commons, PUBLIC DOMAIN
// (author Couch-scratching-cats, released as own work into the public domain).
// Shipped as /public/tabs-sky.jpg (638×481, 33 KB). Drawn mirrored, top 16% cropped,
// so the towers sit right of center and the hero text gets the dark-sky quadrant.

import React, { useEffect, useRef } from 'react';
import { usePrefs } from './prefs';

const DOT = 3;            // css px per dither cell
const TOP = 0.16;         // fraction of photo height cropped off the top
const LO = 0.32, HI = 0.88, GAM = 1.1; // levels: crush sky, keep cloud-surface texture
const DMAX = 0.9;         // density cap — cores keep holes, never a flat fill
const FADE_A = 0.26, FADE_B = 0.8;     // clouds fade out down the pane, UI sits on clean bg
const INK: Record<'dark' | 'light', number[]> = { dark: [176, 176, 186], light: [58, 58, 66] };

// prettier-ignore
const BAYER = [
   0, 32,  8, 40,  2, 34, 10, 42,
  48, 16, 56, 24, 50, 18, 58, 26,
  12, 44,  4, 36, 14, 46,  6, 38,
  60, 28, 52, 20, 62, 30, 54, 22,
   3, 35, 11, 43,  1, 33,  9, 41,
  51, 19, 59, 27, 49, 17, 57, 25,
  15, 47,  7, 39, 13, 45,  5, 37,
  63, 31, 55, 23, 61, 29, 53, 21,
];

const sstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

let photoPromise: Promise<HTMLImageElement> | null = null;
function loadPhoto(): Promise<HTMLImageElement> {
  if (!photoPromise) {
    photoPromise = new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = '/tabs-sky.jpg';
    });
  }
  return photoPromise;
}

export function DitherClouds() {
  const prefs = usePrefs();
  const ref = useRef<HTMLCanvasElement | null>(null);
  const light = prefs.theme === 'light';

  useEffect(() => {
    const cv = ref.current;
    const parent = cv?.parentElement;
    const ctx = cv?.getContext('2d', { willReadFrequently: true });
    if (!cv || !parent || !ctx) return;
    const ink = INK[light ? 'light' : 'dark'];
    let photo: HTMLImageElement | null = null;
    let gone = false;

    const render = () => {
      if (!photo) return;
      const W = cv.width, H = cv.height;
      if (!W || !H) return;
      // cover: fill the width AND the fade region's height with the cropped photo
      const s = Math.max(W / photo.width, (H * FADE_B) / (photo.height * (1 - TOP)));
      const dw = photo.width * s, dh = photo.height * s;
      ctx.clearRect(0, 0, W, H);
      ctx.save();
      ctx.translate(W, 0); ctx.scale(-1, 1); // mirror — towers right, dark sky behind the hero
      ctx.drawImage(photo, (W - dw) / 2, -TOP * dh, dw, dh);
      ctx.restore();
      const d = ctx.getImageData(0, 0, W, H);
      const px = d.data;
      for (let y = 0; y < H; y++) {
        const f = 1 - sstep(FADE_A, FADE_B, y / H);
        const att = f * f; // squared → long soft tail, no visible shelf where dense haze ends
        for (let x = 0; x < W; x++) {
          const i = (y * W + x) * 4;
          let L = (0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]) / 255;
          if (px[i + 3] === 0) L = light ? 1 : 0; // beyond the photo = clear sky
          L = Math.min(1, Math.max(0, (L - LO) / (HI - LO)));
          L = Math.pow(L, GAM);
          const density = Math.min(light ? 1 - L : L, DMAX) * att;
          if (density > BAYER[((y & 7) << 3) | (x & 7)] / 64) {
            px[i] = ink[0]; px[i + 1] = ink[1]; px[i + 2] = ink[2]; px[i + 3] = 255;
          } else { px[i + 3] = 0; }
        }
      }
      ctx.putImageData(d, 0, 0);
    };

    const ro = new ResizeObserver(() => {
      const w = parent.clientWidth, h = parent.clientHeight;
      if (!w || !h) return; // hidden pane — keep the old frame
      cv.width = Math.ceil(w / DOT); cv.height = Math.ceil(h / DOT);
      render();
    });
    loadPhoto().then((img) => { if (!gone) { photo = img; ro.observe(parent); } }).catch(() => {});
    return () => { gone = true; ro.disconnect(); };
  }, [light]);

  return (
    <canvas ref={ref} aria-hidden
      className="pointer-events-none absolute inset-0 h-full w-full"
      style={{ imageRendering: 'pixelated' }} />
  );
}

// Zenith scrim — sky darkens toward the top of the pane, so small text near the top
// always clears the brightest cloud masses. Render it between the canvas and content.
export function CloudScrim() {
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0" style={{
      background: 'linear-gradient(180deg, color-mix(in srgb, var(--tb-bg, #0a0a0c) 52%, transparent) 0%, color-mix(in srgb, var(--tb-bg, #0a0a0c) 26%, transparent) 30%, transparent 58%)',
    }} />
  );
}
