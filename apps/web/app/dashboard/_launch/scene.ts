// The sign-in launch scene: a CAD-wireframe launch tower and stack, held on
// the pad while the exhaust cloud rolls out around it forever. Raw WebGL2 —
// one context, no three.js — because the budget is "always on in a login tab"
// rather than "hero for 10 seconds":
//
//   • the smoke is simulated in closed form on the CPU (smoke.ts) and lit at
//     HALF the CSS resolution; only the final grain composite runs at full res
//   • frames are capped at 30 fps and stop entirely when the canvas is hidden
//   • the context asks for the low-power GPU, and a GPU-timer watchdog drops
//     resolution a rung if a frame ever costs more than 5 ms
//
// Per frame: 2 tiny half-res passes, 1 sky pass, the static CAD buffers, and
// 1 composite — ~8 draw calls. Measured on an M2 at 30 fps: 0.5 ms/frame at
// 1×, 1.4 ms at 2× (retina) — a few percent of the GPU.

import { buildSite, PLUME } from './geometry';
import { lookAt, mul, ortho, project, type V3 } from './math';
import { CAP, STRIDE, Smoke } from './smoke';
import * as SH from './shaders';

export interface LaunchHandle {
  resize(cssW: number, cssH: number, dpr: number): void;
  setPointer(x: number, y: number): void; // -1..1, y up
  setThrottle(v: number): void; // 0 idle … 1 full (sign-in in flight)
  setRunning(on: boolean): void;
  dispose(): void;
  bench(frames: number): number; // tuning hook: ms/frame incl. GPU (readPixels sync)
}

export interface LaunchOptions {
  reducedMotion?: boolean;
  onFirstFrame?: () => void;
}

const DEG = Math.PI / 180;
const YAW = 17 * DEG;
const PITCH = 9 * DEG;
const VIEW_H = 236; // metres of world visible top to bottom
const ANCHOR_X = 0.56; // stack base position in the pane (from left)
const ANCHOR_Y = 0.22; // … and from the bottom
const MAX_PIXELS = 3.4e6;
const FPS = 30;
// Quality ladder. Starts at the top; if the GPU timer says a frame costs more
// than GPU_BUDGET_MS (≈15% of a 30 fps frame budget), step down one rung.
const LADDER = [
  { dpr: 2, smoke: 0.5 },
  { dpr: 1.5, smoke: 0.42 },
  { dpr: 1, smoke: 0.34 },
];
const GPU_BUDGET_MS = 5;
const IGNITE = 1.0; // seconds after mount

const FILL_RGB: [number, number, number] = [0x0d / 255, 0x0d / 255, 0x12 / 255];
const GLOW_RGB: [number, number, number] = [0.74, 0.64, 1.0];

const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

function program(gl: WebGL2RenderingContext, vs: string, fs: string) {
  const sh = (type: number, src: string) => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) {
      throw new Error('launch shader: ' + gl.getShaderInfoLog(s));
    }
    return s;
  };
  const p = gl.createProgram()!;
  const v = sh(gl.VERTEX_SHADER, vs), f = sh(gl.FRAGMENT_SHADER, fs);
  gl.attachShader(p, v);
  gl.attachShader(p, f);
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) {
    throw new Error('launch program: ' + gl.getProgramInfoLog(p));
  }
  gl.deleteShader(v);
  gl.deleteShader(f);
  const cache = new Map<string, WebGLUniformLocation | null>();
  const loc = (n: string) => {
    if (!cache.has(n)) cache.set(n, gl.getUniformLocation(p, n));
    return cache.get(n)!;
  };
  return { p, loc };
}
type Prog = ReturnType<typeof program>;

// Tileable gradient noise, 128² RGBA: R = billow (|noise| fbm → cauliflower
// creases), G/B = two smooth fbm fields for the plume turbulence.
function makeNoise(size = 128) {
  let seed = 1337;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const perlin = (period: number) => {
    const g = new Float32Array(period * period * 2);
    for (let i = 0; i < period * period; i++) {
      const a = rand() * Math.PI * 2;
      g[i * 2] = Math.cos(a);
      g[i * 2 + 1] = Math.sin(a);
    }
    const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
    return (x: number, y: number) => {
      const xi = Math.floor(x), yi = Math.floor(y);
      const xf = x - xi, yf = y - yi;
      const gr = (ix: number, iy: number, dx: number, dy: number) => {
        const k = ((((iy % period) + period) % period) * period + (((ix % period) + period) % period)) * 2;
        return g[k] * dx + g[k + 1] * dy;
      };
      const u = fade(xf), v = fade(yf);
      const a = gr(xi, yi, xf, yf) + (gr(xi + 1, yi, xf - 1, yf) - gr(xi, yi, xf, yf)) * u;
      const b = gr(xi, yi + 1, xf, yf - 1) + (gr(xi + 1, yi + 1, xf - 1, yf - 1) - gr(xi, yi + 1, xf, yf - 1)) * u;
      return a + (b - a) * v;
    };
  };
  const periods = [4, 8, 16, 32];
  const chan = [0, 1, 2].map(() => periods.map((p) => ({ p, n: perlin(p) })));
  const raw = [new Float32Array(size * size), new Float32Array(size * size), new Float32Array(size * size)];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      for (let c = 0; c < 3; c++) {
        let s = 0, amp = 1;
        for (const o of chan[c]) {
          const v = o.n((x / size) * o.p, (y / size) * o.p);
          s += (c === 0 ? Math.abs(v) : v) * amp;
          amp *= 0.5;
        }
        raw[c][i] = s;
      }
    }
  }
  const out = new Uint8Array(size * size * 4);
  for (let c = 0; c < 3; c++) {
    let lo = Infinity, hi = -Infinity;
    for (const v of raw[c]) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
    for (let i = 0; i < size * size; i++) out[i * 4 + c] = Math.round(((raw[c][i] - lo) / (hi - lo)) * 255);
  }
  for (let i = 0; i < size * size; i++) out[i * 4 + 3] = 255;
  return out;
}

// PLATINUM stencil, drawn sideways so it reads bottom → top on the booster
function drawLabel(): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = 1024;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  const fam = getComputedStyle(document.documentElement).getPropertyValue('--font-jetbrains').trim();
  ctx.font = `600 84px ${fam ? fam + ', ' : ''}"JetBrains Mono", ui-monospace, Menlo, monospace`;
  ctx.fillStyle = '#fff';
  ctx.textBaseline = 'middle';
  const text = 'PLATINUM';
  const adv = ctx.measureText('M').width;
  const track = adv * 0.42;
  const total = text.length * adv + (text.length - 1) * track;
  let x = (c.width - total) / 2;
  for (const ch of text) {
    ctx.fillText(ch, x, c.height / 2 + 4);
    x += adv + track;
  }
  return c;
}

export function mountLaunch(canvas: HTMLCanvasElement, opts: LaunchOptions = {}): LaunchHandle | null {
  const gl = canvas.getContext('webgl2', {
    antialias: true,
    alpha: false,
    depth: true,
    stencil: false,
    premultipliedAlpha: true,
    preserveDrawingBuffer: false,
    powerPreference: 'low-power',
  });
  if (!gl) return null;

  const reduced = !!opts.reducedMotion;
  const site = buildSite();
  const smoke = new Smoke();

  let cssW = 1, cssH = 1, rawDpr = 1, dpr = 1, sw = 16, sh = 16, rung = 0;
  let simT = 0, fire = 0;
  let throttle = 0, throttleTarget = 0;
  let px = 0, py = 0, yaw = YAW, pitch = PITCH;
  let raf = 0, running = false, lastT = 0, firstDone = false, disposed = false;

  // ── GPU resources (rebuilt on context restore) ─────────────────────────
  let R: ReturnType<typeof init> | null = null;

  function init() {
    const g = gl!;
    // the smoke buffers hold sums of exp() heights and thickness: they need
    // float render targets (universal on desktop WebGL2)
    if (!g.getExtension('EXT_color_buffer_float')) throw new Error('launch: EXT_color_buffer_float unavailable');
    const P = {
      line: program(g, SH.LINE_VS, SH.LINE_FS),
      fill: program(g, SH.FILL_VS, SH.FILL_FS),
      label: program(g, SH.LABEL_VS, SH.LABEL_FS),
      puff: program(g, SH.PUFF_VS, SH.PUFF_FS),
      plume: program(g, SH.PLUME_VS, SH.PLUME_FS),
      shade: program(g, SH.FULLSCREEN_VS, SH.SHADE_FS),
      bg: program(g, SH.FULLSCREEN_VS, SH.BG_FS),
      comp: program(g, SH.FULLSCREEN_VS, SH.COMP_FS),
    };

    const empty = g.createVertexArray()!;

    // lines: vec4 pos+sil, normalized ubyte rgba
    const lineVao = g.createVertexArray()!;
    g.bindVertexArray(lineVao);
    const lpb = g.createBuffer()!;
    g.bindBuffer(g.ARRAY_BUFFER, lpb);
    g.bufferData(g.ARRAY_BUFFER, site.linePos, g.STATIC_DRAW);
    g.enableVertexAttribArray(0);
    g.vertexAttribPointer(0, 4, g.FLOAT, false, 16, 0);
    const lcb = g.createBuffer()!;
    g.bindBuffer(g.ARRAY_BUFFER, lcb);
    g.bufferData(g.ARRAY_BUFFER, site.lineCol, g.STATIC_DRAW);
    g.enableVertexAttribArray(1);
    g.vertexAttribPointer(1, 4, g.UNSIGNED_BYTE, true, 4, 0);
    const lineCount = site.linePos.length / 4;

    const fillVao = g.createVertexArray()!;
    g.bindVertexArray(fillVao);
    const fpb = g.createBuffer()!;
    g.bindBuffer(g.ARRAY_BUFFER, fpb);
    g.bufferData(g.ARRAY_BUFFER, site.fillPos, g.STATIC_DRAW);
    g.enableVertexAttribArray(0);
    g.vertexAttribPointer(0, 4, g.FLOAT, false, 16, 0);
    const fillCount = site.fillPos.length / 4;

    const labelVao = g.createVertexArray()!;
    g.bindVertexArray(labelVao);
    const lbb = g.createBuffer()!;
    g.bindBuffer(g.ARRAY_BUFFER, lbb);
    g.bufferData(g.ARRAY_BUFFER, site.label, g.STATIC_DRAW);
    g.enableVertexAttribArray(0);
    g.vertexAttribPointer(0, 3, g.FLOAT, false, 20, 0);
    g.enableVertexAttribArray(1);
    g.vertexAttribPointer(1, 2, g.FLOAT, false, 20, 12);
    const labelCount = site.label.length / 5;

    // puffs: unit quad strip + per-instance (xyz r)(dens heat rot seed)
    const puffVao = g.createVertexArray()!;
    g.bindVertexArray(puffVao);
    const qb = g.createBuffer()!;
    g.bindBuffer(g.ARRAY_BUFFER, qb);
    g.bufferData(g.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), g.STATIC_DRAW);
    g.enableVertexAttribArray(0);
    g.vertexAttribPointer(0, 2, g.FLOAT, false, 8, 0);
    const ib = g.createBuffer()!;
    g.bindBuffer(g.ARRAY_BUFFER, ib);
    g.bufferData(g.ARRAY_BUFFER, CAP * STRIDE * 4, g.DYNAMIC_DRAW);
    g.enableVertexAttribArray(1);
    g.vertexAttribPointer(1, 4, g.FLOAT, false, STRIDE * 4, 0);
    g.vertexAttribDivisor(1, 1);
    g.enableVertexAttribArray(2);
    g.vertexAttribPointer(2, 4, g.FLOAT, false, STRIDE * 4, 16);
    g.vertexAttribDivisor(2, 1);

    // plume: column strip (s, t) + base flare quad, kind in z
    const pv: number[] = [];
    const NT = 24;
    for (let i = 0; i < NT; i++) {
      const t0 = i / NT, t1 = (i + 1) / NT;
      pv.push(-1, t0, 0, 1, t0, 0, 1, t1, 0, -1, t0, 0, 1, t1, 0, -1, t1, 0);
    }
    pv.push(-1, 0, 1, 1, 0, 1, 1, 1, 1, -1, 0, 1, 1, 1, 1, -1, 1, 1);
    const plumeVao = g.createVertexArray()!;
    g.bindVertexArray(plumeVao);
    const pb = g.createBuffer()!;
    g.bindBuffer(g.ARRAY_BUFFER, pb);
    g.bufferData(g.ARRAY_BUFFER, new Float32Array(pv), g.STATIC_DRAW);
    g.enableVertexAttribArray(0);
    g.vertexAttribPointer(0, 3, g.FLOAT, false, 12, 0);
    const plumeCount = pv.length / 3;
    g.bindVertexArray(null);

    // textures
    const noise = g.createTexture()!;
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D, noise);
    g.texImage2D(g.TEXTURE_2D, 0, g.RGBA8, 128, 128, 0, g.RGBA, g.UNSIGNED_BYTE, makeNoise(128));
    g.generateMipmap(g.TEXTURE_2D);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.REPEAT);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.REPEAT);

    const label = g.createTexture()!;
    g.activeTexture(g.TEXTURE3);
    g.bindTexture(g.TEXTURE_2D, label);
    g.texImage2D(g.TEXTURE_2D, 0, g.RGBA8, 1, 1, 0, g.RGBA, g.UNSIGNED_BYTE, new Uint8Array(4));
    const uploadLabel = () => {
      if (!R || g.isContextLost()) return;
      g.activeTexture(g.TEXTURE3);
      g.bindTexture(g.TEXTURE_2D, label);
      g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      g.texImage2D(g.TEXTURE_2D, 0, g.RGBA8, g.RGBA, g.UNSIGNED_BYTE, drawLabel());
      g.generateMipmap(g.TEXTURE_2D);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
      if (!running) draw();
    };
    const fam = getComputedStyle(document.documentElement).getPropertyValue('--font-jetbrains').trim();
    (document.fonts?.load ? document.fonts.load(`600 84px ${fam || '"JetBrains Mono"'}`) : Promise.resolve())
      .catch(() => undefined)
      .then(uploadLabel);

    const target = (unit: number) => {
      const tex = g.createTexture()!;
      g.activeTexture(g.TEXTURE0 + unit);
      g.bindTexture(g.TEXTURE_2D, tex);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
      const fb = g.createFramebuffer()!;
      return { tex, fb, unit };
    };
    const den = target(1);
    const shade = target(2);

    return { P, empty, lineVao, lineCount, fillVao, fillCount, labelVao, labelCount, puffVao, ib, plumeVao, plumeCount, noise, label, den, shade };
  }

  function allocTargets() {
    if (!R) return;
    const g = gl!;
    for (const t of [R.den, R.shade]) {
      g.activeTexture(g.TEXTURE0 + t.unit);
      g.bindTexture(g.TEXTURE_2D, t.tex);
      g.texImage2D(g.TEXTURE_2D, 0, g.RGBA16F, sw, sh, 0, g.RGBA, g.HALF_FLOAT, null);
      g.bindFramebuffer(g.FRAMEBUFFER, t.fb);
      g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, t.tex, 0);
    }
    g.bindFramebuffer(g.FRAMEBUFFER, null);
  }

  // ── simulation ─────────────────────────────────────────────────────────
  function step(dt: number) {
    simT += dt;
    // a beat of quiet on the pad while the canvas fades in, then ignition
    const ign = smooth(IGNITE, IGNITE + 0.4, simT);
    const burst = simT > IGNITE + 0.02 && simT < IGNITE + 1.4 ? 1 : 0;
    throttle += (throttleTarget - throttle) * (1 - Math.exp(-dt * 2.6));
    const thr = 1 + 0.6 * throttle;
    smoke.update(simT, dt, [(burst ? 115 : 24) * ign * thr, 6.5 * ign * thr], burst);
    const flash = 0.55 * Math.exp(-(((simT - IGNITE - 0.22) / 0.2) ** 2));
    const flicker = 1 + 0.045 * Math.sin(simT * 29.3) + 0.035 * Math.sin(simT * 17.1 + 1.7) + 0.025 * Math.sin(simT * 47.9);
    fire = (ign * flicker + flash) * (1 + 0.32 * throttle);
    const k = 1 - Math.exp(-dt * 2.2);
    yaw += (YAW + px * 0.065 - yaw) * k;
    pitch += (PITCH + py * 0.022 - pitch) * k;
  }

  function camera() {
    const aspect = cssW / cssH;
    const H = VIEW_H, W = H * aspect;
    const back: V3 = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)];
    const eye: V3 = [back[0] * 900, back[1] * 900, back[2] * 900];
    const { view, right, up } = lookAt(eye, [0, 0, 0], [0, 1, 0]);
    const proj = ortho(-ANCHOR_X * W, (1 - ANCHOR_X) * W, -ANCHOR_Y * H, (1 - ANCHOR_Y) * H, 1, 1900);
    return { vp: mul(proj, view), right, up, back, eye, fwd: [-back[0], -back[1], -back[2]] as V3 };
  }

  // ── render ─────────────────────────────────────────────────────────────
  function draw() {
    if (!R || gl!.isContextLost()) return;
    const g = gl!;
    const { P } = R;
    const cam = camera();
    const pa = project(cam.vp, PLUME.top), pb = project(cam.vp, PLUME.bot);
    const fireUni = (p: Prog) => {
      g.uniform3fv(p.loc('uFireA'), PLUME.top);
      g.uniform3fv(p.loc('uFireB'), PLUME.bot);
      g.uniform1f(p.loc('uFire'), fire);
    };

    // 1) density (half res, additive)
    g.bindFramebuffer(g.FRAMEBUFFER, R.den.fb);
    g.viewport(0, 0, sw, sh);
    g.clearColor(0, 0, 0, 0);
    g.clear(g.COLOR_BUFFER_BIT);
    g.disable(g.DEPTH_TEST);
    g.depthMask(false);
    g.enable(g.BLEND);
    // RGB = MAX (height field, heat, emissive), A = ADD (optical thickness)
    g.blendEquationSeparate(g.MAX, g.FUNC_ADD);
    g.blendFuncSeparate(g.ONE, g.ONE, g.ONE, g.ONE);

    if (smoke.count > 0) {
      g.useProgram(P.puff.p);
      g.uniformMatrix4fv(P.puff.loc('uVP'), false, cam.vp);
      g.uniform3fv(P.puff.loc('uRight'), cam.right);
      g.uniform3fv(P.puff.loc('uUp'), cam.up);
      g.uniform3fv(P.puff.loc('uBack'), cam.back);
      g.uniform1i(P.puff.loc('uNoise'), 0);
      g.uniform1f(P.puff.loc('uTime'), simT);
      g.bindVertexArray(R.puffVao);
      g.bindBuffer(g.ARRAY_BUFFER, R.ib);
      g.bufferSubData(g.ARRAY_BUFFER, 0, smoke.inst, 0, smoke.count * STRIDE);
      g.drawArraysInstanced(g.TRIANGLE_STRIP, 0, 4, smoke.count);
    }
    if (fire > 0.001) {
      g.useProgram(P.plume.p);
      g.uniformMatrix4fv(P.plume.loc('uVP'), false, cam.vp);
      g.uniform3fv(P.plume.loc('uRight'), cam.right);
      g.uniform3fv(P.plume.loc('uUp'), cam.up);
      g.uniform3fv(P.plume.loc('uTop'), PLUME.top);
      g.uniform3fv(P.plume.loc('uBot'), PLUME.bot);
      g.uniform1i(P.plume.loc('uNoise'), 0);
      g.uniform1f(P.plume.loc('uTime'), simT);
      g.uniform1f(P.plume.loc('uFire'), fire);
      g.bindVertexArray(R.plumeVao);
      g.drawArrays(g.TRIANGLES, 0, R.plumeCount);
    }

    // 2) light the cloud (half res)
    g.bindFramebuffer(g.FRAMEBUFFER, R.shade.fb);
    g.disable(g.BLEND);
    g.blendEquation(g.FUNC_ADD);
    g.useProgram(P.shade.p);
    g.uniform1i(P.shade.loc('uDen'), 1);
    g.uniform2f(P.shade.loc('uTexel'), 1 / sw, 1 / sh);
    g.uniform1f(P.shade.loc('uAspect'), sw / sh);
    g.uniform2f(P.shade.loc('uPA'), pa[0], pa[1]);
    g.uniform2f(P.shade.loc('uPB'), pb[0], pb[1]);
    g.uniform1f(P.shade.loc('uFire'), fire);
    g.uniform1f(P.shade.loc('uMpt'), VIEW_H / sh);
    g.uniform1f(P.shade.loc('uSigma'), 1.8);
    g.uniform1f(P.shade.loc('uFireExt'), 2.6);
    g.uniform1f(P.shade.loc('uSkyExt'), 6.0);
    g.uniform1f(P.shade.loc('uFireR'), 0.2);
    g.uniform1f(P.shade.loc('uKFire'), 4.0);
    g.uniform1f(P.shade.loc('uKSky'), 1.45);
    g.uniform1f(P.shade.loc('uKAmb'), 0.12);
    g.uniform1f(P.shade.loc('uKHeat'), 0.9);
    g.bindVertexArray(R.empty);
    g.drawArrays(g.TRIANGLES, 0, 3);

    // 3) screen
    g.bindFramebuffer(g.FRAMEBUFFER, null);
    g.viewport(0, 0, canvas.width, canvas.height);
    g.depthMask(true);
    g.clearDepth(1);
    g.clear(g.DEPTH_BUFFER_BIT);
    g.disable(g.DEPTH_TEST);

    const horizon = project(cam.vp, [0, 0, -140])[1];
    g.useProgram(P.bg.p);
    g.uniform1f(P.bg.loc('uDpr'), dpr);
    g.uniform1f(P.bg.loc('uAspect'), cssW / cssH);
    g.uniform1f(P.bg.loc('uHorizon'), horizon);
    g.uniform1f(P.bg.loc('uFire'), fire);
    g.uniform2f(P.bg.loc('uFireUV'), pb[0], pb[1] + 0.02);
    g.drawArrays(g.TRIANGLES, 0, 3);

    // CAD: fills first (depth), then hairlines + stencil on top
    g.enable(g.DEPTH_TEST);
    g.depthFunc(g.LESS);
    g.depthMask(true);
    g.enable(g.POLYGON_OFFSET_FILL);
    g.polygonOffset(1.5, 2);
    g.useProgram(P.fill.p);
    g.uniformMatrix4fv(P.fill.loc('uVP'), false, cam.vp);
    fireUni(P.fill);
    g.uniform3fv(P.fill.loc('uFill'), FILL_RGB);
    g.uniform3fv(P.fill.loc('uGlowCol'), GLOW_RGB);
    g.bindVertexArray(R.fillVao);
    g.drawArrays(g.TRIANGLES, 0, R.fillCount);
    g.disable(g.POLYGON_OFFSET_FILL);

    g.depthMask(false);
    g.depthFunc(g.LEQUAL);
    g.enable(g.BLEND);
    g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);

    g.useProgram(P.label.p);
    g.uniformMatrix4fv(P.label.loc('uVP'), false, cam.vp);
    fireUni(P.label);
    g.uniform1i(P.label.loc('uTex'), 3);
    g.uniform3fv(P.label.loc('uGlowCol'), GLOW_RGB);
    g.bindVertexArray(R.labelVao);
    g.drawArrays(g.TRIANGLES, 0, R.labelCount);

    g.useProgram(P.line.p);
    g.uniformMatrix4fv(P.line.loc('uVP'), false, cam.vp);
    g.uniform3fv(P.line.loc('uRight'), cam.right);
    g.uniform3fv(P.line.loc('uEye'), cam.eye);
    g.uniform3fv(P.line.loc('uFwd'), cam.fwd);
    g.uniform2f(P.line.loc('uCue'), 885, 1040);
    fireUni(P.line);
    g.uniform3fv(P.line.loc('uGlowCol'), GLOW_RGB);
    g.bindVertexArray(R.lineVao);
    g.drawArrays(g.LINES, 0, R.lineCount);

    // smoke over everything
    g.disable(g.DEPTH_TEST);
    g.useProgram(P.comp.p);
    g.uniform1i(P.comp.loc('uShade'), 2);
    g.uniform1f(P.comp.loc('uDpr'), dpr);
    g.uniform1f(P.comp.loc('uGain'), 0.78);
    g.uniform1f(P.comp.loc('uGrain'), 0.12);
    g.uniform1f(P.comp.loc('uStip'), 0.62);
    g.bindVertexArray(R.empty);
    g.drawArrays(g.TRIANGLES, 0, 3);
    g.disable(g.BLEND);
    g.bindVertexArray(null);

    if (!firstDone) {
      firstDone = true;
      opts.onFirstFrame?.();
    }
  }

  // ── GPU cost watchdog ──────────────────────────────────────────────────
  // Every 8th frame is wrapped in a TIME_ELAPSED query (when the driver
  // exposes it). Six slow samples in a row → drop a quality rung.
  let timer = gl.getExtension('EXT_disjoint_timer_query_webgl2') as { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null;
  let pendingQ: WebGLQuery | null = null;
  let frameNo = 0, slow = 0;
  function pollTimer() {
    if (!timer || !pendingQ) return;
    const g = gl!;
    if (!g.getQueryParameter(pendingQ, g.QUERY_RESULT_AVAILABLE)) return;
    const disjoint = g.getParameter(timer.GPU_DISJOINT_EXT);
    const ms = (g.getQueryParameter(pendingQ, g.QUERY_RESULT) as number) / 1e6;
    g.deleteQuery(pendingQ);
    pendingQ = null;
    if (disjoint) return;
    slow = ms > GPU_BUDGET_MS ? slow + 1 : 0;
    if (slow >= 6 && rung < LADDER.length - 1) {
      rung++;
      slow = 0;
      resize(cssW, cssH, rawDpr);
    }
  }

  // ── loop ───────────────────────────────────────────────────────────────
  const loop = (now: number) => {
    raf = requestAnimationFrame(loop);
    if (lastT && now - lastT < 1000 / FPS - 3) return;
    const dt = lastT ? Math.min(0.1, (now - lastT) / 1000) : 1 / FPS;
    lastT = now;
    step(dt);
    pollTimer();
    const measure = !!timer && !pendingQ && frameNo++ % 8 === 0;
    if (measure) {
      pendingQ = gl.createQuery();
      gl.beginQuery(timer!.TIME_ELAPSED_EXT, pendingQ!);
    }
    draw();
    if (measure) gl.endQuery(timer!.TIME_ELAPSED_EXT);
  };

  function setRunning(on: boolean) {
    if (disposed || reduced || on === running) return;
    running = on;
    if (on) {
      lastT = 0;
      raf = requestAnimationFrame(loop);
    } else {
      cancelAnimationFrame(raf);
    }
  }

  function resize(w: number, h: number, d: number) {
    cssW = Math.max(1, w);
    cssH = Math.max(1, h);
    rawDpr = d;
    const q = LADDER[rung];
    let r = Math.min(Math.max(d, 1), q.dpr);
    if (cssW * cssH * r * r > MAX_PIXELS) r = Math.sqrt(MAX_PIXELS / (cssW * cssH));
    dpr = r;
    canvas.width = Math.max(1, Math.round(cssW * r));
    canvas.height = Math.max(1, Math.round(cssH * r));
    sw = Math.max(16, Math.round(cssW * q.smoke));
    sh = Math.max(16, Math.round(cssH * q.smoke));
    allocTargets();
    // a resize clears the drawing buffer — repaint now if the loop is idle
    if (!running) draw();
  }

  const onLost = (e: Event) => {
    e.preventDefault();
    cancelAnimationFrame(raf);
    R = null;
  };
  const onRestored = () => {
    if (disposed) return;
    timer = gl.getExtension('EXT_disjoint_timer_query_webgl2') as typeof timer;
    pendingQ = null;
    R = init();
    allocTargets();
    if (running) { lastT = 0; raf = requestAnimationFrame(loop); } else draw();
  };
  canvas.addEventListener('webglcontextlost', onLost);
  canvas.addEventListener('webglcontextrestored', onRestored);

  try {
    R = init();
  } catch (err) {
    console.warn(err);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return null;
  }

  if (reduced) {
    // a settled frame, no loop: ignition done, clouds fully rolled out
    for (let i = 0; i < 360; i++) step(1 / 30);
  }

  return {
    resize,
    setRunning,
    setPointer(x, y) {
      px = Math.max(-1, Math.min(1, x));
      py = Math.max(-1, Math.min(1, y));
    },
    setThrottle(v) {
      throttleTarget = Math.max(0, Math.min(1, v));
    },
    bench(frames) {
      const t0 = performance.now();
      for (let i = 0; i < frames; i++) {
        step(1 / FPS);
        draw();
      }
      // readPixels blocks until the GPU has drained every queued frame
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      return (performance.now() - t0) / frames;
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(raf);
      canvas.removeEventListener('webglcontextlost', onLost);
      canvas.removeEventListener('webglcontextrestored', onRestored);
      R = null;
      // frees every buffer/texture/program in one go
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    },
  };
}
