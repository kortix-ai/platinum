// One journey scene on its own canvas: the landing's own SceneManager (same studio environment, bloom and grain
// present pass), with that one scene registered. /design-system's 3D viewer mounts it, and
// scripts/build-brand-3d.mjs renders the stills through it, so a still is what the live scene draws.
//
// The landing drives a scene by the master scroll progress; here a point s (0..1) through the scene's own bands
// does (bands.ts sceneProgress). The satellite reads the shared journey store itself (its arc spans two bands),
// so setPoint also writes the store; nothing else on /design-system reads it except the backdrop, which fades
// over the atomic band exactly as on the landing.

import * as THREE from 'three';
import { SceneManager } from './scene-manager';
import { SatelliteScene } from './scene1-satellite';
import { MolecularScene } from './scene3-molecular';
import { AtomicScene } from './scene4-atomic';
import { QuarkScene } from './scene5-quark';
import { PlanckScene } from './scene6-planck';
import type { JourneyScene } from './types';
import { sceneProgress, type SceneKey } from './bands';
import { setProgress } from '../journey-store';
import { frameLoop } from '../motion';

const MAKE: Record<SceneKey, () => JourneyScene> = {
  satellite: () => new SatelliteScene(),
  molecular: () => new MolecularScene(),
  atomic: () => new AtomicScene(),
  quark: () => new QuarkScene(),
  planck: () => new PlanckScene(),
};

export type Specimen = {
  /** Move to point s (0..1) through the scene's own bands. */
  setPoint(s: number): void;
  resize(width: number, height: number): void;
  setVisible(on: boolean): void;
  /** The pointer over the stage, -1..1 with y up: the parallax the landing gets from the mouse. Ignored when reduced. */
  setPointer(x: number, y: number): void;
  /** A click on the stage at -1..1: the landing's click burst (the quarks' pair flash). Ignored when reduced. */
  pointerDown(x: number, y: number): void;
  /**
   * The scene as it stands, as a PNG with its transparency: the present pass writes coverage into alpha, so
   * nothing but the scene is opaque (no field, no vignette). Drawn and read in one task, which is when a WebGL
   * canvas without preserveDrawingBuffer still holds the frame.
   */
  snapshot(): Promise<Blob | null>;
  dispose(): void;
};

export function mountSpecimen(
  canvas: HTMLCanvasElement,
  key: SceneKey,
  { width, height, dpr = 1, s = 0, reduced = false }: { width: number; height: number; dpr?: number; s?: number; reduced?: boolean },
): Specimen {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: true, premultipliedAlpha: false, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(dpr, 2));
  renderer.setSize(width, height, false);
  renderer.setClearColor(0x000000, 0);   // transparent: the violet field shows through, as on the landing
  renderer.toneMapping = THREE.NoToneMapping;   // the present pass does ACES + sRGB
  renderer.autoClear = false;

  // One scene, so the manager's progress is the scene's own: band index 0 of 1, no crossfade. The satellite's
  // update reads the global store for its arc, which setPoint keeps in step.
  const mgr = new SceneManager(renderer, width, height);
  mgr.register(MAKE[key]());

  let local = s;
  const apply = () => setProgress(sceneProgress(key, local));
  apply();
  const mouse = { x: 0, y: 0 };
  let last = { t: 0, dt: 0 };
  const loop = frameLoop(reduced, (t, dt) => {
    last = { t, dt };
    mgr.update(local, mouse, t, dt);
    mgr.render();
  });

  return {
    setPoint(v) {
      local = Math.min(1, Math.max(0, v));
      apply();
      loop.wake();
    },
    resize(w, h) {
      renderer.setSize(w, h, false);
      mgr.resize(w, h);
      loop.wake();
    },
    setVisible(on) {
      loop.setVisible(on);
    },
    setPointer(x, y) {
      if (reduced) return;   // parallax is motion
      mouse.x = x;
      mouse.y = y;
    },
    pointerDown(x, y) {
      if (reduced) return;   // so is the click burst
      mgr.pointerDown({ x, y });
    },
    snapshot() {
      mgr.update(local, mouse, last.t, 0);
      mgr.render();
      return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    },
    dispose() {
      loop.stop();
      mgr.dispose();
      renderer.dispose();
    },
  };
}
