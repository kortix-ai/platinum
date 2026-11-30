import type * as THREE from 'three';

export interface SceneBuildCtx {
  renderer: THREE.WebGLRenderer;
  env: THREE.Texture;
  width: number;
  height: number;
}

export interface PointerInfo {
  // normalised device coords in [-1, 1], y up
  x: number;
  y: number;
}

// One scene in the zoom journey. The manager owns the render loop and calls
// these. `local` is the scene's own progress within its scroll band [0,1];
// `mouse` is the shared lerped parallax vector; `t` is seconds since start,
// `dt` seconds since last frame.
export interface JourneyScene {
  readonly scene: THREE.Scene;
  readonly camera: THREE.Camera;

  build(ctx: SceneBuildCtx): void;
  update(local: number, mouse: PointerInfo, t: number, dt: number): void;

  // Per-scene grain weight 0..1 — the shared final pass reads the active
  // scene's value so e.g. the "through a microscope" atomic scene can crank
  // the dither/grain while the CAD satellite stays crisp.
  grain?: number;

  setActive?(active: boolean): void;
  onPointerDown?(p: PointerInfo): void;
  resize(width: number, height: number): void;
  dispose(): void;
}
