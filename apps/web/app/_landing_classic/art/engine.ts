// One WebGL renderer for all the product pictures: it draws whichever pictures are on screen and copies each into
// that picture's own 2D canvas, so five pictures cost one context. Client-only, loaded by stage.tsx through WebGLOnly.

import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { ELEV, VOX, ground } from './timeline';
import type { Tone, Voxel } from './models';

const TONES: Record<Exclude<Tone, 'g' | 'w'>, number> = { hi: 0xd9d8e4, mid: 0x9a98ab, low: 0x565366, ink: 0x14121d, v: 0xc4adff };
const ACCENT = new THREE.Color(0xa78bfa);
const SCREEN = new THREE.Color(0xe6e2f7);
const cell = new RoundedBoxGeometry(0.97, 0.97, 0.97, 2, 0.11);

let renderer: THREE.WebGLRenderer | null = null;
let users = 0;

/** A piece: its lit cells, its glowing cells, and a dial for the glow. */
export class Piece extends THREE.Group {
  private lit: THREE.InstancedMesh;
  private glow: THREE.InstancedMesh;
  private readonly all: { v: Voxel; mesh: THREE.InstancedMesh; i: number; order: number; fall: number }[] = [];
  private readonly glowMat = new THREE.MeshBasicMaterial({ transparent: true, toneMapped: false });
  private built = -1;

  constructor(voxels: Voxel[], scale = 1) {
    super();
    const isGlow = (v: Voxel) => v.c === 'g' || v.c === 'w';
    const a = voxels.filter((v) => !isGlow(v)), b = voxels.filter(isGlow);
    this.lit = new THREE.InstancedMesh(cell, new THREE.MeshStandardMaterial({ roughness: 0.52, metalness: 0.12 }), a.length);
    this.glow = new THREE.InstancedMesh(cell, this.glowMat, b.length);
    this.lit.castShadow = this.lit.receiveShadow = true;
    const col = new THREE.Color();
    const top = Math.max(...voxels.map((v) => v.y)) || 1;
    const put = (list: Voxel[], mesh: THREE.InstancedMesh) => list.forEach((v, i) => {
      // a few percent of variation per cell: a cast surface instead of a flat fill
      const n = ((Math.sin(v.x * 12.9 + v.y * 78.2 + v.z * 37.7) * 43758.5) % 1 + 1) % 1;
      if (v.c === 'g') col.copy(ACCENT); else if (v.c === 'w') col.copy(SCREEN);
      else col.setHex(TONES[v.c]).multiplyScalar(0.94 + n * 0.1);
      mesh.setColorAt(i, col);
      this.all.push({ v, mesh, i, order: v.o ?? (v.y / top) * 0.7 + n * 0.3, fall: v.o === undefined ? 5 : 0 });
    });
    put(a, this.lit); put(b, this.glow);
    this.add(this.lit, this.glow);
    this.scale.setScalar(scale);
    this.build(1);
  }

  set light(v: number) { this.glowMat.opacity = v; this.glow.visible = v > 0.01; }

  /** 0 = nothing there, 1 = complete: cells drop into place from the bottom up, or appear in their own order */
  build(p: number) {
    p = Math.min(1, Math.max(0, p));
    if (p === this.built) return;
    this.built = p;
    this.visible = p > 0;
    const m = new THREE.Matrix4();
    for (const { v, mesh, i, order, fall } of this.all) {
      const k = Math.min(1, Math.max(0, fall ? (p * 1.35 - order) / 0.35 : (p - order) / 0.04));
      const e = 1 - (1 - k) ** 3;
      m.makeScale(e, e, e).setPosition(v.x, v.y + (1 - e) * fall, v.z);
      mesh.setMatrixAt(i, m);
    }
    this.lit.instanceMatrix.needsUpdate = this.glow.instanceMatrix.needsUpdate = true;
  }
}

/** What a picture's 3D side is given. */
export type Stage3D = {
  /** adds a piece at a world point, or inside `group` */
  add: (v: Voxel[], scale?: number, x?: number, y?: number, z?: number, group?: THREE.Object3D) => Piece;
  /** adds a piece at a picture point */
  piece: (v: Voxel[], at: readonly [number, number], scale?: number) => Piece;
  group: (x?: number, y?: number, z?: number) => THREE.Group;
};
export type Build = (s: Stage3D) => (t: number, now: number) => void;

export function mountStage(canvas: HTMLCanvasElement, size: readonly [number, number], build: Build, c: readonly [number, number] = [size[0] / 2, size[1] / 2]) {
  if (!renderer) {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setClearColor(0, 0);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.12;
  }
  users++;
  const ctx = canvas.getContext('2d')!;
  const scene = new THREE.Scene();
  const cam = new THREE.OrthographicCamera(-c[0] / VOX, (size[0] - c[0]) / VOX, c[1] / VOX, (c[1] - size[1]) / VOX, 1, 500);
  cam.position.set(Math.SQRT1_2 * Math.cos(ELEV), Math.sin(ELEV), Math.SQRT1_2 * Math.cos(ELEV)).multiplyScalar(200);
  cam.lookAt(0, 0, 0);

  scene.add(new THREE.HemisphereLight(0xcfc8ff, 0x1b1530, 1.1));
  const key = new THREE.DirectionalLight(0xffffff, 2.7);
  key.position.set(-26, 74, 58);
  key.castShadow = true;
  key.shadow.mapSize.setScalar(size[0] > 300 ? 2048 : 512);
  key.shadow.radius = 5;
  key.shadow.bias = -0.0006;
  key.shadow.normalBias = 0.06;
  Object.assign(key.shadow.camera, { left: -95, right: 95, top: 80, bottom: -80, near: 1, far: 260 });
  const rim = new THREE.DirectionalLight(0x9a7dff, 1.5);
  rim.position.set(70, 26, -30);
  scene.add(key, rim);
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(400, 400), new THREE.ShadowMaterial({ opacity: 0.5 }));
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  scene.add(floor);

  const add: Stage3D['add'] = (v, scale = 1, x = 0, y = 0, z = 0, group = scene) => {
    const p = new Piece(v, scale);
    p.position.set(x, y, z);
    group.add(p);
    return p;
  };
  const update = build({
    add,
    piece(v, at, scale) { const [x, z] = ground(at[0], at[1], c); return add(v, scale, x, 0, z); },
    group(x = 0, y = 0, z = 0) { const g = new THREE.Group(); g.position.set(x, y, z); scene.add(g); return g; },
  });

  return {
    draw(t: number, now: number) {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr);
      if (!w || !h || !renderer) return;
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      const buf = renderer.domElement;
      if (buf.width < w || buf.height < h) renderer.setSize(Math.max(w, buf.width), Math.max(h, buf.height), false);
      update(t, now);
      renderer.setViewport(0, 0, w, h);
      renderer.setScissor(0, 0, w, h);
      renderer.setScissorTest(true);
      renderer.render(scene, cam);
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(buf, 0, buf.height - h, w, h, 0, 0, w, h);
    },
    dispose() {
      scene.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.geometry && m.geometry !== cell) m.geometry.dispose();
        if (m.material) (m.material as THREE.Material).dispose();
        if ((o as THREE.InstancedMesh).isInstancedMesh) (o as THREE.InstancedMesh).dispose();
      });
      key.shadow.map?.dispose();
      if (--users === 0) { renderer?.dispose(); renderer = null; }
    },
  };
}
