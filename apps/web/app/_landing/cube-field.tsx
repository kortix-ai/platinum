'use client';

// The hero scene: a laminar stream of fine filaments flowing past a cube you never see. Grain runs left to right in
// thin lanes; near the slowly turning rounded cube it is pushed onto the surface, so the cube appears only as the
// place where the flow piles up, lights along its underside and curls into small eddies at its edges. The hero's
// buttons talk to it: "Start building" quickens the flow, melts the cube into the logo's flat square and turns every fourth lane the brand violet, "Read the docs"
// calms it. The pointer itself colours nothing (owner's call, 2026-11-30). The picture is liquid:
// the cube's corners breathe between sharp and soft, and the trails are carried along a swirling field around it, so
// they fold into ribbons like dye in water (owner's reference video, 2026-11-30). This is the
// version the owner asked to keep (2026-11-30), after trying a wireframe cube, a flat square and a full particle
// simulation: do not swap it for another without asking.
//
// Points move analytically in the vertex shader (lane, phase and speed per point; a rounded-box SDF for the
// deflection). The filaments come from feedback: each frame fades the last one a little and draws the points on top,
// so every point leaves a short streak. Two half-float targets ping-pong; a composite pass maps the light to the
// theme's ink with alpha, so the canvas sits on the page like ink on paper in both themes.
//
// Reduced motion: the field runs a short warm-up once to lay down its filaments, then holds that still frame
// (motion.ts frameLoop). The loop stops while the canvas is off screen.

import { useEffect, useRef } from 'react';
import { frameLoop, prefersReducedMotion } from './motion';

// Where a grain is and how bright.
const FLOW = /* glsl */ `
  uniform float uTime;
  uniform vec2 uCenter;
  uniform float uSpan;     // half the hero's height, in flow units: the lanes fill it top to bottom
  uniform float uSquare;   // 0: the turning cube; 1: the flat square of the logo, face-on ("Start building")

  mat3 rotY(float a){ float c=cos(a), s=sin(a); return mat3(c,0.,-s, 0.,1.,0., s,0.,c); }
  mat3 rotX(float a){ float c=cos(a), s=sin(a); return mat3(1.,0.,0., 0.,c,s, 0.,-s,c); }

  const float B = 0.50;      // cube half size
  const float INF = 0.36;    // how far out the flow feels the cube
  // the cube morphs: its corners soften and sharpen on a slow breath, and its skin ripples like a held drop
  #define RR (0.085 + 0.075 * (0.5 + 0.5 * sin(uTime * 0.21)))

  float box(vec3 q){
    vec3 d = abs(q) - vec3(B - RR);
    float sd = length(max(d,0.)) + min(max(d.x,max(d.y,d.z)),0.) - RR;
    return sd + 0.022 * sin(q.x * 6.5 + uTime * 0.55) * sin(q.y * 5.5 - uTime * 0.43) * sin(q.z * 6. + uTime * 0.37);
  }
  float hash2(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float vnoise(vec2 p){
    vec2 i = floor(p), f = fract(p);
    f = f * f * (3. - 2. * f);
    return mix(mix(hash2(i), hash2(i + vec2(1., 0.)), f.x), mix(hash2(i + vec2(0., 1.)), hash2(i + vec2(1., 1.)), f.x), f.y);
  }
  /** The logo's square, face-on, but never clean: its edge wanders a little, so it reads as a square the water is
   *  still breaking around, not a drawn one. Depth plays no part. */
  float square(vec2 q){
    vec2 d = abs(q) - vec2(B - 0.07);
    float sd = length(max(d, 0.)) + min(max(d.x, d.y), 0.) - 0.07;
    return sd + 0.024 * (vnoise(q * 5. + vec2(uTime * 0.35, -uTime * 0.2)) - 0.5);
  }
  /** The cube melts into the square as uSquare goes from 0 to 1. */
  float field(vec3 p, mat3 Ri){ return mix(box(Ri * p), square(p.xy), uSquare); }

  /** A grain's world position for its seed. alpha: its light. */
  vec3 flowWorld(vec4 aSeed, out float alpha){
    // lanes: quantized height and depth comb the flow into fine filaments
    float lane  = (floor(aSeed.x * 300.) + 0.5) / 300.;
    float layer = (floor(aSeed.y * 3.) + 0.5) / 3.;
    float speed = 0.05 + 0.018 * aSeed.z;
    float x = fract(aSeed.w + uTime * speed) * 4.6 - 2.3;
    float yn = lane * 2. - 1.;
    float y = yn * uSpan;
    // the depth layers draw closer while the square holds
    float z = (layer * 2. - 1.) * 0.5 * (1. - 0.7 * uSquare);
    // the laminar sheet breathes: long slow waves, finer ripples on the floor
    y += 0.012 * sin(x * 2.2 + uTime * 0.3 + lane * 9.);
    float floorBand = smoothstep(-0.55, -0.8, yn * 1.05);
    y += floorBand * 0.035 * sin(x * 5. - uTime * 0.6 + lane * 40.);

    vec3 p = vec3(x, y, z) - vec3(uCenter, 0.);
    mat3 R = rotY(uTime * 0.11 + 0.5) * rotX(0.42 + 0.22 * sin(uTime * 0.07));
    mat3 Ri = transpose(R);

    float d = field(p, Ri);
    vec2 e = vec2(0.004, 0.);
    vec3 n = normalize(vec3(
      field(p + e.xyy, Ri) - field(p - e.xyy, Ri),
      field(p + e.yxy, Ri) - field(p - e.yxy, Ri),
      field(p + e.yyx, Ri) - field(p - e.yyx, Ri)
    ) + vec3(0., 0., 1e-5));

    // squeeze everything within reach of the box onto a thin shell around it
    float u = clamp((d + B) / (INF + B), 0., 1.);
    float dn = mix(0.004, INF, pow(u, 2.6));
    // on the square every grain sits at its own distance from the edge, so the outline is grain, not bands
    dn += uSquare * 0.03 * aSeed.z * aSeed.z;
    float near = step(d, INF);
    p += near * n * (dn - d);

    // boundary-layer eddies: the shell rolls into small curls that travel with the flow
    float shellZone = near * exp(-dn / 0.08);
    float ph = p.x * 16. - uTime * 1.4 + aSeed.y * 6.2831;
      p += shellZone * 0.035 * (1. - 0.5 * uSquare) * vec3(cos(ph) * 0.6, sin(ph), 0.) * (0.5 + aSeed.z);

    // a soft wake trailing downstream
    float wake = smoothstep(0.05, 0.6, p.x) * exp(-(p.y * p.y) * 7.) * (1. - smoothstep(0.7, 2.0, p.x));
    p.y += wake * 0.045 * sin(p.x * 11. - uTime * 1.8 + aSeed.x * 6.2831);

    // light gathers on the underside of the shell (the bowl), the top stays dark
    float shell = exp(-dn / 0.028) * near;
    float under = 0.25 + 0.75 * smoothstep(0.35, -0.9, n.y);
    // the square is lit on all four edges, not only underneath
    under = mix(under, 0.75, uSquare);
    // and broken: stretches of the outline go dark and drift along it, so the square is never closed
    float brk = smoothstep(0.12, 0.4, vnoise(p.xy * 3.2 + vec2(uTime * 0.5, uTime * 0.17)));
    under *= mix(1., 0.45 + 0.55 * brk, uSquare);
    float edge = smoothstep(2.3, 1.6, abs(x));
    float vfade = smoothstep(1., 0.9, abs(yn));
    // most lanes stay near black; a few carry bright filaments, as in a dye-traced flow
    float lg = fract(sin(lane * 917.3 + layer * 31.7) * 43758.5453);
    float ambient = 0.0035 + 0.045 * pow(lg, 9.) + 0.012 * floorBand * aSeed.z;
    alpha = edge * vfade * (ambient + 0.4 * shell * under + 0.03 * wake * lg);
    return p + vec3(uCenter, 0.);
  }
`;

const VERT = /* glsl */ `
  attribute vec4 aSeed;
  uniform float uScale;
  uniform float uSize;
  uniform float uGlow;
  varying float vA;
  varying float vHot;
  ${FLOW}
  void main(){
    float alpha;
    vec3 world = flowWorld(aSeed, alpha);
    vec4 mv = modelViewMatrix * vec4(world * uScale, 1.);
    gl_Position = projectionMatrix * mv;
    // "Start building" under the pointer: every fourth lane turns violet, the same lanes each time and evenly
    // spaced down the stream, so the colour reads as a few threads in the flow and never floods it
    float pick = step(mod(floor(aSeed.x * 300.), 4.), 0.5);
    vHot = uGlow * pick;
    vA = alpha * (1. + 1.2 * vHot);
    gl_PointSize = uSize * (4.2 / -mv.z);
  }
`;

const FRAG = /* glsl */ `
  precision highp float;
  varying float vA;
  varying float vHot;
  void main(){
    vec2 c = gl_PointCoord - .5;
    float r = dot(c, c);
    if (r > .25) discard;
    float l = vA * (1. - r * 2.);
    // red carries all the light, green the share of it that is violet; both fade together in the trail
    gl_FragColor = vec4(l, l * vHot, 0., 1.);
  }
`;

const QUAD_VERT = /* glsl */ `
  varying vec2 vUv;
  void main(){ vUv = uv; gl_Position = vec4(position.xy, 0., 1.); }
`;

// The fade pass is also where the picture turns liquid: before it fades, last frame's light is carried a little way
// along a swirling field (the curl of a drifting noise, so it never piles up or thins out). Strongest on the cube's
// outline, weaker inside it and faint elsewhere, it stretches and folds the streaks the way water folds dye.
const FADE_FRAG = /* glsl */ `
  precision highp float;
  uniform sampler2D uPrev;
  uniform float uDecay;
  uniform vec2 uC;        // the cube's centre on screen (uv)
  uniform float uR;       // its radius, in screen heights
  uniform float uAspect;
  uniform float uTime;
  uniform float uFlow;    // how far the light is carried this frame
  varying vec2 vUv;

  float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float noise(vec2 p){
    vec2 i = floor(p), f = fract(p);
    f = f * f * (3. - 2. * f);
    return mix(mix(hash(i), hash(i + vec2(1., 0.)), f.x), mix(hash(i + vec2(0., 1.)), hash(i + vec2(1., 1.)), f.x), f.y);
  }
  float psi(vec2 p){
    return noise(p * 1.3 + vec2(uTime * 0.11, -uTime * 0.07)) + 0.5 * noise(p * 2.9 - vec2(uTime * 0.17, uTime * 0.13));
  }
  void main(){
    vec2 q = (vUv - uC) * vec2(uAspect, 1.) / uR;
    float r = length(q);
    vec2 e = vec2(0.08, 0.);
    vec2 curl = vec2(psi(q + e.yx) - psi(q - e.yx), psi(q - e.xy) - psi(q + e.xy)) / (2. * e.x);
    float rim = exp(-pow((r - 1.) / 0.5, 2.));
    float inside = smoothstep(1.3, 0.3, r);
    vec2 vel = curl * (0.06 + rim + 0.4 * inside);
    // inside the cube the light sloshes in level sheets, and the whole outline turns slowly one way then the other
    vel.x += 0.5 * inside * sin(q.y * 5. + uTime * 0.5);
    vel += vec2(-q.y, q.x) / max(r, 0.2) * rim * 0.25 * sin(uTime * 0.23);
    vec2 from = vUv - vel * uFlow * uR / vec2(uAspect, 1.);
    vec2 v = texture2D(uPrev, from).rg;
    gl_FragColor = vec4(max(v * uDecay - 0.0012, 0.), 0., 1.);
  }
`;

const COMP_FRAG = /* glsl */ `
  precision highp float;
  uniform sampler2D uTex;
  uniform vec3 uInk;
  uniform vec3 uAccent;
  varying vec2 vUv;
  void main(){
    vec2 t = texture2D(uTex, vUv).rg;
    float a = 1. - exp(-t.r * 3.);
    // only where violet grain is most of the light: a white filament beside a violet one stays white
    float hot = smoothstep(0.3, 0.75, t.g / max(t.r, 1e-4));
    gl_FragColor = vec4(mix(uInk, uAccent, hot) * a, a);
  }
`;

// long enough for a streak to be folded a few times before it is gone
const DECAY = 0.966;
// how fast the swirl carries the light, in cube radii per second at full strength
const FLOW_RATE = 0.085;

export default function CubeField({ className }: { className?: string }) {
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    let cleanup = () => {};

    (async () => {
      const THREE = await import('three');
      if (disposed) return;
      const reduced = prefersReducedMotion();
      const small = window.matchMedia('(max-width: 768px)').matches;
      const N = small ? 256 : 340;
      const COUNT = N * N;

      const renderer = new THREE.WebGLRenderer({ antialias: false, alpha: true, premultipliedAlpha: true, powerPreference: 'high-performance' });
      const pr = Math.min(window.devicePixelRatio, 1.5);
      renderer.setPixelRatio(pr);
      renderer.setClearColor(0x000000, 0);
      renderer.domElement.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block';
      host.appendChild(renderer.domElement);

      // the flow
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 50);
      camera.position.set(0, 0, 4.2);
      const seeds = new Float32Array(COUNT * 4);
      for (let i = 0; i < seeds.length; i++) seeds[i] = Math.random();
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 4));
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(COUNT * 3), 3));
      geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 10);
      const uniforms = {
        uTime: { value: 0 },
        uScale: { value: 1 },
        uSpan: { value: 1.05 },
        uSquare: { value: 0 },
        uCenter: { value: new THREE.Vector2(0, 0) },
        uSize: { value: 1 },
        uAspect: { value: 1 },
        uGlow: { value: 0 },
      };
      const mat = new THREE.ShaderMaterial({
        vertexShader: VERT,
        fragmentShader: FRAG,
        uniforms,
        transparent: true,
        depthWrite: false,
        depthTest: false,
        blending: THREE.AdditiveBlending,
      });
      scene.add(new THREE.Points(geo, mat));

      // feedback: fade the previous frame into the next target, then draw the points on top
      const rtOpts = {
        type: THREE.HalfFloatType,
        format: THREE.RGBAFormat,
        depthBuffer: false,
        stencilBuffer: false,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
      };
      let rtA = new THREE.WebGLRenderTarget(1, 1, rtOpts);
      let rtB = new THREE.WebGLRenderTarget(1, 1, rtOpts);
      const ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      const quad = new THREE.PlaneGeometry(2, 2);
      const fadeMat = new THREE.ShaderMaterial({
        vertexShader: QUAD_VERT,
        fragmentShader: FADE_FRAG,
        uniforms: {
          uPrev: { value: rtA.texture }, uDecay: { value: DECAY }, uC: { value: new THREE.Vector2(0.5, 0.5) }, uR: { value: 0.25 },
          uAspect: uniforms.uAspect, uTime: uniforms.uTime, uFlow: { value: 0 },
        },
        blending: THREE.NoBlending,
        depthTest: false,
        depthWrite: false,
      });
      const fadeScene = new THREE.Scene();
      fadeScene.add(new THREE.Mesh(quad, fadeMat));
      const compMat = new THREE.ShaderMaterial({
        vertexShader: QUAD_VERT,
        fragmentShader: COMP_FRAG,
        uniforms: { uTex: { value: rtB.texture }, uInk: { value: new THREE.Color(1, 1, 1) }, uAccent: { value: new THREE.Color(0xa78bfa) } },
        blending: THREE.NoBlending,
        depthTest: false,
        depthWrite: false,
      });
      const compScene = new THREE.Scene();
      compScene.add(new THREE.Mesh(quad, compMat));

      const clearTargets = () => {
        for (const rt of [rtA, rtB]) {
          renderer.setRenderTarget(rt);
          renderer.clear();
        }
        renderer.setRenderTarget(null);
      };

      /** One step: fade A into B, add the points to B, swap. */
      const pc = new THREE.Vector3();
      const pe = new THREE.Vector3();
      const step = (dt = 1 / 60) => {
        // where the cube is on screen, so the swirl stays wrapped around it
        const sc = uniforms.uScale.value;
        camera.updateMatrixWorld();
        pc.set(uniforms.uCenter.value.x * sc, uniforms.uCenter.value.y * sc, 0).project(camera);
        pe.set(uniforms.uCenter.value.x * sc, (uniforms.uCenter.value.y + 0.52) * sc, 0).project(camera);
        fadeMat.uniforms.uC.value.set(pc.x * 0.5 + 0.5, pc.y * 0.5 + 0.5);
        fadeMat.uniforms.uR.value = Math.max(0.02, (pe.y - pc.y) * 0.5);
        // the swirl lets go of the trails while the square holds, so its edges stay straight
        fadeMat.uniforms.uFlow.value = FLOW_RATE * Math.min(dt, 1 / 30) * (1 - 0.55 * uniforms.uSquare.value);
        fadeMat.uniforms.uPrev.value = rtA.texture;
        renderer.setRenderTarget(rtB);
        renderer.render(fadeScene, ortho);
        renderer.autoClear = false;
        renderer.render(scene, camera);
        renderer.autoClear = true;
        const t = rtA;
        rtA = rtB;
        rtB = t;
      };
      const present = () => {
        compMat.uniforms.uTex.value = rtA.texture;
        renderer.setRenderTarget(null);
        renderer.render(compScene, ortho);
      };

      let loop: ReturnType<typeof frameLoop> | null = null;
      const applyTheme = () => {
        const light = document.documentElement.getAttribute('data-pt-theme') === 'light';
        compMat.uniforms.uInk.value.setRGB(light ? 0.05 : 0.95, light ? 0.05 : 0.95, light ? 0.06 : 0.97);
        // the brand violet, each theme's own value (landing.css --pt-accent)
        compMat.uniforms.uAccent.value.set(light ? 0x6d4fd6 : 0xa78bfa);
        loop?.wake();
      };

      // soft pointer parallax: the camera eases toward the pointer, never jumps
      const target = { x: 0, y: 0 };
      const cam = { x: 0, y: 0 };
      const onMove = (e: PointerEvent) => {
        const r = host.getBoundingClientRect();
        target.x = ((e.clientX - r.left) / r.width - 0.5) * 2;
        target.y = ((e.clientY - r.top) / r.height - 0.5) * 2;
      };

      // the hero's buttons talk to the field: "Start building" quickens the flow and turns every fourth lane violet,
      // "Read the docs" calms it. Pointer or keyboard focus; both ease, nothing jumps.
      const cta = { rate: 1, wantRate: 1, glow: 0, wantGlow: 0 };
      const hero = host.closest('.pl-hero');
      const btns = hero ? Array.from(hero.querySelectorAll<HTMLAnchorElement>('.pl-hero-cta a')) : [];
      const ctaOn = (e: Event) => {
        const primary = (e.currentTarget as HTMLElement).classList.contains('pt-btn-primary');
        cta.wantRate = primary ? 1.7 : 0.4;
        cta.wantGlow = primary ? 1 : 0;
        loop?.wake();
      };
      const ctaOff = () => { cta.wantRate = 1; cta.wantGlow = 0; };

      let warmed = false;
      const resize = () => {
        const w = host.clientWidth || 1;
        const h = host.clientHeight || 1;
        renderer.setSize(w, h, false);
        rtA.setSize(Math.round(w * pr), Math.round(h * pr));
        rtB.setSize(Math.round(w * pr), Math.round(h * pr));
        clearTargets();
        warmed = false;
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        const aspect = w / h;
        uniforms.uAspect.value = aspect;
        const wide = aspect > 1.25;
        // desktop: the cube sits in the right third, clear of the copy in the bottom-left; narrow: centred, above it
        uniforms.uCenter.value.set(wide ? Math.min(1.2, aspect * 0.62) : 0, wide ? 0.06 : 0.42);
        uniforms.uScale.value = wide ? Math.min(0.95, aspect * 0.62) : Math.max(0.42, aspect * 0.95);
        uniforms.uSize.value = (wide ? 1.15 : 0.9) * pr;
        // the lanes reach the hero's top and bottom edge (with room for the camera's sway), so no band under the
        // header is left empty
        uniforms.uSpan.value = (Math.tan((camera.fov * Math.PI) / 360) * 4.2 + 0.12) / uniforms.uScale.value;
        loop?.wake();
      };

      const T0 = 8;
      let clock = T0;
      loop = frameLoop(reduced, (t, dt) => {
        if (reduced) {
          // lay the filaments down once on a running clock, then hold the frame
          if (!warmed) {
            for (let i = 90; i > 0; i--) {
              uniforms.uTime.value = 14 - i / 60;
              step();
            }
            warmed = true;
          }
          present();
          return;
        }
        // the field keeps its own clock, so the buttons can change its pace without a jump
        const kc = 1 - Math.exp(-dt * 3);
        cta.rate += (cta.wantRate - cta.rate) * kc;
        cta.glow += (cta.wantGlow - cta.glow) * kc;
        clock += Math.min(dt, 0.1) * cta.rate;
        uniforms.uTime.value = clock;
        uniforms.uGlow.value = cta.glow;
        // most of the way to the square, never all of it: the cube still shows through
        uniforms.uSquare.value = cta.glow * 0.85;
        const k = 1 - Math.exp(-dt * 2.2);
        cam.x += (target.x - cam.x) * k;
        cam.y += (target.y - cam.y) * k;
        camera.position.set(cam.x * 0.18, -cam.y * 0.1, 4.2);
        camera.lookAt(0, 0, 0);
        step(dt);
        present();
      });

      resize();
      applyTheme();
      const ro = new ResizeObserver(resize);
      ro.observe(host);
      const io = new IntersectionObserver(([en]) => loop?.setVisible(en.isIntersecting));
      io.observe(host);
      const mo = new MutationObserver(applyTheme);
      mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-pt-theme'] });
      if (!reduced) {
        window.addEventListener('pointermove', onMove, { passive: true });
        for (const b of btns) {
          b.addEventListener('pointerenter', ctaOn);
          b.addEventListener('focus', ctaOn);
          b.addEventListener('pointerleave', ctaOff);
          b.addEventListener('blur', ctaOff);
        }
      }

      cleanup = () => {
        loop?.stop();
        ro.disconnect();
        io.disconnect();
        mo.disconnect();
        window.removeEventListener('pointermove', onMove);
        for (const b of btns) {
          b.removeEventListener('pointerenter', ctaOn);
          b.removeEventListener('focus', ctaOn);
          b.removeEventListener('pointerleave', ctaOff);
          b.removeEventListener('blur', ctaOff);
        }
        geo.dispose();
        quad.dispose();
        mat.dispose();
        fadeMat.dispose();
        compMat.dispose();
        rtA.dispose();
        rtB.dispose();
        renderer.dispose();
        renderer.domElement.remove();
      };
    })();

    return () => {
      disposed = true;
      cleanup();
    };
  }, []);

  return <div ref={hostRef} className={className} aria-hidden />;
}
