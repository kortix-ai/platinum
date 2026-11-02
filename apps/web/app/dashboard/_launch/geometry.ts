// The launch site as a CAD wireframe — the same drawing language as the
// landing's satellite (scene1-satellite.ts): platinum hairline edges over
// near-black fills, so solid parts hide the lines behind them and the open
// lattice of the tower stays see-through.
//
// Everything is built ONCE into three static buffers:
//   lines  — x,y,z,sil + rgba. `sil` ≠ 0 marks a cylinder silhouette vertex:
//            the vertex shader pushes it sideways by `sil` along the camera's
//            right vector, so vertical cylinders keep a true outline under
//            mouse parallax without rebuilding geometry.
//   fills  — x,y,z,shade. Opaque dark faces (depth only, plus the exhaust
//            glow tint in the shader).
//   label  — x,y,z,u,v. The PLATINUM stencil wrapped on the booster.
//
// Units are metres. Ground is y = 0, the stack axis is x = z = 0, and the
// proportions follow the reference launch photo: tower left of the stack,
// catch arms reaching across the ship, ship QD arm at the ship's aft end.

import type { V3 } from './math';

export type RGBA = [number, number, number, number]; // rgb 0..255, alpha 0..1

const hex = (h: number, a: number): RGBA => [(h >> 16) & 255, (h >> 8) & 255, h & 255, a];

// the satellite's tones: WHITE f2f2f5, LINE d8d8de, DIM 8d8d96
export const INK = {
  white: hex(0xf2f2f5, 0.95),
  line: hex(0xd8d8de, 0.8),
  mid: hex(0xbcbcc4, 0.56),
  dim: hex(0x8d8d96, 0.46),
  faint: hex(0x8d8d96, 0.26),
  brace: hex(0xa4a4ae, 0.36),
  grid: hex(0x7a7a88, 0.4),
};

export const STACK = {
  r: 4.5,
  boosterBot: 24,
  boosterTop: 95,
  ringTop: 97.5, // hot-stage ring
  shipTop: 136,
  tip: 148,
};
export const TOWER = { cx: -19, cz: 0, w: 12, h: 150 };
const ARM_FACE = TOWER.cx + TOWER.w / 2; // x = -13, the face the arms ride
export const ARM_Z = 5.6; // catch arms sit at z = ±ARM_Z
export const ARM_PIVOT_X = ARM_FACE + 1.6;
export const QD_PIVOT_X = ARM_FACE + 0.4;
// the exhaust column: engines → flame deflector. Its nearest point is the
// light source for the smoke, the fills and the lines.
export const PLUME = { top: [0, STACK.boosterBot - 0.4, 0] as V3, bot: [0, 1.2, 0] as V3 };
// the left vapour column (deluge steam pushed up beside the tower)
export const COLUMN_BASE: V3 = [-33, 2, -3];

// Vertex ranges of one independently transformed part (site, an arm, the
// vehicle), in vertices, for drawArrays(first, count).
export interface Group { line0: number; lineN: number; fill0: number; fillN: number }

export class Geo {
  lp: number[] = [];
  lc: number[] = [];
  fp: number[] = [];
  label: number[] = [];
  groups: Record<string, Group> = {};
  private open: string | null = null;

  begin(name: string) {
    this.end();
    this.open = name;
    this.groups[name] = { line0: this.lp.length / 4, lineN: 0, fill0: this.fp.length / 4, fillN: 0 };
  }

  end() {
    if (!this.open) return;
    const gr = this.groups[this.open];
    gr.lineN = this.lp.length / 4 - gr.line0;
    gr.fillN = this.fp.length / 4 - gr.fill0;
    this.open = null;
  }

  seg(a: V3, b: V3, c: RGBA, silA = 0, silB = silA, aA = 1, aB = aA) {
    this.lp.push(a[0], a[1], a[2], silA, b[0], b[1], b[2], silB);
    this.lc.push(c[0], c[1], c[2], Math.round(c[3] * aA * 255), c[0], c[1], c[2], Math.round(c[3] * aB * 255));
  }

  poly(pts: V3[], c: RGBA, closed = false) {
    for (let i = 0; i < pts.length - 1; i++) this.seg(pts[i], pts[i + 1], c);
    if (closed && pts.length > 2) this.seg(pts[pts.length - 1], pts[0], c);
  }

  tri(a: V3, b: V3, c: V3, s = 1) {
    this.fp.push(a[0], a[1], a[2], s, b[0], b[1], b[2], s, c[0], c[1], c[2], s);
  }

  quad(a: V3, b: V3, c: V3, d: V3, s = 1) {
    this.tri(a, b, c, s);
    this.tri(a, c, d, s);
  }

  // 8 corners: 0-3 bottom loop, 4-7 top loop (same winding)
  hexa(p: V3[], c: RGBA | null, fill = true, s = 1) {
    if (c) {
      for (let i = 0; i < 4; i++) {
        this.seg(p[i], p[(i + 1) % 4], c);
        this.seg(p[4 + i], p[4 + ((i + 1) % 4)], c);
        this.seg(p[i], p[4 + i], c);
      }
    }
    if (fill) {
      this.quad(p[0], p[1], p[2], p[3], s);
      this.quad(p[4], p[5], p[6], p[7], s);
      for (let i = 0; i < 4; i++) {
        const j = (i + 1) % 4;
        this.quad(p[i], p[j], p[4 + j], p[4 + i], s);
      }
    }
  }

  // axis-aligned box (optionally yawed about its centre: local x → (cos, sin))
  box(c: V3, size: V3, col: RGBA | null, fill = true, yaw = 0) {
    const [hx, hy, hz] = [size[0] / 2, size[1] / 2, size[2] / 2];
    const cs = Math.cos(yaw), sn = Math.sin(yaw);
    const P = (x: number, y: number, z: number): V3 => [c[0] + x * cs - z * sn, c[1] + y, c[2] + x * sn + z * cs];
    this.hexa(
      [P(-hx, -hy, -hz), P(hx, -hy, -hz), P(hx, -hy, hz), P(-hx, -hy, hz), P(-hx, hy, -hz), P(hx, hy, -hz), P(hx, hy, hz), P(-hx, hy, hz)],
      col,
      fill,
    );
  }

  // a square beam from a to b (w across, h "up"), for chords and struts
  beam(a: V3, b: V3, w: number, h: number, col: RGBA | null, fill = true) {
    const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const L = Math.hypot(d[0], d[1], d[2]) || 1;
    const t = [d[0] / L, d[1] / L, d[2] / L];
    // u ⟂ t, as horizontal as possible; v = t × u
    let u = [-t[2], 0, t[0]];
    let ul = Math.hypot(u[0], u[2]);
    if (ul < 1e-4) { u = [1, 0, 0]; ul = 1; }
    u = [u[0] / ul, 0, u[2] / ul];
    const v = [t[1] * u[2] - t[2] * u[1], t[2] * u[0] - t[0] * u[2], t[0] * u[1] - t[1] * u[0]];
    const off = (p: V3, su: number, sv: number): V3 => [
      p[0] + u[0] * su * w / 2 + v[0] * sv * h / 2,
      p[1] + u[1] * su * w / 2 + v[1] * sv * h / 2,
      p[2] + u[2] * su * w / 2 + v[2] * sv * h / 2,
    ];
    this.hexa(
      [off(a, -1, -1), off(a, 1, -1), off(a, 1, 1), off(a, -1, 1), off(b, -1, -1), off(b, 1, -1), off(b, 1, 1), off(b, -1, 1)],
      col,
      fill,
    );
  }

  ring(cx: number, cz: number, y: number, r: number, col: RGBA, segs = 72) {
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * Math.PI * 2, a1 = ((i + 1) / segs) * Math.PI * 2;
      this.seg([cx + Math.cos(a0) * r, y, cz + Math.sin(a0) * r], [cx + Math.cos(a1) * r, y, cz + Math.sin(a1) * r], col);
    }
  }

  // vertical cylinder: side fill, weld rings, live silhouette
  cyl(cx: number, cz: number, r: number, y0: number, y1: number, sil: RGBA | null, rings: [number, RGBA][], fill = true, segs = 72) {
    if (fill) {
      for (let i = 0; i < segs; i++) {
        const a0 = (i / segs) * Math.PI * 2, a1 = ((i + 1) / segs) * Math.PI * 2;
        const p0: V3 = [cx + Math.cos(a0) * r, y0, cz + Math.sin(a0) * r];
        const p1: V3 = [cx + Math.cos(a1) * r, y0, cz + Math.sin(a1) * r];
        this.quad(p0, p1, [p1[0], y1, p1[2]], [p0[0], y1, p0[2]]);
      }
    }
    for (const [y, c] of rings) this.ring(cx, cz, y, r, c, segs);
    if (sil) {
      this.seg([cx, y0, cz], [cx, y1, cz], sil, r, r);
      this.seg([cx, y0, cz], [cx, y1, cz], sil, -r, -r);
    }
  }

  // disc / annulus cap (horizontal)
  cap(cx: number, cz: number, y: number, r0: number, r1: number, segs = 72) {
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * Math.PI * 2, a1 = ((i + 1) / segs) * Math.PI * 2;
      const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
      this.quad(
        [cx + c0 * r0, y, cz + s0 * r0],
        [cx + c1 * r0, y, cz + s1 * r0],
        [cx + c1 * r1, y, cz + s1 * r1],
        [cx + c0 * r1, y, cz + s0 * r1],
      );
    }
  }

  // surface of revolution from a [y, r] profile (bottom → top)
  revolve(cx: number, cz: number, prof: [number, number][], sil: RGBA, rings: [number, RGBA][], segs = 72, fill = true) {
    for (let k = 0; k < prof.length - 1; k++) {
      const [ya, ra] = prof[k], [yb, rb] = prof[k + 1];
      for (let i = 0; fill && i < segs; i++) {
        const a0 = (i / segs) * Math.PI * 2, a1 = ((i + 1) / segs) * Math.PI * 2;
        const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
        this.quad(
          [cx + c0 * ra, ya, cz + s0 * ra],
          [cx + c1 * ra, ya, cz + s1 * ra],
          [cx + c1 * rb, yb, cz + s1 * rb],
          [cx + c0 * rb, yb, cz + s0 * rb],
        );
      }
      this.seg([cx, ya, cz], [cx, yb, cz], sil, ra, rb);
      this.seg([cx, ya, cz], [cx, yb, cz], sil, -ra, -rb);
    }
    for (const [idx, c] of rings) {
      const [y, r] = prof[idx];
      this.ring(cx, cz, y, r, c, segs);
    }
  }
}

// polar helper around the stack axis
const pol = (r: number, th: number, y: number): V3 => [Math.cos(th) * r, y, Math.sin(th) * r];
const deg = (d: number) => (d * Math.PI) / 180;

function buildTower(g: Geo) {
  const { cx, cz, w, h } = TOWER;
  const hw = w / 2;
  const leg = 1.4;
  const inset = leg / 2;
  // four corner legs — the only solid members, so the lattice stays open
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    g.box([cx + sx * (hw - inset), h / 2, cz + sz * (hw - inset)], [leg, h, leg], INK.line);
  }
  // faces: front (+z), right (+x, carries the arms), back, left
  const P: [number, number][] = [
    [cx - hw + inset, cz + hw - inset],
    [cx + hw - inset, cz + hw - inset],
    [cx + hw - inset, cz - hw + inset],
    [cx - hw + inset, cz - hw + inset],
  ];
  const bays = 16;
  const bh = h / bays;
  for (let f = 0; f < 4; f++) {
    const a = P[f], b = P[(f + 1) % 4];
    const m: [number, number] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    g.seg([m[0], 0, m[1]], [m[0], h, m[1]], INK.dim);
    for (let i = 0; i < bays; i++) {
      const y0 = i * bh, y1 = (i + 1) * bh;
      g.seg([a[0], y1, a[1]], [b[0], y1, b[1]], INK.mid);
      // a mid-bay strut every other bay reads as the K-bracing in the photo
      if (i % 2 === 1) g.seg([a[0], (y0 + y1) / 2, a[1]], [b[0], (y0 + y1) / 2, b[1]], INK.faint);
      for (const [p, q] of [[a, m], [m, b]] as const) {
        g.seg([p[0], y0, p[1]], [q[0], y1, q[1]], INK.brace);
        g.seg([q[0], y0, q[1]], [p[0], y1, p[1]], INK.brace);
      }
    }
  }
  // carriage rails on the arm face
  for (const z of [-3.2, 3.2]) g.seg([cx + hw + 0.25, 4, z], [cx + hw + 0.25, h - 2, z], INK.dim);
  // crown + lightning mast
  g.box([cx, h + 1.6, cz], [w + 1.4, 3.2, w + 1.4], INK.line);
  g.box([cx + 2.2, h + 4.4, cz - 1.5], [3.4, 2.4, 3.4], INK.mid);
  const mx = cx + 0.6;
  g.seg([mx, h + 3.2, cz], [mx, h + 19, cz], INK.line);
  for (const [y, s] of [[h + 7, 1.6], [h + 11, 1.2], [h + 14.5, 0.8]] as const) {
    g.seg([mx - s, y, cz], [mx + s, y, cz], INK.dim);
  }
}

// the carriage the catch arms hang from — part of the fixed site
function buildCarriage(g: Geo) {
  const { w } = TOWER;
  const fx = ARM_FACE;
  const c0 = 122.5, c1 = 136.5;
  g.box([fx + 1.2, (c0 + c1) / 2, 0], [3.4, c1 - c0, w + 1.6], INK.line);
  for (const z of [-4.2, -1.4, 1.4, 4.2]) g.seg([fx + 2.95, c0 + 0.6, z], [fx + 2.95, c1 - 0.6, z], INK.dim);
  g.seg([fx + 2.95, (c0 + c1) / 2, -6.6], [fx + 2.95, (c0 + c1) / 2, 6.6], INK.dim);
}

// One catch arm in the plane z = const, pivoting about ARM_PIVOT_X. On launch
// both swing open (scene.ts) so the stack climbs clear of them.
function buildArm(g: Geo, z: number) {
  const fx = ARM_FACE;
  const xr = fx + 3.5; // root at the carriage
  const xt = 22.5; // tip, past the ship
  const yTop = 134;
  const yBr = 125.8, yBt = 130.8;
  g.beam([fx + 0.6, yTop, z], [xt, yTop, z], 1.5, 1.1, INK.line);
  g.beam([xr, yBr, z], [xt, yBt, z], 1.3, 0.9, INK.line);
  g.seg([xt, yTop, z], [xt, yBt, z], INK.line);
  const n = 8;
  for (let i = 0; i < n; i++) {
    const t = i / n, t1 = (i + 1) / n;
    const x = xr + (xt - xr) * t, x1 = xr + (xt - xr) * t1;
    const yb = yBr + (yBt - yBr) * t, yb1 = yBr + (yBt - yBr) * t1;
    g.seg([x, yb, z], [x, yTop, z], INK.mid);
    if (i % 2 === 0) g.seg([x, yb, z], [x1, yTop, z], INK.mid);
    else g.seg([x, yTop, z], [x1, yb1, z], INK.mid);
  }
  // catch rail on the inner face
  const zi = z > 0 ? z - 1.15 : z + 1.15;
  g.seg([xr + 6, yBr + 1.6, zi], [xt - 1, yBt - 0.4, zi], INK.dim);
  // the diagonal strut from the tower face up to the arm
  g.beam([fx + 0.6, 112.5, z], [fx + 10.5, 126.4, z], 0.9, 0.9, INK.line);
}

// the ship quick-disconnect arm, pivoting about QD_PIVOT_X; it swings back
// behind the tower before liftoff
function buildQdArm(g: Geo) {
  const fx = ARM_FACE;
  const x0 = fx + 0.4, x1 = -6.6;
  const y0 = 99.5, y1 = 105.8, z0 = -1.7, z1 = 1.7;
  g.box([(x0 + x1) / 2, (y0 + y1) / 2, 0], [x1 - x0, y1 - y0, z1 - z0], INK.line, false);
  const n = 4;
  for (let i = 0; i < n; i++) {
    const xa = x0 + ((x1 - x0) * i) / n, xb = x0 + ((x1 - x0) * (i + 1)) / n;
    g.seg([xa, y0, z1], [xb, y1, z1], INK.mid);
    g.seg([xa, y1, z1], [xa, y0, z1], INK.dim);
    g.seg([xa, y0, z0], [xb, y1, z0], INK.faint);
  }
  // the QD hood against the ship skin
  g.box([-5.55, 102.6, 0.3], [2.0, 5.2, 4.2], INK.line);
  // support knee under the arm
  g.beam([fx + 0.5, 92.5, 0], [fx + 4.6, 99.4, 0], 0.8, 0.8, INK.line);
}

function buildMount(g: Geo) {
  const rO = 10.6, rI = 5.6, y0 = 19.2, y1 = 22.6;
  // table: top annulus + outer wall, fills only where seen
  g.cap(0, 0, y1, rI, rO);
  g.cyl(0, 0, rO, y0, y1, INK.line, [[y0, INK.line], [y1, INK.line]]);
  g.ring(0, 0, y1, rI, INK.mid);
  // six legs down to the pad
  for (let k = 0; k < 6; k++) {
    const th = deg(30 + k * 60);
    const p = pol(8.7, th, y0 / 2);
    g.box(p, [2.4, y0, 2.4], INK.line, true, th);
  }
  // hold-down clamps around the booster skirt
  for (let k = 0; k < 12; k++) {
    const th = deg(k * 30 + 15);
    g.box(pol(5.95, th, y1 + 0.75), [0.8, 1.5, 0.9], INK.dim, true, th);
  }
  // pad slab outline
  g.box([0, 0.35, 0], [32, 0.7, 32], INK.dim, true);
}

// faces the base camera (yaw 17°): azimuth of the visible meridian
export const FACING = Math.atan2(Math.cos(deg(17)), Math.sin(deg(17)));

function buildStack(g: Geo) {
  const { r, boosterBot: b0, boosterTop: b1, ringTop, shipTop, tip } = STACK;

  // ── booster ───────────────────────────────────────────────────────────
  const rings: [number, RGBA][] = [[b0, INK.line], [b0 + 2.6, INK.mid], [b1, INK.line]];
  // weld seams on the stencil's pitch, phased so each PLATINUM letter sits
  // in its own panel between two seams — no seam ever crosses a letter
  for (let y = LABEL.y1; y > b0 + 4.5; y -= LABEL.pitch) rings.push([y, INK.faint]);
  g.cyl(0, 0, r, b0, b1, INK.white, rings);

  // raceway + chine
  {
    const th = deg(26);
    const n = [Math.cos(th), Math.sin(th)];
    const t = [-n[1], n[0]];
    const rr = r + 0.38;
    const a: V3 = [n[0] * rr, b0 + 1.2, n[1] * rr];
    const L = b1 - b0 - 2.2;
    g.hexa(
      [
        [a[0] - t[0] * 0.45 - n[0] * 0.38, a[1], a[2] - t[1] * 0.45 - n[1] * 0.38],
        [a[0] + t[0] * 0.45 - n[0] * 0.38, a[1], a[2] + t[1] * 0.45 - n[1] * 0.38],
        [a[0] + t[0] * 0.45 + n[0] * 0.38, a[1], a[2] + t[1] * 0.45 + n[1] * 0.38],
        [a[0] - t[0] * 0.45 + n[0] * 0.38, a[1], a[2] - t[1] * 0.45 + n[1] * 0.38],
        [a[0] - t[0] * 0.45 - n[0] * 0.38, a[1] + L, a[2] - t[1] * 0.45 - n[1] * 0.38],
        [a[0] + t[0] * 0.45 - n[0] * 0.38, a[1] + L, a[2] + t[1] * 0.45 - n[1] * 0.38],
        [a[0] + t[0] * 0.45 + n[0] * 0.38, a[1] + L, a[2] + t[1] * 0.45 + n[1] * 0.38],
        [a[0] - t[0] * 0.45 + n[0] * 0.38, a[1] + L, a[2] - t[1] * 0.45 + n[1] * 0.38],
      ],
      INK.dim,
    );
  }
  for (const th of [deg(142)]) {
    const p0 = pol(r, th, b0 + 2.8), p1 = pol(r, th, 61);
    const q0 = pol(r + 0.7, th, b0 + 4.2), q1 = pol(r + 0.7, th, 58.5);
    g.seg(p0, q0, INK.dim);
    g.seg(q0, q1, INK.mid);
    g.seg(q1, p1, INK.dim);
  }

  // grid fins — four, near the booster top
  for (const th of [deg(45), deg(135), deg(225), deg(315)]) {
    const rc = r + 2.25;
    const c = pol(rc, th, 91.6);
    g.box(c, [4.2, 0.95, 3.3], INK.line, true, th);
    // lattice on the top face
    const cs = Math.cos(th), sn = Math.sin(th);
    const P = (u: number, v: number): V3 => [c[0] + u * cs - v * sn, 91.6 + 0.48, c[2] + u * sn + v * cs];
    for (let k = 1; k < 5; k++) g.seg(P(-2.1, -1.65 + k * 0.66), P(2.1, -1.65 + k * 0.66), INK.faint);
    for (let k = 1; k < 5; k++) g.seg(P(-2.1 + k * 0.84, -1.65), P(-2.1 + k * 0.84, 1.65), INK.faint);
    // hinge block
    g.box(pol(r + 0.35, th, 91.6), [0.7, 1.6, 1.6], INK.dim, true, th);
  }

  // hot-stage ring (vented)
  g.cyl(0, 0, r, b1, ringTop, INK.white, [[b1 + 0.25, INK.mid], [ringTop - 0.25, INK.mid]]);
  for (let k = 0; k < 60; k++) {
    const th = (k / 60) * Math.PI * 2;
    g.seg(pol(r + 0.02, th, b1 + 0.45), pol(r + 0.02, th, ringTop - 0.45), INK.faint);
  }

  // ── ship ──────────────────────────────────────────────────────────────
  const srings: [number, RGBA][] = [[ringTop, INK.line], [shipTop, INK.dim]];
  for (let y = ringTop + 6.4; y < shipTop - 2; y += 6.4) srings.push([y, INK.faint]);
  g.cyl(0, 0, r, ringTop, shipTop, INK.white, srings);

  // blunt ogive nose: r = R·√(1 − (s/L)^1.85)
  const L = tip - shipTop;
  const noseR = (y: number) => r * Math.sqrt(Math.max(0, 1 - Math.pow(Math.min(1, (y - shipTop) / L), 1.85)));
  const prof: [number, number][] = [];
  const N = 18;
  for (let i = 0; i <= N; i++) {
    const t = 1 - Math.pow(1 - i / N, 1.6); // denser near the tip
    const y = shipTop + t * L;
    prof.push([y, Math.max(i === N ? 0 : 0.25, noseR(y))]);
  }
  g.revolve(0, 0, prof, INK.white, [[5, INK.faint], [10, INK.faint], [14, INK.faint]]);

  // flaps: aft pair (big) + forward pair on the nose. Hinge axis at ±x so
  // the right-hand aft flap stands out in profile like in the photo.
  const nose = (y: number) => Math.max(0.4, noseR(y));
  const flap = (th: number, root0: number, root1: number, tip0: number, tip1: number, span: number, rootR: (y: number) => number) => {
    const n = [Math.cos(th), Math.sin(th)];
    const t = [-n[1], n[0]];
    const hw = 0.34;
    const P = (rad: number, y: number, s: number): V3 => [n[0] * rad + t[0] * s * hw, y, n[1] * rad + t[1] * s * hw];
    const ra = rootR(root0), rb = rootR(root1);
    g.hexa(
      [P(ra, root0, -1), P(ra + span, tip0, -1), P(ra + span, tip0, 1), P(ra, root0, 1), P(rb, root1, -1), P(rb + span, tip1, -1), P(rb + span, tip1, 1), P(rb, root1, 1)],
      INK.line,
    );
    // hinge line
    g.seg(P(ra + 0.05, root0 + 0.5, 1.4), P(rb + 0.05, root1 - 0.5, 1.4), INK.dim);
  };
  const flat = () => r;
  for (const th of [deg(-8), deg(172)]) {
    flap(th, ringTop + 1.4, ringTop + 13.2, ringTop + 2.6, ringTop + 9.4, 3.4, flat);
    flap(th, shipTop + 1.2, shipTop + 7.4, shipTop + 3.2, shipTop + 6.9, 2.3, nose);
  }

  // ship QD port (faces the tower)
  g.box(pol(r + 0.15, deg(180), 102.6), [0.5, 3.6, 2.8], INK.mid, true, deg(180));
}

function buildFarm(g: Geo) {
  // vertical tanks, far left and behind — reads as depth, not detail
  for (const [x, z, rr, hh] of [[-78, -46, 4.4, 24], [-66, -54, 4.4, 27], [-55, -44, 3.6, 20], [-90, -60, 5.2, 30]] as const) {
    g.cyl(x, z, rr, 0, hh, INK.mid, [[0, INK.dim], [hh * 0.5, INK.faint], [hh, INK.dim]], false, 48);
    const dome: [number, number][] = [];
    for (let i = 0; i <= 6; i++) {
      const a = (i / 6) * (Math.PI / 2);
      dome.push([hh + Math.sin(a) * rr * 0.45, Math.max(0.2, Math.cos(a) * rr)]);
    }
    g.revolve(x, z, dome, INK.mid, [[3, INK.faint]], 48, false);
  }
  // horizontal tanks on saddles, nearer the camera
  for (const [x0, z, rr, len] of [[-104, -18, 2.6, 30], [-98, -10, 2.6, 30], [-92, -2, 2.6, 30]] as const) {
    const y = rr + 1.2;
    for (const xe of [x0, x0 + len]) {
      const pts: V3[] = [];
      for (let i = 0; i <= 32; i++) {
        const a = (i / 32) * Math.PI * 2;
        pts.push([xe, y + Math.sin(a) * rr, z + Math.cos(a) * rr]);
      }
      g.poly(pts, INK.dim);
    }
    g.seg([x0, y + rr, z], [x0 + len, y + rr, z], INK.mid);
    g.seg([x0, y - rr, z + 0.3], [x0 + len, y - rr, z + 0.3], INK.faint);
    g.seg([x0, y, z + rr], [x0 + len, y, z + rr], INK.faint);
    for (let i = 0; i < 24; i++) {
      const a0 = (i / 24) * Math.PI * 2, a1 = ((i + 1) / 24) * Math.PI * 2;
      g.quad(
        [x0, y + Math.sin(a0) * rr, z + Math.cos(a0) * rr],
        [x0 + len, y + Math.sin(a0) * rr, z + Math.cos(a0) * rr],
        [x0 + len, y + Math.sin(a1) * rr, z + Math.cos(a1) * rr],
        [x0, y + Math.sin(a1) * rr, z + Math.cos(a1) * rr],
      );
    }
    for (const xs of [x0 + 4, x0 + len - 4]) g.box([xs, 0.7, z], [1.2, 1.4, rr * 1.6], INK.faint, true);
  }
}

function buildMasts(g: Geo) {
  for (const [x, z, hh] of [[-122, -36, 74], [58, -80, 66]] as const) {
    g.seg([x, 0, z], [x, hh, z], INK.dim);
    g.seg([x - 0.9, 0, z], [x, hh * 0.92, z], INK.faint);
    g.seg([x + 0.9, 0, z], [x, hh * 0.92, z], INK.faint);
    g.box([x, hh + 0.6, z], [1.2, 1.2, 1.2], INK.dim, true);
  }
}

function buildGround(g: Geo) {
  // floor grid, fading out with distance from the pad (no hard far edge)
  const S = 10, X0 = -240, X1 = 240, Z0 = -170, Z1 = 230;
  const fade = (x: number, z: number) => {
    const d = Math.hypot(x * 0.8, z * 1.15);
    const t = Math.min(1, Math.max(0, (d - 40) / 190));
    return 1 - t * t * (3 - 2 * t);
  };
  for (let z = Z0; z <= Z1; z += S) {
    for (let x = X0; x < X1; x += S) {
      g.seg([x, 0.02, z], [x + S, 0.02, z], INK.grid, 0, 0, fade(x, z), fade(x + S, z));
    }
  }
  for (let x = X0; x <= X1; x += S) {
    for (let z = Z0; z < Z1; z += S) {
      g.seg([x, 0.02, z], [x, 0.02, z + S], INK.grid, 0, 0, fade(x, z), fade(x, z + S));
    }
  }
}

// PLATINUM stencil: upright letters stacked top → bottom down the booster's
// upper half (clear of the cloud), on a curved strip centred on the meridian
// that faces the base camera. LABEL is shared with the texture in scene.ts so
// the letters keep square pixels.
export const LABEL = { y0: 62.4, y1: 91.2, pitch: 3.6, half: deg(13), r: STACK.r + 0.03 };

function buildLabel(g: Geo) {
  const { y0, y1, half, r } = LABEL;
  const segs = 12;
  for (let i = 0; i < segs; i++) {
    const a0 = FACING - half + (2 * half * i) / segs;
    const a1 = FACING - half + (2 * half * (i + 1)) / segs;
    // azimuth grows toward screen-left, so u = 1 - i/segs runs left → right
    const u0 = 1 - i / segs, u1 = 1 - (i + 1) / segs;
    const p00 = pol(r, a0, y0), p10 = pol(r, a1, y0), p01 = pol(r, a0, y1), p11 = pol(r, a1, y1);
    g.label.push(
      ...p00, u0, 0, ...p10, u1, 0, ...p11, u1, 1,
      ...p00, u0, 0, ...p11, u1, 1, ...p01, u0, 1,
    );
  }
}

export function buildSite() {
  const g = new Geo();
  g.begin('site');
  buildGround(g);
  buildMount(g);
  buildTower(g);
  buildCarriage(g);
  buildFarm(g);
  buildMasts(g);
  g.begin('armFront');
  buildArm(g, ARM_Z);
  g.begin('armBack');
  buildArm(g, -ARM_Z);
  g.begin('qd');
  buildQdArm(g);
  g.begin('vehicle');
  buildStack(g);
  buildLabel(g);
  g.end();
  return {
    linePos: new Float32Array(g.lp),
    lineCol: new Uint8Array(g.lc),
    fillPos: new Float32Array(g.fp),
    label: new Float32Array(g.label),
    groups: g.groups as Record<'site' | 'armFront' | 'armBack' | 'qd' | 'vehicle', Group>,
  };
}
