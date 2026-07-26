'use client';

// DitherClouds — procedural cumulus pushed through an 8×8 Bayer ordered dither: the
// 1-bit halftone-poster look. Pure canvas, zero deps. One tileable value-noise texture
// is built once; five billowed octaves drift at slightly different speeds so the shapes
// morph rather than just translate. The field stays strictly binary (dot / no dot —
// density carries the tone); dot ink is quantized to three steps so cloud cores go
// bright without ever smearing into an airbrush wash. Clouds live in the top of the
// pane and fade out by ~60% height so UI below sits on clean background.
//
// Renders chunky (1 sample = 3 css px, pixelated upscale) at ~11 fps — ~6ms/frame at
// desktop size. `run=false` (pane hidden) stops the loop; prefers-reduced-motion gets
// a static frame. The parent must be position:relative; the canvas fills it.

import React, { useEffect, useRef } from 'react';
import { usePrefs } from './prefs';

const DOT = 3;          // css px per dither cell
const FRAME_MS = 90;    // ~11 fps
const TEX = 256, MASK = TEX - 1;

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

// body / mid / core dot inks per workspace theme
const INKS: Record<'dark' | 'light', number[][]> = {
  dark:  [[34, 34, 40], [74, 74, 86], [158, 158, 170]],
  light: [[219, 219, 224], [180, 180, 189], [128, 128, 140]],
};

const F  = [0.055, 0.11, 0.22, 0.44, 0.88]; // octave frequencies (texture px per canvas px)
const WT = [0.42, 0.26, 0.16, 0.10, 0.06];  // octave weights (sum 1)
const SP = [0.9, 1.5, 2.3, 3.4, 5];         // drift, texture px/s — slow; morph comes from relative speeds

function mulberry32(a: number) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Tileable value noise (8×8 lattice, quintic interpolation), built once per session.
let _tex: Float32Array | null = null;
function texture(): Float32Array {
  if (_tex) return _tex;
  const rnd = mulberry32(0x9e3779b9);
  const L = 8, cell = TEX / L;
  const lat = new Float32Array(L * L);
  for (let i = 0; i < lat.length; i++) lat[i] = rnd();
  const t = new Float32Array(TEX * TEX);
  for (let y = 0; y < TEX; y++) {
    const gy = y / cell, y0 = Math.floor(gy), fy = gy - y0;
    const sy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
    for (let x = 0; x < TEX; x++) {
      const gx = x / cell, x0 = Math.floor(gx), fx = gx - x0;
      const sx = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
      const a = lat[(y0 % L) * L + (x0 % L)], b = lat[(y0 % L) * L + ((x0 + 1) % L)];
      const c = lat[((y0 + 1) % L) * L + (x0 % L)], d = lat[((y0 + 1) % L) * L + ((x0 + 1) % L)];
      t[y * TEX + x] = a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
    }
  }
  return (_tex = t);
}

function sample(T: Float32Array, u: number, v: number): number {
  let x = u % TEX; if (x < 0) x += TEX;
  let y = v % TEX; if (y < 0) y += TEX;
  const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0;
  const x1 = (x0 + 1) & MASK, y1 = (y0 + 1) & MASK;
  const r0 = y0 << 8, r1 = y1 << 8;
  const a = T[r0 + x0], b = T[r0 + x1], c = T[r1 + x0], d = T[r1 + x1];
  return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
}

const sstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export function DitherClouds({ run = true }: { run?: boolean }) {
  const prefs = usePrefs();
  const ref = useRef<HTMLCanvasElement | null>(null);
  const dark = prefs.theme !== 'light';

  useEffect(() => {
    const cv = ref.current;
    const parent = cv?.parentElement;
    const ctx = cv?.getContext('2d');
    if (!cv || !parent || !ctx) return;
    const ink = INKS[dark ? 'dark' : 'light'];
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let img: ImageData | null = null;
    let raf = 0, last = 0;
    const u = new Float32Array(5), v = new Float32Array(5);

    const render = (t: number) => {
      if (!img) return;
      const W = cv.width, H = cv.height, data = img.data, T = texture();
      let p = 0;
      for (let y = 0; y < H; y++) {
        const att = 1 - sstep(0.24, 0.58, y / H); // clouds fade out by ~60% height
        for (let o = 0; o < 5; o++) { v[o] = y * F[o] + t * SP[o] * 0.13; u[o] = t * SP[o]; }
        for (let x = 0; x < W; x++) {
          let m = 0;
          for (let o = 0; o < 5; o++) {
            m += WT[o] * (1 - Math.abs(2 * sample(T, u[o], v[o]) - 1)); // billow → cumulus
            u[o] += F[o];
          }
          let c = (m - 0.66) * 4.0 + 0.5;
          c = c < 0 ? 0 : c > 0.85 ? 0.85 : c; // cap: cores keep holes, never a flat fill
          c = c * c * (3 - 2 * c) * att;
          if (c > BAYER[((y & 7) << 3) | (x & 7)] / 64) {
            const g = c * c;
            const k = ink[g < 0.3 ? 0 : g < 0.6 ? 1 : 2];
            data[p++] = k[0]; data[p++] = k[1]; data[p++] = k[2]; data[p++] = 255;
          } else { data[p++] = 0; data[p++] = 0; data[p++] = 0; data[p++] = 0; }
        }
      }
      ctx.putImageData(img, 0, 0);
    };

    const loop = (tms: number) => {
      if (tms - last >= FRAME_MS) { last = tms; render(tms / 1000); }
      raf = requestAnimationFrame(loop);
    };
    const ro = new ResizeObserver(() => {
      const w = parent.clientWidth, h = parent.clientHeight;
      if (!w || !h) return; // hidden pane — keep the old frame
      cv.width = Math.ceil(w / DOT); cv.height = Math.ceil(h / DOT);
      img = ctx.createImageData(cv.width, cv.height);
      render(reduced ? 120 : performance.now() / 1000);
    });
    ro.observe(parent);
    if (run && !reduced) raf = requestAnimationFrame(loop);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); };
  }, [dark, run]);

  return (
    <canvas ref={ref} aria-hidden
      className="pointer-events-none absolute inset-0 h-full w-full"
      style={{ imageRendering: 'pixelated' }} />
  );
}

// Zenith scrim — sky darkens toward the top of the pane, so small text near the top
// always clears the brightest cloud cores. Render it between the canvas and content.
export function CloudScrim() {
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0" style={{
      background: 'linear-gradient(180deg, color-mix(in srgb, var(--tb-bg, #0a0a0c) 52%, transparent) 0%, color-mix(in srgb, var(--tb-bg, #0a0a0c) 26%, transparent) 30%, transparent 58%)',
    }} />
  );
}
