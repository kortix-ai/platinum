// A small three.js viewer for the brand's 3D models: one renderer per card,
// created when the card first scrolls into view and paused whenever it is
// offscreen. Orthographic camera at the homepage satellite's angle, a slow
// idle turn, drag to orbit (with inertia), and the same ink background the
// site uses. Reduced motion: one still frame, no idle turn.

import * as THREE from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';

export const INK = 0x0b0b0d;

export type Model = {
  /** Builds the model group (called once per viewer). */
  build: () => THREE.Group;
  /** Optional per-frame animation of the built group (t in seconds). */
  tick?: (g: THREE.Group, t: number) => void;
  /** Camera elevation in radians; default matches the homepage satellite. */
  pitch?: number;
};

/** Bounds of the visible parts only (hidden plumes and anchors don't count). */
function visibleBox(g: THREE.Object3D) {
  const box = new THREE.Box3();
  g.updateWorldMatrix(true, true);
  g.traverseVisible((o) => {
    const geo = (o as THREE.Mesh).geometry as THREE.BufferGeometry | undefined;
    if (!geo) return;
    geo.computeBoundingBox();
    if (geo.boundingBox) box.union(geo.boundingBox.clone().applyMatrix4(o.matrixWorld));
  });
  return box;
}

/** Fit an orthographic camera around a group's visible bounding sphere. */
function frame(cam: THREE.OrthographicCamera, g: THREE.Group, aspect: number, pad = 1.12) {
  const sphere = visibleBox(g).getBoundingSphere(new THREE.Sphere());
  const r = Math.max(0.001, sphere.radius) * pad;
  const halfH = aspect >= 1 ? r : r / aspect;
  const halfW = halfH * aspect;
  cam.left = -halfW; cam.right = halfW; cam.top = halfH; cam.bottom = -halfH;
  cam.near = -r * 10; cam.far = r * 10;
  cam.updateProjectionMatrix();
  return sphere.center;
}

export function mountViewer(canvas: HTMLCanvasElement, model: Model) {
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'low-power' });
  renderer.setClearColor(INK, 1);
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));

  const scene = new THREE.Scene();
  const rig = new THREE.Group();
  const group = model.build();
  rig.add(group);
  scene.add(rig);

  // centre the model on the origin so orbiting turns it in place
  const c = visibleBox(group).getCenter(new THREE.Vector3());
  group.position.sub(c);

  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 100);
  const pitch = model.pitch ?? 0.52;
  cam.position.set(0, Math.sin(pitch) * 10, Math.cos(pitch) * 10);
  cam.lookAt(0, 0, 0);

  let w = 1, h = 1;
  const resize = () => {
    const r = canvas.getBoundingClientRect();
    w = Math.max(1, Math.round(r.width)); h = Math.max(1, Math.round(r.height));
    renderer.setSize(w, h, false);
    frame(cam, rig as unknown as THREE.Group, w / h);
    dirty = true;
  };

  // idle yaw + drag-to-orbit with inertia
  let yaw = 0.7, tilt = 0, vYaw = 0, vTilt = 0, dragging = false, lx = 0, ly = 0;
  const down = (e: PointerEvent) => { dragging = true; lx = e.clientX; ly = e.clientY; canvas.setPointerCapture(e.pointerId); };
  const move = (e: PointerEvent) => {
    if (!dragging) return;
    vYaw = (e.clientX - lx) * 0.008; vTilt = (e.clientY - ly) * 0.006;
    yaw += vYaw; tilt = Math.max(-0.6, Math.min(0.6, tilt + vTilt));
    lx = e.clientX; ly = e.clientY; dirty = true;
  };
  const up = () => { dragging = false; };
  canvas.addEventListener('pointerdown', down);
  canvas.addEventListener('pointermove', move);
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointercancel', up);

  let visible = false, raf = 0, dirty = true, last = performance.now();
  const start = performance.now();
  const render = () => {
    rig.rotation.set(tilt, yaw, 0);
    renderer.render(scene, cam);
  };
  const loop = (now: number) => {
    raf = requestAnimationFrame(loop);
    if (!visible) return;
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    const animate = !reduce;
    if (animate) {
      if (!dragging) { yaw += 0.12 * dt + vYaw * 0.9; vYaw *= 0.92; vTilt *= 0.9; tilt *= 0.985; }
      model.tick?.(group, (now - start) / 1000);
      render();
    } else if (dirty) {
      model.tick?.(group, 4);
      render();
    }
    dirty = false;
  };

  const ro = new ResizeObserver(resize);
  ro.observe(canvas);
  const io = new IntersectionObserver(([e]) => { visible = e.isIntersecting; last = performance.now(); dirty = true; }, { rootMargin: '80px' });
  io.observe(canvas);
  resize();
  raf = requestAnimationFrame(loop);

  return {
    /** Render the current view at an exact size into a PNG and download it. */
    png(name: string, W = 2400, H = 1350) {
      const off = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
      off.setClearColor(INK, 1);
      off.setPixelRatio(1);
      off.setSize(W, H, false);
      const cam2 = cam.clone();
      frame(cam2, rig as unknown as THREE.Group, W / H, 1.25);
      off.render(scene, cam2);
      off.domElement.toBlob((b) => {
        if (b) download(b, name);
        off.dispose();
      }, 'image/png');
    },
    /** Export the model (lines, fills, points) as a binary glTF and download it. */
    glb(name: string) {
      const clone = group.clone(true);
      // glTF has no slot for custom shaders or sprites: drop them from the export
      const drop: THREE.Object3D[] = [];
      clone.traverse((o) => {
        const m = (o as THREE.Mesh).material as THREE.Material | undefined;
        if ((o as THREE.Sprite).isSprite || (m && (m as THREE.ShaderMaterial).isShaderMaterial)) drop.push(o);
      });
      drop.forEach((o) => o.parent?.remove(o));
      new GLTFExporter().parse(clone, (out) => {
        download(new Blob([out as ArrayBuffer], { type: 'model/gltf-binary' }), name);
      }, (err) => console.error('[brand] glb export failed', err), { binary: true });
    },
    dispose() {
      cancelAnimationFrame(raf); ro.disconnect(); io.disconnect();
      canvas.removeEventListener('pointerdown', down);
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointerup', up);
      canvas.removeEventListener('pointercancel', up);
      renderer.dispose();
    },
  };
}

function download(b: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(b);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
