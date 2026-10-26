// The brand's six 3D models, in the homepage satellite's CAD language:
// platinum hairline edges over near-black fills (so solids hide what is
// behind them), the violet accent used once per model.
//
//   compute  the live homepage's compute unit (scene1-satellite.ts, reused)
//   launch   the sign-in screen's launch stack + tower (geometry.ts, reused)
//   monolith a sandbox as a standing slab, its seam lit (ambient: monolith)
//   swarm    a fleet of sandboxes on three orbits around a planet
//   lattice  platinum's face-centred cubic crystal, one cell lit
//   cloud    a point cloud folding from a sphere into the mark (ambient: orbit-cloud)

import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { SatelliteScene } from '../../../_landing/journey/scene1-satellite';
import type { SceneBuildCtx } from '../../../_landing/journey/types';
import { buildSite } from '../../../dashboard/_launch/geometry';
import type { Model } from './viewer';

const WHITE = 0xf2f2f5;
const LINE = 0xd8d8de;
const DIM = 0x8d8d96;
const FILL = 0x0d0d12;
export const VIOLET = 0x8b7bff;

const lmat = (color: number, opacity = 1) => new THREE.LineBasicMaterial({ color, transparent: opacity < 1, opacity });
const fmat = () => new THREE.MeshBasicMaterial({ color: FILL, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });

/** A solid box: dark fill plus its hairline edges. */
function solid(w: number, h: number, d: number, color = WHITE, op = 0.95) {
  const g = new THREE.Group();
  g.add(new THREE.Mesh(new THREE.BoxGeometry(w, h, d), fmat()));
  g.add(new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(w, h, d)), lmat(color, op)));
  return g;
}

function polyline(pts: THREE.Vector3[], color: number, op = 1, closed = false) {
  const g = new THREE.BufferGeometry().setFromPoints(closed ? [...pts, pts[0]] : pts);
  return new THREE.Line(g, lmat(color, op));
}

// ── 1. the compute unit ─────────────────────────────────────────────────────

function compute(): THREE.Group {
  const s = new SatelliteScene();
  s.build({} as SceneBuildCtx);
  const sat = (s as unknown as { sat: THREE.Group }).sat;
  sat.parent?.remove(sat);
  // the engine's plume shader and glow sprites only make sense mid-journey
  sat.traverse((o) => {
    const m = (o as THREE.Mesh).material as THREE.Material | undefined;
    if ((o as THREE.Sprite).isSprite || (m && (m as THREE.ShaderMaterial).isShaderMaterial)) o.visible = false;
  });
  const g = new THREE.Group();
  g.add(sat);
  return g;
}

// ── 2. the launch stack ─────────────────────────────────────────────────────

function launch(): THREE.Group {
  const site = buildSite();
  const keep = (x: number, z: number) => Math.hypot(x + 9, z) < 34; // stack + tower, not the far farm
  const pos: number[] = [], col: number[] = [];
  for (let i = 0; i < site.linePos.length / 4; i += 2) {
    const a = i * 4, b = a + 4;
    const [ax, ay, az] = [site.linePos[a], site.linePos[a + 1], site.linePos[a + 2]];
    const [bx, by, bz] = [site.linePos[b], site.linePos[b + 1], site.linePos[b + 2]];
    if (!keep(ax, az) || !keep(bx, bz)) continue;
    pos.push(ax, ay, az, bx, by, bz);
    for (const k of [i, i + 1]) col.push(site.lineCol[k * 4] / 255, site.lineCol[k * 4 + 1] / 255, site.lineCol[k * 4 + 2] / 255, site.lineCol[k * 4 + 3] / 255);
  }
  const lg = new THREE.BufferGeometry();
  lg.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  lg.setAttribute('color', new THREE.Float32BufferAttribute(col, 4));
  const lines = new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true }));

  const fp: number[] = [];
  for (let i = 0; i < site.fillPos.length / 4; i += 3) {
    const tri = [0, 1, 2].map((k) => [site.fillPos[(i + k) * 4], site.fillPos[(i + k) * 4 + 1], site.fillPos[(i + k) * 4 + 2]]);
    if (tri.every(([x, , z]) => keep(x, z))) tri.forEach((p) => fp.push(...p));
  }
  const fg = new THREE.BufferGeometry();
  fg.setAttribute('position', new THREE.Float32BufferAttribute(fp, 3));
  const fills = new THREE.Mesh(fg, Object.assign(fmat(), { side: THREE.DoubleSide }));

  const g = new THREE.Group();
  g.add(fills, lines);
  // the accent: one violet band on the interstage, as on the brand's rocket plate
  const band = new THREE.Mesh(new THREE.CylinderGeometry(4.56, 4.56, 1.2, 48, 1, true), new THREE.MeshBasicMaterial({ color: VIOLET, side: THREE.DoubleSide }));
  band.position.y = 96.3;
  g.add(band);
  g.scale.setScalar(0.03);
  const out = new THREE.Group();
  out.add(g);
  return out;
}

// ── 3. the monolith ─────────────────────────────────────────────────────────

function monolith(): THREE.Group {
  const g = new THREE.Group();
  const W = 1.1, H = 3.2, D = 0.34;
  const slab = solid(W, H, D, WHITE, 0.95);
  slab.position.y = H / 2;
  g.add(slab);
  // a hairline grid etched into the front face
  const etch: THREE.Vector3[] = [];
  for (let i = 1; i < 4; i++) { const x = -W / 2 + (W * i) / 4; etch.push(new THREE.Vector3(x, 0.08, D / 2 + 0.002), new THREE.Vector3(x, H - 0.08, D / 2 + 0.002)); }
  for (let j = 1; j < 12; j++) { const y = (H * j) / 12; etch.push(new THREE.Vector3(-W / 2 + 0.04, y, D / 2 + 0.002), new THREE.Vector3(W / 2 - 0.04, y, D / 2 + 0.002)); }
  g.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(etch), lmat(DIM, 0.35)));
  // the lit seam down the face, the one accent
  g.add(polyline([new THREE.Vector3(0, 0.02, D / 2 + 0.004), new THREE.Vector3(0, H - 0.02, D / 2 + 0.004)], VIOLET, 1));
  // the mark, near the top
  const m = 0.34, cy = H - 0.42, z = D / 2 + 0.004;
  const sq = (s: number) => [new THREE.Vector3(-s / 2, cy - s / 2, z), new THREE.Vector3(s / 2, cy - s / 2, z), new THREE.Vector3(s / 2, cy + s / 2, z), new THREE.Vector3(-s / 2, cy + s / 2, z)];
  g.add(polyline(sq(m), WHITE, 1, true));
  // plinth and a floor grid
  const plinth = solid(2.0, 0.12, 1.2, LINE, 0.8);
  plinth.position.y = -0.06;
  g.add(plinth);
  const floor = new THREE.LineSegments(new THREE.WireframeGeometry(new THREE.PlaneGeometry(6, 6, 12, 12)), lmat(0x26262c, 0.6));
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -0.121;
  g.add(floor);
  return g;
}

// ── 4. the swarm ────────────────────────────────────────────────────────────

const ORBITS = [{ rx: 1.9, rz: 1.9, tilt: 0.42, n: 26, speed: 0.12 }, { rx: 2.6, rz: 2.6, tilt: -0.3, n: 36, speed: -0.08 }, { rx: 3.3, rz: 3.3, tilt: 0.12, n: 48, speed: 0.05 }];

function swarm(): THREE.Group {
  const g = new THREE.Group();
  // the planet: latitude and longitude rings, a dark core to hide the far side
  g.add(new THREE.Mesh(new THREE.SphereGeometry(0.98, 32, 16), fmat()));
  for (let i = -2; i <= 2; i++) {
    const y = (i / 3) * 1.0, r = Math.sqrt(1 - y * y);
    const pts = Array.from({ length: 65 }, (_, a) => new THREE.Vector3(Math.cos((a / 64) * Math.PI * 2) * r, y, Math.sin((a / 64) * Math.PI * 2) * r));
    g.add(polyline(pts, DIM, 0.6));
  }
  for (let i = 0; i < 6; i++) {
    const th = (i / 6) * Math.PI;
    const pts = Array.from({ length: 65 }, (_, a) => { const p = (a / 64) * Math.PI * 2; return new THREE.Vector3(Math.cos(p) * Math.cos(th), Math.sin(p), Math.cos(p) * Math.sin(th)); });
    g.add(polyline(pts, DIM, 0.45));
  }
  // three orbits of sandboxes; every ninth one lit
  ORBITS.forEach((o, oi) => {
    const ring = new THREE.Group();
    ring.rotation.x = o.tilt; ring.name = `orbit-${oi}`;
    const pts = Array.from({ length: 97 }, (_, a) => new THREE.Vector3(Math.cos((a / 96) * Math.PI * 2) * o.rx, 0, Math.sin((a / 96) * Math.PI * 2) * o.rz));
    ring.add(polyline(pts, LINE, 0.22));
    const boxes: THREE.BufferGeometry[] = [], fills: THREE.BufferGeometry[] = [], lit: THREE.BufferGeometry[] = [];
    for (let i = 0; i < o.n; i++) {
      const a = (i / o.n) * Math.PI * 2;
      const m = new THREE.Matrix4().makeRotationY(-a).setPosition(Math.cos(a) * o.rx, 0, Math.sin(a) * o.rz);
      const box = new THREE.BoxGeometry(0.11, 0.11, 0.11).applyMatrix4(m);
      fills.push(box);
      (i % 9 === 4 ? lit : boxes).push(new THREE.EdgesGeometry(new THREE.BoxGeometry(0.11, 0.11, 0.11)).applyMatrix4(m));
    }
    ring.add(new THREE.Mesh(mergeGeometries(fills), fmat()));
    ring.add(new THREE.LineSegments(mergeGeometries(boxes), lmat(WHITE, 0.95)));
    if (lit.length) ring.add(new THREE.LineSegments(mergeGeometries(lit), lmat(VIOLET)));
    g.add(ring);
  });
  return g;
}

function swarmTick(g: THREE.Group, t: number) {
  ORBITS.forEach((o, i) => { const r = g.getObjectByName(`orbit-${i}`); if (r) r.rotation.y = t * o.speed; });
}

// ── 5. the lattice ──────────────────────────────────────────────────────────

function lattice(): THREE.Group {
  const n = 2, g = new THREE.Group();
  const atoms: THREE.Vector3[] = [];
  const seen = new Set<string>();
  const add = (x: number, y: number, z: number) => { const k = `${x},${y},${z}`; if (!seen.has(k)) { seen.add(k); atoms.push(new THREE.Vector3(x - n / 2, y - n / 2, z - n / 2)); } };
  for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) for (let k = 0; k <= n; k++) {
    add(i, j, k);
    if (i < n && j < n) add(i + 0.5, j + 0.5, k);
    if (i < n && k < n) add(i + 0.5, j, k + 0.5);
    if (j < n && k < n) add(i, j + 0.5, k + 0.5);
  }
  const bonds: THREE.Vector3[] = [];
  for (let a = 0; a < atoms.length; a++) for (let b = a + 1; b < atoms.length; b++) {
    if (Math.abs(atoms[a].distanceToSquared(atoms[b]) - 0.5) < 1e-6) bonds.push(atoms[a], atoms[b]);
  }
  g.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(bonds), lmat(LINE, 0.38)));
  // atoms as small solid cubes: the brand draws in squares
  const fills: THREE.BufferGeometry[] = [], edges: THREE.BufferGeometry[] = [];
  for (const p of atoms) {
    const m = new THREE.Matrix4().setPosition(p);
    fills.push(new THREE.BoxGeometry(0.11, 0.11, 0.11).applyMatrix4(m));
    edges.push(new THREE.EdgesGeometry(new THREE.BoxGeometry(0.11, 0.11, 0.11)).applyMatrix4(m));
  }
  g.add(new THREE.Mesh(mergeGeometries(fills), fmat()));
  g.add(new THREE.LineSegments(mergeGeometries(edges), lmat(WHITE)));
  // one unit cell lit: the running sandbox
  const cell = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)), lmat(VIOLET));
  cell.position.set(0.5, 0.5, -0.5);
  g.add(cell);
  return g;
}

// ── 6. the mark cloud ───────────────────────────────────────────────────────

const CLOUD_N = 2200;

function cloudTargets() {
  const sphere = new Float32Array(CLOUD_N * 3), mark = new Float32Array(CLOUD_N * 3);
  let s = 7;
  const rnd = () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296);
  const ga = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < CLOUD_N; i++) {
    const y = 1 - (i / (CLOUD_N - 1)) * 2, r = Math.sqrt(1 - y * y);
    sphere.set([Math.cos(ga * i) * r * 1.6, y * 1.6, Math.sin(ga * i) * r * 1.6], i * 3);
    // the square mark: a filled 3×3 square, a little depth
    const x = (rnd() - 0.5) * 3, yy = (rnd() - 0.5) * 3;
    mark.set([x, yy, (rnd() - 0.5) * 0.18], i * 3);
  }
  return { sphere, mark };
}

function cloud(): THREE.Group {
  const { sphere } = cloudTargets();
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(sphere.slice(), 3));
  const col = new Float32Array(CLOUD_N * 3);
  for (let i = 0; i < CLOUD_N; i++) {
    const lit = i % 37 === 0;
    col.set(lit ? [0x8b / 255, 0x7b / 255, 1] : [0.92, 0.92, 0.94], i * 3);
  }
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  const pts = new THREE.Points(geo, new THREE.PointsMaterial({ size: 2.2, sizeAttenuation: false, vertexColors: true, transparent: true, opacity: 0.9 }));
  pts.name = 'cloud';
  const g = new THREE.Group();
  g.add(pts);
  return g;
}

let targets: ReturnType<typeof cloudTargets> | null = null;
function cloudTick(g: THREE.Group, t: number) {
  targets ??= cloudTargets();
  const pts = g.getObjectByName('cloud') as THREE.Points | undefined;
  if (!pts) return;
  // 10 s cycle: hold the sphere, fold into the mark, hold, unfold
  const c = (t % 10) / 10;
  const k = c < 0.3 ? 0 : c < 0.5 ? (c - 0.3) / 0.2 : c < 0.8 ? 1 : 1 - (c - 0.8) / 0.2;
  const e = k * k * (3 - 2 * k);
  const a = pts.geometry.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < CLOUD_N * 3; i++) a.array[i] = targets.sphere[i] + (targets.mark[i] - targets.sphere[i]) * e;
  a.needsUpdate = true;
}

export const MODELS: { id: string; name: string; line: string; model: Model }[] = [
  { id: 'compute-unit', name: 'Compute unit', line: 'The homepage satellite: one sandbox, as hardware.', model: { build: compute } },
  { id: 'launch', name: 'Launch', line: 'The sign-in stack on its tower.', model: { build: launch, pitch: 0.22 } },
  { id: 'monolith', name: 'Monolith', line: 'A sandbox, standing: sealed, one lit seam.', model: { build: monolith, pitch: 0.3 } },
  { id: 'swarm', name: 'Swarm', line: 'A fleet of sandboxes on three orbits.', model: { build: swarm, tick: swarmTick, pitch: 0.42 } },
  { id: 'lattice', name: 'Lattice', line: 'Face-centred cubic platinum; one cell running.', model: { build: lattice } },
  { id: 'mark-cloud', name: 'Mark cloud', line: 'A point cloud folding from a sphere into the mark.', model: { build: cloud, tick: cloudTick, pitch: 0.15 } },
];
