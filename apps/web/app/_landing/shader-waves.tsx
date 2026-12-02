'use client';

// Shader waves: the hero's stream with nothing in it. A band of fine filaments rises from the bottom-left corner to
// the top-right corner of whatever it covers (the CTA row, gutters included). It is brightest at its two ends and
// thins through the middle, so the copy it passes behind stays easy to read. No shape, no pointer: only the flow.
// One lane in twenty (5%) is the brand violet, on the right half only (owner's call, 2026-11-30).
//
// Same method as the hero (cube-field.tsx): points placed analytically in the vertex shader, and a feedback buffer
// that fades each frame a little and draws the points on top, so every point leaves a short streak. Reduced motion
// warms up once and holds a still frame; the loop stops while the canvas is off screen; the ink follows the theme.

import { useEffect, useRef } from 'react';
import { frameLoop, prefersReducedMotion } from './motion';

const VERT = /* glsl */ `
  attribute vec4 aSeed;
  uniform float uTime;
  uniform float uHalf;    // half the view's width, in the same units as its height (which is 1 either side)
  uniform float uAngle;
  uniform float uSize;
  varying float vA;
  varying float vHot;

  void main(){
    float lane = (floor(aSeed.x * 180.) + 0.5) / 180.;
    float speed = 0.03 + 0.014 * aSeed.z;
    // along the band, -1 at the bottom-left end to 1 at the top-right end
    float s = fract(aSeed.w + uTime * speed) * 2. - 1.;
    float len = length(vec2(uHalf, 1.)) * 1.08;
    float x = s * len;
    // across the band: the lanes, breathing in long slow waves
    float y = (lane * 2. - 1.) * 0.52;
    y += 0.05 * sin(s * 5.0 + uTime * 0.35 + lane * 6.) + 0.018 * sin(s * 13. - uTime * 0.6 + lane * 40.);
    float cs = cos(uAngle), sn = sin(uAngle);
    vec2 q = vec2(cs * x - sn * y, sn * x + cs * y);

    vec4 mv = modelViewMatrix * vec4(q, 0., 1.);
    gl_Position = projectionMatrix * mv;

    float lg = fract(sin(lane * 917.3) * 43758.5453);
    float across = exp(-pow((lane * 2. - 1.) * 1.5, 2.));          // dense in the band's heart, sparse at its edges
    float ends = mix(0.28, 1., smoothstep(0.12, 0.8, abs(s)));     // thin through the middle, where the copy is
    float tips = smoothstep(1., 0.86, abs(s));
    vA = (0.012 + 0.12 * pow(lg, 4.)) * across * ends * tips;
    // one lane in twenty (5%) is the brand violet: the same lanes always, evenly spread across the band
    vHot = step(mod(floor(aSeed.x * 180.), 20.), 0.5);
    // and only on the right half: a violet lane turns violet as it passes the middle, white before it
    vHot *= smoothstep(-0.04, 0.12, s);
    vA *= 1. + 1.6 * vHot;
    gl_PointSize = uSize;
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
    // red carries the light, green the share of it that is violet
    gl_FragColor = vec4(l, l * vHot, 0., 1.);
  }
`;

const QUAD = /* glsl */ `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0., 1.); }`;
const FADE = /* glsl */ `precision highp float; uniform sampler2D uPrev; varying vec2 vUv;
  void main(){ gl_FragColor = vec4(max(texture2D(uPrev, vUv).rg * 0.955 - 0.0015, 0.), 0., 1.); }`;
const COMP = /* glsl */ `precision highp float; uniform sampler2D uTex; uniform vec3 uInk; uniform vec3 uAccent; varying vec2 vUv;
  void main(){
    vec2 t = texture2D(uTex, vUv).rg;
    float a = 1. - exp(-t.r * 2.2);
    float hot = smoothstep(0.3, 0.75, t.g / max(t.r, 1e-4));
    gl_FragColor = vec4(mix(uInk, uAccent, hot) * a, a);
  }`;

export default function ShaderWaves({ className }: { className?: string }) {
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
      const COUNT = window.matchMedia('(max-width: 768px)').matches ? 18000 : 42000;

      const renderer = new THREE.WebGLRenderer({ antialias: false, alpha: true, premultipliedAlpha: true });
      const pr = Math.min(window.devicePixelRatio, 1.5);
      renderer.setPixelRatio(pr);
      renderer.setClearColor(0x000000, 0);
      renderer.domElement.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block';
      host.appendChild(renderer.domElement);

      const scene = new THREE.Scene();
      const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1);
      const seeds = new Float32Array(COUNT * 4);
      for (let i = 0; i < seeds.length; i++) seeds[i] = Math.random();
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 4));
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(COUNT * 3), 3));
      geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 100);
      const uniforms = { uTime: { value: 0 }, uHalf: { value: 1 }, uAngle: { value: 0 }, uSize: { value: 1.3 * pr } };
      const mat = new THREE.ShaderMaterial({
        vertexShader: VERT, fragmentShader: FRAG, uniforms,
        transparent: true, depthWrite: false, depthTest: false, blending: THREE.AdditiveBlending,
      });
      scene.add(new THREE.Points(geo, mat));

      const rtOpts = { type: THREE.HalfFloatType, format: THREE.RGBAFormat, depthBuffer: false, stencilBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter };
      let rtA = new THREE.WebGLRenderTarget(1, 1, rtOpts);
      let rtB = new THREE.WebGLRenderTarget(1, 1, rtOpts);
      const flat = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      const quad = new THREE.PlaneGeometry(2, 2);
      const pass = (frag: string, u: Record<string, { value: unknown }>) =>
        new THREE.ShaderMaterial({ vertexShader: QUAD, fragmentShader: frag, uniforms: u, blending: THREE.NoBlending, depthTest: false, depthWrite: false });
      const fadeMat = pass(FADE, { uPrev: { value: rtA.texture } });
      const compMat = pass(COMP, { uTex: { value: rtB.texture }, uInk: { value: new THREE.Color(1, 1, 1) }, uAccent: { value: new THREE.Color(0xa78bfa) } });
      const fadeScene = new THREE.Scene(); fadeScene.add(new THREE.Mesh(quad, fadeMat));
      const compScene = new THREE.Scene(); compScene.add(new THREE.Mesh(quad, compMat));

      const step = () => {
        fadeMat.uniforms.uPrev.value = rtA.texture;
        renderer.setRenderTarget(rtB);
        renderer.render(fadeScene, flat);
        renderer.autoClear = false;
        renderer.render(scene, camera);
        renderer.autoClear = true;
        const t = rtA; rtA = rtB; rtB = t;
      };
      const present = () => {
        compMat.uniforms.uTex.value = rtA.texture;
        renderer.setRenderTarget(null);
        renderer.render(compScene, flat);
      };

      let loop: ReturnType<typeof frameLoop> | null = null;
      let warmed = false;
      const applyTheme = () => {
        const light = document.documentElement.getAttribute('data-pt-theme') === 'light';
        (compMat.uniforms.uInk.value as InstanceType<typeof THREE.Color>).setRGB(light ? 0.05 : 0.95, light ? 0.05 : 0.95, light ? 0.06 : 0.97);
        // the brand violet, each theme's own value (landing.css --pt-accent)
        (compMat.uniforms.uAccent.value as InstanceType<typeof THREE.Color>).set(light ? 0x6d4fd6 : 0xa78bfa);
        loop?.wake();
      };
      const resize = () => {
        const w = host.clientWidth || 1;
        const h = host.clientHeight || 1;
        renderer.setSize(w, h, false);
        for (const rt of [rtA, rtB]) { rt.setSize(Math.round(w * pr), Math.round(h * pr)); renderer.setRenderTarget(rt); renderer.clear(); }
        renderer.setRenderTarget(null);
        warmed = false;
        const half = w / h;
        camera.left = -half; camera.right = half; camera.updateProjectionMatrix();
        uniforms.uHalf.value = half;
        // the band lies along the diagonal: bottom-left corner to top-right corner
        uniforms.uAngle.value = Math.atan2(1, half);
        loop?.wake();
      };

      loop = frameLoop(reduced, (t) => {
        if (reduced) {
          if (!warmed) { for (let i = 90; i > 0; i--) { uniforms.uTime.value = 14 - i / 60; step(); } warmed = true; }
          present();
          return;
        }
        uniforms.uTime.value = t + 8;
        step();
        present();
      });

      resize();
      applyTheme();
      const ro = new ResizeObserver(resize); ro.observe(host);
      const io = new IntersectionObserver(([en]) => loop?.setVisible(en.isIntersecting)); io.observe(host);
      const mo = new MutationObserver(applyTheme);
      mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-pt-theme'] });

      cleanup = () => {
        loop?.stop(); ro.disconnect(); io.disconnect(); mo.disconnect();
        geo.dispose(); quad.dispose(); mat.dispose(); fadeMat.dispose(); compMat.dispose(); rtA.dispose(); rtB.dispose();
        renderer.dispose(); renderer.domElement.remove();
      };
    })();

    return () => { disposed = true; cleanup(); };
  }, []);

  return <div ref={hostRef} className={className} aria-hidden />;
}
