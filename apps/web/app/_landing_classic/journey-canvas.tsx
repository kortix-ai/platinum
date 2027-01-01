'use client';

// The left-pane WebGL journey. One renderer, one SceneManager driving six
// scenes off the master scroll progress (journey-store) and mouse parallax.
// Loaded client-only via journey-mount.tsx so the ~600 KB three.js payload
// never enters the initial bundle. Lifecycle mirrors the original hex-3d.tsx:
// dpr cap, ResizeObserver, hover-gated mouse, RAF on performance.now(),
// IntersectionObserver pause when offscreen, and full disposal on unmount.
// prefers-reduced-motion: a still scene that moves only with the reader's scroll (motion.ts).

import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { SceneManager } from './journey/scene-manager';
import { SatelliteScene } from './journey/scene1-satellite';
import { MolecularScene } from './journey/scene3-molecular';
import { AtomicScene } from './journey/scene4-atomic';
import { QuarkScene } from './journey/scene5-quark';
import { PlanckScene } from './journey/scene6-planck';
import { getProgress, subscribeProgress } from './journey-store';
import { frameLoop, prefersReducedMotion } from './motion';

export default function JourneyCanvas() {
  const mountRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;

    let w = mount.clientWidth || 1;
    let h = mount.clientHeight || 1;

    const renderer = new THREE.WebGLRenderer({ antialias: false, alpha: true, premultipliedAlpha: false, powerPreference: 'high-performance' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(w, h);
    renderer.setClearColor(0x000000, 0); // transparent — frosted backdrop shows through
    renderer.toneMapping = THREE.NoToneMapping; // present pass does ACES + sRGB
    renderer.autoClear = false;
    mount.appendChild(renderer.domElement);
    renderer.domElement.style.display = 'block';

    const mgr = new SceneManager(renderer, w, h);
    // The satellite+engine is ONE merged scene registered for BOTH of the
    // first two bands (same instance) — so the band-0→1 crossfade blends
    // identical frames and the dive-into-the-thruster reads as seamless.
    const satellite = new SatelliteScene();
    mgr.register(satellite);
    mgr.register(satellite);
    mgr.register(new MolecularScene());
    mgr.register(new AtomicScene());
    mgr.register(new QuarkScene());
    mgr.register(new PlanckScene());

    const reduced = prefersReducedMotion();
    const hasHover = !reduced && !window.matchMedia('(hover: none)').matches;   // parallax is motion

    const mouse = { x: 0, y: 0 };
    const onMove = (e: MouseEvent) => {
      const r = mount.getBoundingClientRect();
      mouse.x = ((e.clientX - r.left) / r.width) * 2 - 1;
      mouse.y = -(((e.clientY - r.top) / r.height) * 2 - 1);
    };
    if (hasHover) window.addEventListener('mousemove', onMove);

    const onPointerDown = (e: PointerEvent) => {
      const r = mount.getBoundingClientRect();
      const x = ((e.clientX - r.left) / r.width) * 2 - 1;
      const y = -(((e.clientY - r.top) / r.height) * 2 - 1);
      mgr.pointerDown({ x, y });
    };
    if (!reduced) mount.addEventListener('pointerdown', onPointerDown);   // so is the click burst

    const loop = frameLoop(reduced, (t, dt) => {
      mgr.update(getProgress(), mouse, t, dt);
      mgr.render();
    });
    const unsubscribe = reduced ? subscribeProgress(loop.wake) : undefined;   // a still scene follows the scroll

    const onResize = () => {
      w = mount.clientWidth || 1;
      h = mount.clientHeight || 1;
      renderer.setSize(w, h);
      mgr.resize(w, h);
      loop.wake();
    };
    const ro = new ResizeObserver(onResize);
    ro.observe(mount);

    // pause RAF when the canvas scrolls offscreen (mobile stacked layout)
    const io = new IntersectionObserver((entries) => loop.setVisible(entries[0].isIntersecting), { threshold: 0 });
    io.observe(mount);

    return () => {
      loop.stop();
      unsubscribe?.();
      ro.disconnect();
      io.disconnect();
      if (hasHover) window.removeEventListener('mousemove', onMove);
      if (!reduced) mount.removeEventListener('pointerdown', onPointerDown);
      mgr.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === mount) mount.removeChild(renderer.domElement);
    };
  }, []);

  return <div ref={mountRef} className="pt-journey-stage" style={{ position: 'absolute', inset: 0 }} />;
}
