// One WebGL renderer for all the product pictures: it draws whichever pictures are on screen and copies each into
// that picture's own 2D canvas, so five pictures cost one context. Client-only, loaded by stage.tsx through WebGLOnly.

import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { ELEV, VOX, ground } from './timeline';
import type { Block, Tone } from './models';

const ACCENT = new THREE.Color(0x8a66f5), LIGHT = new THREE.Color(0xdcdce0);
const TONES: Record<Tone, number> = { hi: 0xdcdce0, mid: 0xa8a8ae, low: 0x5a5a61, ink: 0x101013, v: 0x8a66f5, g: 0xa78bfa, w: 0xf1f1f4 };

let renderer: THREE.WebGLRenderer | null = null;
let users = 0;

/** a block's shape: a softly rounded box, or a disc with the same soft edge */
function shape({ w, h, d, r }: Block) {
  if (!r) return new RoundedBoxGeometry(w, h, d, 4, Math.min(1, Math.min(w, h, d) * 0.3));
  const e = Math.min(1, h * 0.3), pts = [new THREE.Vector2(0, -h / 2)];
  for (const [cy, a0] of [[-h / 2 + e, -Math.PI / 2], [h / 2 - e, 0]]) for (let i = 0; i <= 6; i++) {
    const a = a0 + (i / 6) * (Math.PI / 2);
    pts.push(new THREE.Vector2(r - e + Math.cos(a) * e, cy + Math.sin(a) * e));
  }
  pts.push(new THREE.Vector2(0, h / 2));
  return new THREE.LatheGeometry(pts, 72);
}

/** A piece: its blocks, how much of it is there, and what colour it has turned. */
export class Piece extends THREE.Group {
  private readonly parts: { b: Block; mesh: THREE.Mesh; mat: THREE.MeshStandardMaterial | THREE.MeshBasicMaterial }[];

  constructor(blocks: Block[], scale = 1) {
    super();
    this.parts = blocks.map((b) => {
      const unlit = b.c === 'g' || b.c === 'w';
      const mat = unlit ? new THREE.MeshBasicMaterial({ color: TONES[b.c], transparent: true, toneMapped: false }) : new THREE.MeshStandardMaterial({ color: TONES[b.c], roughness: 0.75 });
      const mesh = new THREE.Mesh(shape(b), mat);
      mesh.castShadow = mesh.receiveShadow = !unlit;
      this.add(mesh);
      return { b, mesh, mat };
    });
    this.scale.setScalar(scale);
    this.build(1);
  }

  /** 0 = its own grey, 1 = the accent, or plain light */
  tint(k: number, light = false) {
    k = Math.min(1, Math.max(0, k));
    for (const { b, mat } of this.parts) if (mat instanceof THREE.MeshStandardMaterial) {
      mat.color.setHex(TONES[b.c]).lerp(light ? LIGHT : ACCENT, k);
      mat.emissive.copy(ACCENT).multiplyScalar(light ? 0 : k * 0.3);
    }
  }
  /** 0 = nothing there, 1 = complete; blocks with `grow` get longer, the rest are simply there */
  build(p: number) {
    this.visible = p > 0;
    for (const { b, mesh } of this.parts) {
      const k = b.grow ? Math.min(1, Math.max(0, (p - (b.from ?? 0)) / (b.len ?? 1))) : 1;
      mesh.visible = k > 0;
      const kx = b.grow === 'x' ? Math.max(k, 0.001) : 1, ky = b.grow === 'y' ? Math.max(k, 0.001) : 1;
      mesh.scale.set(kx, ky, 1);
      mesh.position.set(b.x - (b.w / 2) * (1 - kx), b.y + (b.h / 2) * ky, b.z);
    }
  }
}

/** What a picture's 3D side is given. */
export type Stage3D = {
  /** adds a piece at a world point, or inside `group` */
  add: (v: Block[], scale?: number, x?: number, y?: number, z?: number, group?: THREE.Object3D) => Piece;
  /** adds a piece at a picture point */
  piece: (v: Block[], at: readonly [number, number], scale?: number) => Piece;
  group: (x?: number, y?: number, z?: number) => THREE.Group;
  /** lays a white version of an image flat, facing up, inside `group` */
  decal: (src: string, size: number, y: number, group: THREE.Object3D) => void;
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

  scene.add(new THREE.HemisphereLight(0xffffff, 0x55555c, 1.15));
  const key = new THREE.DirectionalLight(0xffffff, 2.3);
  key.position.set(-26, 74, 58);
  key.castShadow = true;
  key.shadow.mapSize.setScalar(size[0] > 300 ? 2048 : 512);
  key.shadow.radius = 8;
  key.shadow.bias = -0.0006;
  key.shadow.normalBias = 0.06;
  Object.assign(key.shadow.camera, { left: -95, right: 95, top: 80, bottom: -80, near: 1, far: 260 });
  scene.add(key);
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(400, 400), new THREE.ShadowMaterial({ opacity: 0.32 }));
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  scene.add(floor);

  const add: Stage3D['add'] = (v, scale = 1, x = 0, y = 0, z = 0, group = scene) => {
    const p = new Piece(v, scale);
    p.position.set(x, y, z);
    group.add(p);
    return p;
  };
  const textures: THREE.Texture[] = [];
  let last: [number, number] | null = null;
  const update = build({
    add,
    piece(v, at, scale) { const [x, z] = ground(at[0], at[1], c); return add(v, scale, x, 0, z); },
    group(x = 0, y = 0, z = 0) { const g = new THREE.Group(); g.position.set(x, y, z); scene.add(g); return g; },
    decal(src, size, y, group) {
      const img = new Image();
      img.onload = () => {
        const el = document.createElement('canvas');
        el.width = el.height = 256;
        const c2 = el.getContext('2d')!, k = 256 / Math.max(img.width, img.height);
        c2.drawImage(img, (256 - img.width * k) / 2, (256 - img.height * k) / 2, img.width * k, img.height * k);
        c2.globalCompositeOperation = 'source-in';
        c2.fillStyle = '#f1f1f4';
        c2.fillRect(0, 0, 256, 256);
        const map = new THREE.CanvasTexture(el);
        map.colorSpace = THREE.SRGBColorSpace;
        map.anisotropy = 8;
        const m = new THREE.Mesh(new THREE.PlaneGeometry(size, size), new THREE.MeshBasicMaterial({ map, transparent: true, toneMapped: false }));
        m.rotation.x = -Math.PI / 2;
        m.position.y = y;
        group.add(m);
        textures.push(map);
        if (last) draw(...last);
      };
      img.src = src;
    },
  });

  function draw(t: number, now: number) {
    last = [t, now];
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
  }

  return {
    draw,
    dispose() {
      last = null;
      textures.forEach((x) => x.dispose());
      scene.traverse((o) => {
        const m = o as THREE.Mesh;
        m.geometry?.dispose();
        if (m.material) (m.material as THREE.Material).dispose();
      });
      key.shadow.map?.dispose();
      if (--users === 0) { renderer?.dispose(); renderer = null; }
    },
  };
}
