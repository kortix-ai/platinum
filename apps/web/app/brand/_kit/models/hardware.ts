// The hardware under every sandbox, as 3D models in the same CAD language as
// models.ts: platinum hairline edges over near-black fills, one light each.
//
//   cpu    a package: substrate, the lid with the square mark, BGA grid
//   gpu    a board: PCB, the die ringed by HBM stacks, two fans as rings
//   blade  a 1U node: sled, two sockets, DIMM rows, fans, front LEDs
//   rack   a rack of blades, status LEDs blinking as hosts take work

import * as THREE from 'three';
import type { Model } from './viewer';

const WHITE = 0xf2f2f5;
const LINE = 0xd8d8de;
const DIM = 0x8d8d96;
const FILL = 0x0d0d12;
const VIOLET = 0x8b7bff;

const lmat = (color: number, opacity = 1) => new THREE.LineBasicMaterial({ color, transparent: opacity < 1, opacity });
const fmat = () => new THREE.MeshBasicMaterial({ color: FILL, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });

function solid(w: number, h: number, d: number, color = WHITE, op = 0.95) {
  const g = new THREE.Group();
  g.add(new THREE.Mesh(new THREE.BoxGeometry(w, h, d), fmat()));
  g.add(new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(w, h, d)), lmat(color, op)));
  return g;
}

function segs(pts: THREE.Vector3[], color: number, op = 1) {
  return new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(pts), lmat(color, op));
}

/** A square outline in the XZ plane at height y. */
function sqXZ(cx: number, cz: number, s: number, y: number) {
  const h = s / 2;
  const p = [[-h, -h], [h, -h], [h, h], [-h, h]].map(([x, z]) => new THREE.Vector3(cx + x, y, cz + z));
  return [p[0], p[1], p[1], p[2], p[2], p[3], p[3], p[0]];
}

/** A ring in the XZ plane. */
function ringXZ(cx: number, cz: number, r: number, y: number, n = 48) {
  const out: THREE.Vector3[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2, b = ((i + 1) / n) * Math.PI * 2;
    out.push(new THREE.Vector3(cx + Math.cos(a) * r, y, cz + Math.sin(a) * r), new THREE.Vector3(cx + Math.cos(b) * r, y, cz + Math.sin(b) * r));
  }
  return out;
}

// ── CPU package ─────────────────────────────────────────────────────────────
function cpu(): THREE.Group {
  const g = new THREE.Group();
  const S = 3, T = 0.14;
  g.add(solid(S, T, S, LINE, 0.85));
  // the lid (IHS), bevelled by a second, slightly smaller top face
  const lid = solid(S * 0.78, 0.22, S * 0.78, WHITE, 0.95);
  lid.position.y = T / 2 + 0.11;
  g.add(lid);
  const top = T / 2 + 0.221;
  g.add(segs(sqXZ(0, 0, S * 0.7, top), DIM, 0.6));
  // the square mark engraved on the lid
  g.add(segs(sqXZ(0, 0, 0.9, top + 0.002), WHITE, 1));
  // SMD caps around the lid
  for (let i = 0; i < 10; i++) {
    const c = solid(0.1, 0.05, 0.05, DIM, 0.7);
    c.position.set(-S * 0.42 + (S * 0.84 * i) / 9, T / 2 + 0.025, S * 0.45);
    g.add(c);
  }
  // BGA grid underneath
  const balls: THREE.Vector3[] = [];
  const n = 18;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const x = -S * 0.45 + (S * 0.9 * i) / (n - 1), z = -S * 0.45 + (S * 0.9 * j) / (n - 1);
    balls.push(new THREE.Vector3(x, -T / 2 - 0.04, z));
  }
  const bg = new THREE.BufferGeometry().setFromPoints(balls);
  g.add(new THREE.Points(bg, new THREE.PointsMaterial({ color: LINE, size: 3, sizeAttenuation: false })));
  // pin-1 marker
  g.add(segs([new THREE.Vector3(-S / 2 + 0.1, T / 2 + 0.002, -S / 2 + 0.25), new THREE.Vector3(-S / 2 + 0.25, T / 2 + 0.002, -S / 2 + 0.1)], WHITE, 0.9));
  return g;
}

// ── GPU board ───────────────────────────────────────────────────────────────
function gpu(): THREE.Group {
  const g = new THREE.Group();
  const W = 5.2, D = 2.2;
  g.add(solid(W, 0.08, D, LINE, 0.8));
  // edge connector fingers
  const fingers: THREE.Vector3[] = [];
  for (let i = 0; i < 26; i++) { const x = -W * 0.32 + i * 0.09; fingers.push(new THREE.Vector3(x, -0.04, D / 2 + 0.002), new THREE.Vector3(x, 0.04, D / 2 + 0.002)); }
  g.add(segs(fingers, DIM, 0.8));
  // the package: interposer, die, HBM stacks around it
  const pk = solid(1.5, 0.08, 1.5, LINE, 0.85);
  pk.position.set(-0.9, 0.08, 0);
  g.add(pk);
  const die = solid(0.7, 0.1, 0.7, VIOLET, 1);
  die.position.set(-0.9, 0.17, 0);
  g.add(die);
  for (const [dx, dz] of [[-0.58, -0.36], [-0.58, 0.36], [0.58, -0.36], [0.58, 0.36], [0, -0.6], [0, 0.6]]) {
    const st = solid(0.26, 0.16, 0.26, WHITE, 0.9);
    st.position.set(-0.9 + dx, 0.2, dz);
    g.add(st);
  }
  // VRM row + two fans on a hairline shroud
  for (let i = 0; i < 8; i++) { const v = solid(0.16, 0.12, 0.16, DIM, 0.7); v.position.set(0.4 + i * 0.22, 0.1, -0.75); g.add(v); }
  const sh = 0.55;
  g.add(segs(sqXZ(1.35, 0.15, 1.9, sh), DIM, 0.35));
  for (const fx of [0.85, 1.85]) {
    for (const r of [0.42, 0.3, 0.08]) g.add(segs(ringXZ(fx, 0.15, r, sh), r === 0.42 ? WHITE : DIM, r === 0.42 ? 0.9 : 0.6));
    const blades: THREE.Vector3[] = [];
    for (let b = 0; b < 9; b++) { const a = (b / 9) * Math.PI * 2; blades.push(new THREE.Vector3(fx + Math.cos(a) * 0.08, sh, 0.15 + Math.sin(a) * 0.08), new THREE.Vector3(fx + Math.cos(a + 0.5) * 0.4, sh, 0.15 + Math.sin(a + 0.5) * 0.4)); }
    g.add(segs(blades, DIM, 0.55));
  }
  return g;
}

// ── 1U blade ────────────────────────────────────────────────────────────────
function blade(): THREE.Group {
  const g = new THREE.Group();
  const W = 4.4, H = 0.36, D = 6;
  // an open tray: a floor plate and hairline walls, so the parts read inside
  const plate = solid(W, 0.04, D, LINE, 0.85);
  plate.position.y = -H / 2;
  g.add(plate);
  g.add(new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(W, H, D)), lmat(LINE, 0.55)));
  const floor = -H / 2 + 0.02;
  // two sockets with heatsinks (fins)
  for (const x of [-1, 1]) {
    const hs = solid(0.9, 0.24, 0.9, WHITE, 0.95);
    hs.position.set(x, floor + 0.12, -0.6);
    g.add(hs);
    const fins: THREE.Vector3[] = [];
    for (let i = 0; i < 9; i++) { const z = -0.6 - 0.4 + i * 0.1; fins.push(new THREE.Vector3(x - 0.44, floor + 0.241, z), new THREE.Vector3(x + 0.44, floor + 0.241, z)); }
    g.add(segs(fins, DIM, 0.6));
    // DIMM rows either side of each socket
    for (const side of [-1, 1]) for (let k = 0; k < 6; k++) {
      const d = solid(0.04, 0.26, 1.1, DIM, 0.8);
      d.position.set(x + side * (0.6 + k * 0.07), floor + 0.13, -0.6);
      g.add(d);
    }
  }
  // fan wall
  for (let i = 0; i < 6; i++) { const f = solid(0.6, 0.3, 0.3, DIM, 0.6); f.position.set(-1.75 + i * 0.7, floor + 0.15, 1.1); g.add(f); }
  // front panel LEDs: the one lit is the violet one
  const leds: THREE.Mesh[] = [];
  for (let i = 0; i < 4; i++) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.06, 0.02), new THREE.MeshBasicMaterial({ color: i === 0 ? VIOLET : DIM }));
    m.position.set(W / 2 - 0.3 - i * 0.16, 0, -D / 2 - 0.011);
    g.add(m); leds.push(m);
  }
  g.userData.leds = leds;
  return g;
}

function bladeTick(g: THREE.Group, t: number) {
  const leds = g.userData.leds as THREE.Mesh[] | undefined;
  leds?.forEach((m, i) => ((m.material as THREE.MeshBasicMaterial).color.setHex(i === 0 || Math.sin(t * (2 + i) + i) > 0.6 ? VIOLET : DIM)));
}

// ── rack ────────────────────────────────────────────────────────────────────
const RACK_U = 16;
function rack(): THREE.Group {
  const g = new THREE.Group();
  const W = 2.4, H = 6, D = 2.2, uh = (H - 0.4) / RACK_U;
  // frame posts and rails
  for (const [x, z] of [[-W / 2, -D / 2], [W / 2, -D / 2], [-W / 2, D / 2], [W / 2, D / 2]]) {
    const p = solid(0.08, H, 0.08, LINE, 0.9);
    p.position.set(x, H / 2, z);
    g.add(p);
  }
  for (const y of [0.04, H - 0.04]) { const r = solid(W, 0.08, D, LINE, 0.7); r.position.y = y; g.add(r); }
  const leds: THREE.Mesh[] = [];
  for (let k = 0; k < RACK_U; k++) {
    const b = solid(W - 0.2, uh * 0.86, D - 0.2, k % 4 === 3 ? DIM : WHITE, k % 4 === 3 ? 0.45 : 0.8);
    b.position.y = 0.2 + uh * (k + 0.5);
    g.add(b);
    for (let l = 0; l < 3; l++) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.05, 0.02), new THREE.MeshBasicMaterial({ color: DIM }));
      m.position.set(W / 2 - 0.3 - l * 0.12, b.position.y, -D / 2 + 0.09);
      g.add(m); leds.push(m);
    }
  }
  g.userData.leds = leds;
  return g;
}

function rackTick(g: THREE.Group, t: number) {
  const leds = g.userData.leds as THREE.Mesh[] | undefined;
  leds?.forEach((m, i) => {
    const on = Math.sin(t * 1.3 + i * 2.17) > 0.82;
    const busy = Math.sin(t * 0.7 + i * 0.91) > 0.1;
    (m.material as THREE.MeshBasicMaterial).color.setHex(on ? VIOLET : busy ? LINE : DIM);
  });
}

export const HARDWARE_MODELS: { id: string; name: string; line: string; model: Model }[] = [
  { id: 'cpu', name: 'CPU', line: 'A package: the square mark on its lid.', model: { build: cpu, pitch: 0.5 } },
  { id: 'gpu', name: 'GPU', line: 'A board: the die ringed by memory, two fans.', model: { build: gpu, pitch: 0.55 } },
  { id: 'blade', name: 'Node', line: 'A 1U blade: two sockets, memory, one live LED.', model: { build: blade, tick: bladeTick, pitch: 0.5 } },
  { id: 'rack', name: 'Rack', line: 'Sixteen nodes; LEDs light as hosts take work.', model: { build: rack, tick: rackTick, pitch: 0.2 } },
];
