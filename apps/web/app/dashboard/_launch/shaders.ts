// GLSL for the launch scene. Pipeline (see scene.ts):
//   half-res : puffs + plume → density (R height, G heat, B emissive, A thickness)
//   half-res : density → light (normals from the height field, AO, a light
//              march toward the plume, sky from above)
//   full-res : sky haze + grain → CAD fills/lines/label → smoke ramp + grain
// The grain is static in screen space and keyed to CSS pixels, the same
// "frosted glass" behaviour as the landing's GrainGradient backdrop.

const FIRE_GLSL = /* glsl */ `
uniform vec3 uFireA, uFireB;   // plume segment (world)
uniform float uFire;           // exhaust intensity (0 before ignition)
float fireAt(vec3 p) {
  vec3 ab = uFireB - uFireA;
  float h = clamp(dot(p - uFireA, ab) / dot(ab, ab), 0.0, 1.0);
  vec3 d = p - (uFireA + ab * h);
  return uFire / (1.0 + dot(d, d) * 0.0024);
}
`;

const HASH_GLSL = /* glsl */ `
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
`;

export const FULLSCREEN_VS = /* glsl */ `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

// ── CAD layer ────────────────────────────────────────────────────────────
export const LINE_VS = /* glsl */ `#version 300 es
layout(location = 0) in vec4 aPos;   // xyz + silhouette offset
layout(location = 1) in vec4 aCol;
uniform mat4 uVP, uModel;           // uModel moves a group (arm, vehicle)
uniform vec3 uRight, uEye, uFwd;
uniform vec2 uCue;                   // view depth where fading starts / ends
${FIRE_GLSL}
out vec4 vCol;
out float vGlow;
out float vCue;
void main() {
  vec3 p = (uModel * vec4(aPos.xyz, 1.0)).xyz + uRight * aPos.w;
  gl_Position = uVP * vec4(p, 1.0);
  vCol = aCol;
  vGlow = fireAt(p);
  float vz = dot(p - uEye, uFwd);
  vCue = 1.0 - 0.58 * clamp((vz - uCue.x) / (uCue.y - uCue.x), 0.0, 1.0);
}
`;

export const LINE_FS = /* glsl */ `#version 300 es
precision highp float;
in vec4 vCol;
in float vGlow;
in float vCue;
uniform vec3 uGlowCol;
out vec4 o;
void main() {
  float g = clamp(vGlow, 0.0, 1.6);
  vec3 c = vCol.rgb * vCue + uGlowCol * g * 0.55;
  float a = clamp(vCol.a * (vCue + g * 0.5), 0.0, 1.0);
  o = vec4(min(c, vec3(1.0)) * a, a);
}
`;

export const FILL_VS = /* glsl */ `#version 300 es
layout(location = 0) in vec4 aPos;   // xyz + shade
uniform mat4 uVP, uModel;
${FIRE_GLSL}
out float vGlow;
out float vShade;
void main() {
  vec3 p = (uModel * vec4(aPos.xyz, 1.0)).xyz;
  gl_Position = uVP * vec4(p, 1.0);
  vGlow = fireAt(p);
  vShade = aPos.w;
}
`;

export const FILL_FS = /* glsl */ `#version 300 es
precision highp float;
in float vGlow;
in float vShade;
uniform vec3 uFill, uGlowCol;
out vec4 o;
void main() {
  vec3 c = uFill * vShade + uGlowCol * clamp(vGlow, 0.0, 1.6) * 0.15;
  o = vec4(c, 1.0);
}
`;

export const LABEL_VS = /* glsl */ `#version 300 es
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec2 aUv;
uniform mat4 uVP, uModel;
${FIRE_GLSL}
out vec2 vUv;
out float vGlow;
void main() {
  vec3 p = (uModel * vec4(aPos, 1.0)).xyz;
  gl_Position = uVP * vec4(p, 1.0);
  vUv = aUv;
  vGlow = fireAt(p);
}
`;

export const LABEL_FS = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
in float vGlow;
uniform sampler2D uTex;
uniform vec3 uGlowCol;
out vec4 o;
void main() {
  // upright letters: u runs left → right around the body, v up the stack
  float a = texture(uTex, vec2(vUv.x, 1.0 - vUv.y)).a * 0.8;
  vec3 c = vec3(0.91, 0.91, 0.925) + uGlowCol * clamp(vGlow, 0.0, 1.2) * 0.35;
  o = vec4(min(c, vec3(1.0)) * a, a);
}
`;

// ── smoke: density splat ─────────────────────────────────────────────────
// RGB blend with MAX, alpha with ADD (see scene.ts):
//   R = height of the lumpy dome toward the camera → the union of all puffs
//       is a cauliflower height field whose gradient is the surface normal
//   G = heat of the hottest puff covering the pixel
//   B = emissive (the plume, written by PLUME_FS)
//   A = summed optical thickness → opacity + light extinction

export const PUFF_VS = /* glsl */ `#version 300 es
layout(location = 0) in vec2 aCorner;
layout(location = 1) in vec4 aPR;    // xyz, radius
layout(location = 2) in vec4 aP2;    // density, heat, rotation, fade·255 + seed
uniform mat4 uVP;
uniform vec3 uRight, uUp, uBack;
out vec2 vQ;
out vec2 vQr;
out vec2 vOff;
out vec3 vDHR;
out vec2 vFadeSeed;
out float vBase;
out float vWy;
const float OVER = 1.3;
void main() {
  vec3 wp = aPR.xyz + (uRight * aCorner.x + uUp * aCorner.y) * aPR.w * OVER;
  gl_Position = uVP * vec4(wp, 1.0);
  vWy = wp.y;
  vQ = aCorner * OVER;
  float c = cos(aP2.z), s = sin(aP2.z);
  vQr = mat2(c, s, -s, c) * vQ;
  float seed = fract(aP2.w);
  vFadeSeed = vec2(floor(aP2.w) / 255.0, seed);
  vOff = vec2(fract(seed * 17.13), fract(seed * 7.71)) * 7.0;
  vDHR = vec3(aP2.xy, aPR.w);
  // true depth toward the camera: the height field is a depth buffer of the
  // puff spheres, so a lump on the near face of the ring stands out of it
  vBase = dot(aPR.xyz, uBack);
}
`;

export const PUFF_FS = /* glsl */ `#version 300 es
precision highp float;
in vec2 vQ;
in vec2 vQr;
in vec2 vOff;
in vec3 vDHR;
in vec2 vFadeSeed;
in float vBase;
in float vWy;
uniform sampler2D uNoise;
uniform float uTime;
out vec4 o;
void main() {
  float d = length(vQ);
  // the cloud sits ON the pad: nothing below the ground plane
  if (d > 1.3 || vWy < 0.0) discard;
  float fade = vFadeSeed.x;

  // Toroidal roll: the lobe surface keeps flowing from the rim into the
  // centre, so every billow turns in on itself like a smoke ring. Two phases
  // half a cycle apart cross-fade, so the inflow never stretches unbounded.
  float ph = fract(uTime * 0.22 + vFadeSeed.y);
  float ph2 = fract(ph + 0.5);
  float wa = 1.0 - abs(ph * 2.0 - 1.0);
  float wb = 1.0 - wa;
  float na = texture(uNoise, vQr * (0.25 * exp2(ph)) + vOff).r;
  float nb = texture(uNoise, vQr * (0.25 * exp2(ph2)) + vOff + 0.41).r;
  // renormalise contrast so the blend does not flatten mid-cycle
  float n1 = 0.5 + ((na * wa + nb * wb) - 0.5) / sqrt(wa * wa + wb * wb);
  float n2 = texture(uNoise, vQr * 0.58 + vOff.yx + 0.37 + vec2(uTime * 0.011, -uTime * 0.007)).r;
  float n = clamp(n1, 0.0, 1.0) * 0.74 + n2 * 0.26;

  // lumpy cauliflower boundary. As a puff fades (in at birth, out at the end
  // of its life) it erodes from its noisy edge inward into wisps instead of
  // going soft and fuzzy.
  float rr = d - (n - 0.45) * mix(0.75, 0.36, fade);
  float cut = mix(0.52, 1.0, fade);
  if (rr >= cut) discard;
  float qn = rr / cut;
  float k = 1.0 - qn * qn;
  float edge = max(0.14, vDHR.y * 0.6);
  float thick = vDHR.x * smoothstep(0.0, edge, k) * (0.55 + 0.45 * sqrt(k)) * (0.8 + 0.4 * n)
    * smoothstep(0.0, 1.4, vWy); // a soft contact line where it meets the ground
  // the surface stays a smooth dome so every lobe shades as a volume; a
  // thinning puff sinks out of the height field as it fades
  float h = vBase + vDHR.z * cut * sqrt(k) * clamp(vDHR.x * 1.6, 0.2, 1.0);
  // heat feathers out toward the rim so nothing downstream sees a puff edge
  o = vec4(h, vDHR.y * smoothstep(0.0, 0.6, k), 0.0, thick);
}
`;

// plume column + base flare, written as emissive into B
export const PLUME_VS = /* glsl */ `#version 300 es
layout(location = 0) in vec3 aA;     // s (-1..1 across), t (0 nozzle → 1 pad), kind
uniform mat4 uVP;
uniform vec3 uRight, uUp, uTop, uBot;
out vec3 vA;
out float vWy;
void main() {
  vec3 wp;
  if (aA.z < 0.5) {
    float hw = mix(3.9, 7.6, pow(aA.y, 0.8));
    wp = mix(uTop, uBot, aA.y) + uRight * aA.x * hw;
  } else {
    wp = vec3(0.0, 4.0, 0.0) + uRight * aA.x * 30.0 + uUp * (aA.y * 2.0 - 1.0) * 8.0;
  }
  gl_Position = uVP * vec4(wp, 1.0);
  vA = aA;
  vWy = wp.y;
}
`;

export const PLUME_FS = /* glsl */ `#version 300 es
precision highp float;
in vec3 vA;
in float vWy;
uniform sampler2D uNoise;
uniform float uTime, uFire;
out vec4 o;
void main() {
  if (vWy < 0.0) discard; // the flare spreads ON the pad, never under it
  float e;
  if (vA.z < 0.5) {
    float s = vA.x, t = vA.y;
    // streaks run along the jet; the turbulence scrolls down fast
    float n = texture(uNoise, vec2(s * 0.22 + 0.5, t * 0.6 - uTime * 2.3)).g;
    float n2 = texture(uNoise, vec2(s * 1.4 + 0.2, t * 0.35 - uTime * 3.1)).b;
    float edge = abs(s) * (1.0 + (n - 0.5) * 1.1);
    float body = 1.0 - smoothstep(0.25, 1.0, edge);
    float core = exp(-s * s * 10.0) * (0.85 + 0.3 * n2);
    // faint shock diamonds near the nozzles
    float diamonds = 0.18 * pow(0.5 + 0.5 * cos(t * 38.0 - 1.0), 6.0) * (1.0 - smoothstep(0.0, 0.45, t)) * exp(-s * s * 6.0);
    e = (body * (0.42 + 0.5 * n2) + core * 1.25 + diamonds) * mix(1.15, 0.7, t);
    e *= smoothstep(0.0, 0.04, t);
  } else {
    vec2 q = vec2(vA.x, vA.y * 2.0 - 1.0);
    float n = texture(uNoise, q * vec2(0.9, 0.5) + vec2(uTime * 0.07, uTime * 0.03)).r;
    e = exp(-(q.x * q.x * 3.0 + q.y * q.y * 4.6)) * (0.55 + 0.8 * n) * 0.85;
  }
  o = vec4(0.0, 0.0, e * uFire, 0.0);
}
`;

// ── smoke: lighting ──────────────────────────────────────────────────────
// Output: R = received light (scalar, HDR), G = coverage, B = emissive.
// Colour is NOT decided here — the composite maps light through the brand
// ramp with grain dithering, the same technique as the landing's backdrop.
export const SHADE_FS = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uDen;
uniform vec2 uTexel;
uniform float uAspect, uMpt;         // buffer w/h, metres per texel
uniform vec2 uPA, uPB;               // plume segment in buffer uv
uniform float uFire;
uniform float uSigma, uFireExt, uSkyExt, uFireR;
uniform float uKFire, uKSky, uKAmb, uKHeat;
out vec4 o;

float H(vec2 uv) { return texture(uDen, uv).r; }
float T(vec2 uv) { return texture(uDen, uv).a; }

void main() {
  vec4 s = texture(uDen, vUv);
  float th = s.a;
  float E = s.b;
  if (th < 0.002 && E < 0.002) { o = vec4(0.0); return; }
  float h0 = H(vUv);

  // fresh exhaust is incandescent: it glows as one mass instead of showing
  // its lobes, so heat flattens the shading normal (and the crease AO below)
  float heat = s.g;
  // 3×3 Sobel over a wide stencil: the lobes' creases blend into one
  // surface instead of outlining separate balls. Steps are clamped so the
  // drop to empty sky gives a rim, not a cliff.
  vec2 e = uTexel * 1.6;
  float s00 = clamp(H(vUv + vec2(-e.x, -e.y)) - h0, -12.0, 12.0);
  float s10 = clamp(H(vUv + vec2(0.0, -e.y)) - h0, -12.0, 12.0);
  float s20 = clamp(H(vUv + vec2(e.x, -e.y)) - h0, -12.0, 12.0);
  float s01 = clamp(H(vUv + vec2(-e.x, 0.0)) - h0, -12.0, 12.0);
  float s21 = clamp(H(vUv + vec2(e.x, 0.0)) - h0, -12.0, 12.0);
  float s02 = clamp(H(vUv + vec2(-e.x, e.y)) - h0, -12.0, 12.0);
  float s12 = clamp(H(vUv + vec2(0.0, e.y)) - h0, -12.0, 12.0);
  float s22 = clamp(H(vUv + vec2(e.x, e.y)) - h0, -12.0, 12.0);
  float gx = (s20 + 2.0 * s21 + s22) - (s00 + 2.0 * s01 + s02);
  float gy = (s02 + 2.0 * s12 + s22) - (s00 + 2.0 * s10 + s20);
  vec3 N = normalize(vec3(-gx, -gy, 8.0 * 1.6 * uMpt * 1.15));
  N = normalize(mix(N, vec3(0.0, 0.0, 1.0), heat * 0.5));

  // crevice occlusion: how far the neighbourhood rises above this point
  float occ = 0.0;
  for (int i = 0; i < 6; i++) {
    float a = float(i) * 1.0472 + 0.3;
    vec2 off = vec2(cos(a), sin(a)) * uTexel * 6.0;
    // a crease occludes; a far gap (the ring's near arc over its far bank)
    // does not, or every overlap draws a dark outline
    float rise = H(vUv + off) - h0;
    occ += clamp(rise / 7.0, 0.0, 1.0) * (1.0 - smoothstep(10.0, 26.0, rise));
  }
  float ao = 1.0 - occ / 6.0 * 0.88 * (1.0 - heat * 0.55);

  // the plume is a line light: light from its nearest point
  vec2 ab = uPB - uPA;
  float hh = clamp(dot(vUv - uPA, ab) / dot(ab, ab), 0.0, 1.0);
  vec2 L = uPA + ab * hh;
  vec2 toL = L - vUv;
  vec2 toLa = toL * vec2(uAspect, 1.0);
  float dist = length(toLa);
  float od = 0.0;
  for (int i = 1; i <= 8; i++) od += T(vUv + toL * (float(i) / 9.0));
  od *= dist / 8.0;
  float Tf = exp(-od * uFireExt);
  vec3 Ld = normalize(vec3(toLa, 0.06));
  // the fire is INSIDE the cloud: much of its light scatters out through
  // the faces turned to the camera, not only the ones turned to the jet
  float ndl = clamp(dot(N, Ld) * 0.6 + 0.4, 0.0, 1.0);
  // q^1.5 falloff: the exhaust lights the whole bank, not just its core
  float q = dist / uFireR;
  float fire = uFire * Tf * ndl / (1.0 + q * sqrt(q));

  // dusk sky from above
  float ods = 0.0;
  for (int i = 1; i <= 5; i++) ods += T(vUv + vec2(0.0, uTexel.y * 7.0 * float(i)));
  ods *= uTexel.y * 7.0;
  float sky = exp(-ods * uSkyExt) * (0.26 + 0.74 * clamp(N.y * 0.8 + 0.32, 0.0, 1.0));

  float cov = 1.0 - exp(-th * uSigma);
  // silver lining: thin edges scatter the glow toward the camera
  float rim = cov * (1.0 - cov) * 1.3 * (0.35 + uFire * 0.3);
  float light = (fire * uKFire + sky * uKSky + uKAmb) * ao + heat * heat * uFire * uKHeat + rim;
  o = vec4(light, cov, E * exp(-th * 0.25), 0.0);
}
`;

// brand ramp: the landing GrainGradient palette (#15102a #352766 #6e5ac4)
// continued up through #a78bfa to a platinum white for the hot core
const RAMP_GLSL = /* glsl */ `
vec3 ramp(float t) {
  vec3 c = vec3(0.0392, 0.0392, 0.0471);
  c = mix(c, vec3(0.0824, 0.0627, 0.1647), smoothstep(0.00, 0.16, t));
  c = mix(c, vec3(0.2078, 0.1529, 0.4000), smoothstep(0.12, 0.36, t));
  c = mix(c, vec3(0.4314, 0.3529, 0.7686), smoothstep(0.32, 0.58, t));
  c = mix(c, vec3(0.6650, 0.6000, 0.9400), smoothstep(0.55, 0.78, t));
  c = mix(c, vec3(0.9100, 0.9000, 0.9600), smoothstep(0.74, 0.93, t));
  c = mix(c, vec3(0.9900, 0.9850, 1.0000), smoothstep(0.90, 1.00, t));
  return c;
}
`;

// smoke ramp: same violet shadows, but lit steam goes platinum, not purple
const SMOKE_RAMP_GLSL = /* glsl */ `
vec3 smokeRamp(float t) {
  vec3 c = vec3(0.0392, 0.0392, 0.0471);
  c = mix(c, vec3(0.0824, 0.0627, 0.1647), smoothstep(0.00, 0.14, t));
  c = mix(c, vec3(0.1730, 0.1450, 0.3220), smoothstep(0.10, 0.30, t));
  c = mix(c, vec3(0.3570, 0.3180, 0.6280), smoothstep(0.26, 0.48, t));
  c = mix(c, vec3(0.6050, 0.5770, 0.7900), smoothstep(0.44, 0.64, t));
  c = mix(c, vec3(0.8250, 0.8150, 0.9050), smoothstep(0.60, 0.80, t));
  c = mix(c, vec3(0.9300, 0.9300, 0.9550), smoothstep(0.76, 0.92, t));
  c = mix(c, vec3(1.0000, 1.0000, 1.0000), smoothstep(0.90, 1.00, t));
  return c;
}
`;

// ── full-res: sky haze ───────────────────────────────────────────────────
export const BG_FS = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
uniform float uDpr, uAspect, uHorizon, uFire;
uniform vec2 uFireUV;
${HASH_GLSL}
${RAMP_GLSL}
out vec4 o;
void main() {
  vec2 uv = vUv;
  float g = hash12(floor(gl_FragCoord.xy / uDpr));
  float hgt = uv.y - uHorizon;
  // a thin dusk band hugging the horizon, a wide faint glow above it
  float above = smoothstep(-0.025, 0.02, hgt);
  float band = (exp(-max(hgt, 0.0) * 5.5) * 0.62 + exp(-max(hgt, 0.0) * 1.5) * 0.26) * above;
  band *= 0.78 + 0.22 * sin(uv.x * 4.7 + 1.3) * sin(uv.x * 2.1 + 0.4);
  vec2 d = (uv - uFireUV) * vec2(uAspect * 0.5, 1.0);
  float fire = exp(-dot(d, d) * 42.0) * uFire * 0.42;
  // a faint diagonal violet band across the upper sky (the landing's corners)
  float diag = uv.x * uAspect * 0.55 + uv.y * 0.9 - 1.32;
  float sky = exp(-diag * diag * 26.0) * smoothstep(0.35, 0.75, uv.y) * 0.32;
  float v = band * 0.44 + fire * 0.5 + sky;
  v += (g - 0.5) * (0.035 + 0.6 * v);
  o = vec4(ramp(clamp(v, 0.0, 0.6)), 1.0);
}
`;

// ── full-res: smoke over everything, ramped + grained ────────────────────
export const COMP_FS = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uShade;
uniform float uDpr, uGain, uGrain, uStip;
${HASH_GLSL}
${SMOKE_RAMP_GLSL}
out vec4 o;
void main() {
  vec4 s = texture(uShade, vUv);
  if (s.g < 0.0015 && s.b < 0.0015) discard;
  vec2 cell = floor(gl_FragCoord.xy / uDpr);
  float g1 = hash12(cell);
  float g2 = hash12(cell + 19.17);
  float a = clamp(s.g, 0.0, 1.0);
  float v = 1.0 - exp(-(s.r + s.b) * uGain);
  // grain-dither the light before the ramp (GrainGradient-style): mid-tones
  // sparkle across neighbouring palette stops, the white core stays clean
  v += (g1 - 0.5) * uGrain * (0.35 + 2.4 * v * (1.0 - v));
  vec3 c = smokeRamp(clamp(v, 0.0, 1.0));
  // coverage-preserving stipple: thin smoke breaks into dots, the core holds
  float m = clamp(1.0 + (g2 - 0.5) * 2.0 * (1.0 - a) * uStip, 0.0, 2.0);
  float ao = clamp(a * m, 0.0, 1.0);
  ao = max(ao, clamp(s.b * 1.4, 0.0, 1.0));
  o = vec4(c * ao, ao);
}
`;

// ── full-res: liftoff finish ─────────────────────────────────────────────
// One pass, blended ONE / SRC_ALPHA (alpha ZERO / SRC_ALPHA): the frame gets
// the exhaust bloom added, then each grain cell is kept or dropped, so
// dst' = (dst + bloom) · keep. Cells drop centre-first (the exhaust burns
// through to the dashboard mounting underneath); the canvas is
// alpha-composited, so a dropped cell shows the page.
export const FINAL_FS = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
uniform float uDpr, uAspect, uFlash, uDissolve;
uniform vec2 uCenter;
${HASH_GLSL}
out vec4 o;
void main() {
  float g = hash12(floor(gl_FragCoord.xy / uDpr) + 41.7);
  vec2 d = (vUv - uCenter) * vec2(uAspect, 1.0);
  float r = length(d);
  // the exhaust's light, not a grey veil: white-hot at the jet, brand violet
  // toward the edges, widening as the camera dives in
  float core = exp(-r * r / (0.02 + 0.22 * uFlash));
  vec3 bloom = mix(vec3(0.27, 0.2, 0.62), vec3(1.0, 0.98, 1.0), core) * uFlash * (0.35 + 0.65 * core);
  // burn-through: a front grows out from the jet. Behind it the dashboard
  // shows clean, across its width the frame breaks into grain, and its edge
  // carries a thin glow — no full-frame static
  const float W = 0.16;
  float R = -W + uDissolve * (length(vec2(uAspect, 1.0)) + 0.1 + W);
  float keep = step(R - 0.5 * W + g * W, r);
  float rim = (1.0 - smoothstep(0.0, W, abs(r - R))) * step(0.001, uDissolve);
  o = vec4((bloom + vec3(0.86, 0.8, 1.0) * rim * 0.85) * keep, keep);
}
`;
