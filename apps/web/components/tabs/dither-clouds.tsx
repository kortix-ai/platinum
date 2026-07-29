'use client';

// DitherClouds — a REAL cloud photograph pushed through an 8×8 Bayer ordered dither,
// and ALIVE: a WebGL fragment shader advects the photo's luminance with a dual-phase
// curl-noise flow field (the "flow map" technique from real-time water/cloud VFX;
// researched against Guerrilla's Nubis volumetrics and iq's raymarched clouds — a full
// raymarch can't match the photo's cumulus morphology at this budget, so the photo IS
// the density field and the shader only moves it). Divergence-free flow = churn with
// no stretching; two half-period phases crossfade so displacement never visibly
// resets. Every frame remains the photograph — the masses boil and drift like a slow
// timelapse. Cost: 2 photo taps + 3 small-texture taps per fragment, 1 fragment per
// 3 css px, ~14 fps. A static 2D fallback (identical look, zero GPU) covers
// prefers-reduced-motion and no-WebGL2.
//
// The tone pipeline is the print recipe in BOTH paths: strictly binary dots, density
// = luminance (light theme inverts — paper shows through the clouds); black point
// 0.32 crushes sky to film-grain strays; density cap 0.9 keeps dither holes in cloud
// cores; squared fade dissolves the bottom of the pane into dot-rain.
//
// Photo: "Cumulus congestus early stages" — Wikimedia Commons, PUBLIC DOMAIN
// (author Couch-scratching-cats). /public/tabs-sky.jpg (638×481, 33 KB), drawn
// mirrored with the top 16% cropped so the hero text gets the dark-sky quadrant.

import React, { useEffect, useRef } from 'react';
import { usePrefs } from './prefs';

const DOT = 3;            // css px per dither cell
const FRAME_MS = 70;      // ~14 fps — print-timelapse cadence
const TOP = 0.16;         // fraction of photo height cropped off the top
const FADE_B = 0.8;       // the photo covers the pane down to the fade's end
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

const VS = `#version 300 es
void main(){ vec2 v = vec2((gl_VertexID<<1)&2, gl_VertexID&2); gl_Position = vec4(v*2.-1.,0.,1.); }`;

const FS = `#version 300 es
precision highp float;
out vec4 O;
uniform vec2 uRes;
uniform float uT;
uniform vec3 uInk;
uniform float uLight;        // 1 = light theme (density inverts, like a print)
uniform sampler2D uPhoto;
uniform sampler2D uFlow;     // 128² curl-noise flow, RG → [-1,1]; B = evolution field
uniform vec2 uPScale, uPOff; // pane-uv (y down) → photo-uv cover transform, mirror baked

const float AMP = 0.045;     // max displacement, pane-uv units
const float SPD = 0.014;     // phase speed
const float EVO = 0.10;      // tonal evolution strength
const float LO = 0.32, HI = 0.88, GAM = 1.1, DMAX = 0.9;
const float FADE_A = 0.26, FADE_END = 0.8;

float bayer(vec2 fc){
  int x = int(mod(fc.x, 8.0)), y = int(mod(fc.y, 8.0));
  int b[64] = int[64](0,32,8,40,2,34,10,42,48,16,56,24,50,18,58,26,12,44,4,36,14,46,6,38,60,28,52,20,62,30,54,22,3,35,11,43,1,33,9,41,51,19,59,27,49,17,57,25,15,47,7,39,13,45,5,37,63,31,55,23,61,29,53,21);
  return (float(b[y*8+x]) + 0.5) / 64.0;
}

float lumAt(vec2 uv){
  vec2 puv = uv * uPScale + uPOff;
  float L = dot(texture(uPhoto, puv).rgb, vec3(0.2126, 0.7152, 0.0722));
  if (puv.y > 1.0) L = 0.0;  // below the photo = clear sky
  return L;
}

void main(){
  vec2 uv = gl_FragCoord.xy / uRes;
  vec2 suv = vec2(uv.x, 1.0 - uv.y);   // y down (screen space)
  vec2 fl = texture(uFlow, suv * 0.9).rg * 2.0 - 1.0;

  // dual-phase advection: two displacement phases, triangle-crossfaded
  float T = uT * SPD;
  float f0 = fract(T), f1 = fract(T + 0.5);
  float w = abs(2.0 * f0 - 1.0);
  float L0 = lumAt(suv + fl * (f0 - 0.5) * AMP);
  float L1 = lumAt(suv + fl * (f1 - 0.5) * AMP);
  float L = mix(L0, L1, w);

  // slow tonal evolution — parts of the field build and decay like convective cells
  float ev = texture(uFlow, suv * 0.71 + vec2(uT*0.0035, 0.0)).b * 0.5
           + texture(uFlow, suv * 0.39 + vec2(0.0, uT*0.0022)).b * 0.5;
  L *= 1.0 - EVO + 2.0 * EVO * ev;

  L = clamp((L - LO) / (HI - LO), 0.0, 1.0);
  L = pow(L, GAM);
  float density = uLight > 0.5 ? 1.0 - L : L;
  float f = 1.0 - smoothstep(FADE_A, FADE_END, suv.y);
  density = min(density, DMAX) * f * f;
  float on = step(bayer(gl_FragCoord.xy), density);
  O = vec4(uInk * on, on);             // premultiplied
}`;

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

// 128² flow texture: curl of smooth value noise (divergence-free churn) in RG, a
// second noise in B for the evolution field. Built once per session.
let _flow: Uint8Array | null = null;
function flowTexture(): Uint8Array {
  if (_flow) return _flow;
  const N = 128, lat = 8, cell = N / lat;
  let s = 0xc0ffee1 >>> 0;
  const rnd = () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
  const g1 = new Float32Array(lat * lat), g2 = new Float32Array(lat * lat);
  for (let i = 0; i < lat * lat; i++) { g1[i] = rnd(); g2[i] = rnd(); }
  const s5 = (f: number) => f * f * f * (f * (f * 6 - 15) + 10);
  const vn = (g: Float32Array, x: number, y: number) => {
    const gx = x / cell, gy = y / cell, x0 = Math.floor(gx), y0 = Math.floor(gy);
    const fx = s5(gx - x0), fy = s5(gy - y0);
    const at = (xx: number, yy: number) => g[(((yy % lat) + lat) % lat) * lat + (((xx % lat) + lat) % lat)];
    const a = at(x0, y0), b = at(x0 + 1, y0), c = at(x0, y0 + 1), d = at(x0 + 1, y0 + 1);
    return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
  };
  const data = new Uint8Array(N * N * 4);
  const E = 2, k = (N / (4 * E)) * 0.5;
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const u = Math.max(-1, Math.min(1, (vn(g1, x, y + E) - vn(g1, x, y - E)) * k));
    const v = Math.max(-1, Math.min(1, -(vn(g1, x + E, y) - vn(g1, x - E, y)) * k));
    const i = (y * N + x) * 4;
    data[i] = (u * 0.5 + 0.5) * 255;
    data[i + 1] = (v * 0.5 + 0.5) * 255;
    data[i + 2] = vn(g2, x, y) * 255;
    data[i + 3] = 255;
  }
  return (_flow = data);
}

const sstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

// Static 1-bit dither of the photo on a 2D canvas — the zero-GPU fallback for
// prefers-reduced-motion / no WebGL2. Identical tone pipeline to the shader.
function renderStatic(cv: HTMLCanvasElement, photo: HTMLImageElement, light: boolean) {
  const ctx = cv.getContext('2d');
  if (!ctx) return;
  const ink = INK[light ? 'light' : 'dark'];
  const W = cv.width, H = cv.height;
  const s = Math.max(W / photo.width, (H * FADE_B) / (photo.height * (1 - TOP)));
  const dw = photo.width * s, dh = photo.height * s;
  ctx.clearRect(0, 0, W, H);
  ctx.save();
  ctx.translate(W, 0); ctx.scale(-1, 1);
  ctx.drawImage(photo, (W - dw) / 2, -TOP * dh, dw, dh);
  ctx.restore();
  const d = ctx.getImageData(0, 0, W, H);
  const px = d.data;
  for (let y = 0; y < H; y++) {
    const f = 1 - sstep(0.26, 0.8, y / H);
    const att = f * f;
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      let L = (0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]) / 255;
      if (px[i + 3] === 0) L = light ? 1 : 0;
      L = Math.min(1, Math.max(0, (L - 0.32) / (0.88 - 0.32)));
      L = Math.pow(L, 1.1);
      const density = Math.min(light ? 1 - L : L, 0.9) * att;
      if (density > BAYER[((y & 7) << 3) | (x & 7)] / 64) {
        px[i] = ink[0]; px[i + 1] = ink[1]; px[i + 2] = ink[2]; px[i + 3] = 255;
      } else { px[i + 3] = 0; }
    }
  }
  ctx.putImageData(d, 0, 0);
}

export function DitherClouds() {
  const prefs = usePrefs();
  const ref = useRef<HTMLCanvasElement | null>(null);
  const light = prefs.theme === 'light';
  // The GL context is created ONCE for the canvas's lifetime. Theme changes only swap
  // uniforms + redraw — tearing the effect down on theme flip called loseContext() and
  // the re-setup got the SAME (now dead) context back: the background vanished forever
  // on every theme switch.
  const lightRef = useRef(light);
  lightRef.current = light;
  const themeHook = useRef<(() => void) | null>(null);

  useEffect(() => {
    const cv = ref.current;
    const parent = cv?.parentElement;
    if (!cv || !parent) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const gl = reduced ? null : cv.getContext('webgl2', { alpha: true, antialias: false, premultipliedAlpha: true });
    let gone = false, raf = 0;
    const ro = new ResizeObserver(() => sizeAndRender());
    let sizeAndRender = () => {};

    if (gl) {
      const sh = (type: number, src: string) => {
        const s = gl.createShader(type)!;
        gl.shaderSource(s, src); gl.compileShader(s);
        return s;
      };
      const prog = gl.createProgram()!;
      gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
      gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return; // GLSL failed — keep plain bg
      gl.useProgram(prog);
      const U = (n: string) => gl.getUniformLocation(prog, n);

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 128, 128, 0, gl.RGBA, gl.UNSIGNED_BYTE, flowTexture());
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
      gl.uniform1i(U('uFlow'), 1);

      const applyTheme = () => {
        const ink = INK[lightRef.current ? 'light' : 'dark'];
        gl.uniform3f(U('uInk'), ink[0] / 255, ink[1] / 255, ink[2] / 255);
        gl.uniform1f(U('uLight'), lightRef.current ? 1 : 0);
      };
      applyTheme();

      loadPhoto().then((img) => {
        if (gone) return;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, img);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.uniform1i(U('uPhoto'), 0);

        // NOTHING may draw before the first sizeAndRender: with uRes/uPScale still at
        // their zero defaults the shader divides by zero → NaN UVs → the GPU samples
        // arbitrary photo texels, and the un-dithered photo smears across the pane for
        // a frame or two at load.
        let sized = false;
        const draw = (t: number) => {
          if (!sized) return;
          gl.uniform1f(U('uT'), t);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
        };
        sizeAndRender = () => {
          const w = parent.clientWidth, h = parent.clientHeight;
          if (!w || !h) return; // hidden pane — keep the old frame
          cv.width = Math.ceil(w / DOT); cv.height = Math.ceil(h / DOT);
          gl.viewport(0, 0, cv.width, cv.height);
          gl.uniform2f(U('uRes'), cv.width, cv.height);
          const s = Math.max(w / img.width, (h * FADE_B) / (img.height * (1 - TOP)));
          const dw = img.width * s, dh = img.height * s;
          const sx = w / dw, offx = -((w - dw) / 2) / dw;
          gl.uniform2f(U('uPScale'), -sx, h / dh);  // mirrored
          gl.uniform2f(U('uPOff'), 1 - offx, TOP);
          sized = true;
          draw(performance.now() / 1000);
        };
        themeHook.current = () => { applyTheme(); draw(performance.now() / 1000); };
        ro.observe(parent);
        sizeAndRender(); // RO's initial callback lands a frame late — size NOW
        let last = 0;
        const loop = (ms: number) => {
          // skip frames while the pane is display:none — resume when it returns
          if (ms - last > FRAME_MS && parent.clientWidth) {
            last = ms; draw(ms / 1000);
          }
          raf = requestAnimationFrame(loop);
        };
        raf = requestAnimationFrame(loop);
      }).catch(() => {});

      return () => {
        gone = true;
        cancelAnimationFrame(raf);
        ro.disconnect();
        themeHook.current = null;
        gl.getExtension('WEBGL_lose_context')?.loseContext();
      };
    }

    // fallback: static print (reduced motion, or WebGL2 unavailable)
    loadPhoto().then((img) => {
      if (gone) return;
      sizeAndRender = () => {
        const w = parent.clientWidth, h = parent.clientHeight;
        if (!w || !h) return;
        cv.width = Math.ceil(w / DOT); cv.height = Math.ceil(h / DOT);
        renderStatic(cv, img, lightRef.current);
      };
      themeHook.current = () => sizeAndRender();
      ro.observe(parent);
      sizeAndRender();
    }).catch(() => {});
    return () => { gone = true; ro.disconnect(); themeHook.current = null; };
  }, []);

  useEffect(() => { themeHook.current?.(); }, [light]);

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
      background: 'linear-gradient(180deg, color-mix(in srgb, var(--tb-bg, #0a0a0c) 60%, transparent) 0%, color-mix(in srgb, var(--tb-bg, #0a0a0c) 30%, transparent) 30%, transparent 58%)',
    }} />
  );
}
