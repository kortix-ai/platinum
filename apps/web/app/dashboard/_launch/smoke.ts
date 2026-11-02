// Exhaust-cloud simulation. Every puff position is closed-form, so the CPU
// work per frame is a few hundred sin/exp calls and one ~25 KB buffer upload —
// no integration error, no fluid solver, no per-frame allocation.
//
// The cloud is ONE body: a vortex ring lying on the pad around the stack (a
// reversed mushroom — the jet drives down, the exhaust spreads out along the
// ground and rolls back up and over itself). The ring is a fixed population
// of puffs that never die: a dense core along the ring's tube and a skin of
// lumps riding its surface. The whole tube keeps turning — up the outer
// face, inward across the top toward the stack, down the inner face, out
// along the ground — so the heads on the silhouette roll over themselves
// forever while the cloud stays one continuous mass.
//
// Short-lived emitters around it:
//   blast   — the ignition (and liftoff) let-go: puffs racing out along the
//             pad that dissolve once the ring has formed
//   boil    — the fireball churning at the jet's foot, feeding the ring
//   column  — deluge steam shoved up beside the tower (the tall left plume)
//
// The renderer splats each puff as a noise-eroded sphere into a depth-tested
// height field; this file only decides where puffs are, how big, how dense,
// how hot.

import { COLUMN_BASE } from './geometry';
import { rng } from './math';

export const CAP = 768;
// x, y, z, radius, density, heat, rotation, fade·255 + seed. The shader
// splits the last one: the integer part is the puff's fade (it erodes fading
// puffs into wisps), the fraction its noise seed.
export const STRIDE = 8;

const BLAST = 0, COLUMN = 1, BOIL = 2;

// the base camera's screen-right, as a world azimuth (yaw 17°)
const RIGHT_AZ = (-17 * Math.PI) / 180;

// the ring at rest: tube centre RING_R from the stack axis, tube radius TUBE_R
// on the screen-left/right banks, thinning toward the camera and away from it
// so the jet and the stack's foot stay visible
export const RING_R = 52;
export const TUBE_R = 24;
const ROLL = 0.6; // rad/s the tube turns at
// a dense core, big lobes, and a skin of small heads riding the silhouette —
// three scales of cauliflower on one rolling body
const RING_BODY = 60;
const RING_LOBES = 160;
const RING_HEADS = 240;
export const RING_N = RING_BODY + RING_LOBES + RING_HEADS;
// Ring footprint by azimuth (rel = 0 screen-right, π/2 toward the camera):
// fat banks left and right; the near arc swings out toward the viewer and
// thickens so the cloud covers the foreground, dipping straight in front of
// the stack so the jet's foot stays in view; the far arc is a wall behind the
// stack (thinner, it showed as loose heads peeking over the near arc).
function shapeAt(th: number) {
  const rel = th - RIGHT_AZ;
  const side = Math.abs(Math.cos(rel));
  const front = Math.max(0, Math.sin(rel));
  const back = Math.max(0, -Math.sin(rel));
  const off = Math.atan2(Math.sin(rel - Math.PI / 2), Math.cos(rel - Math.PI / 2));
  const notch = Math.exp(-((off / 0.3) ** 2));
  return {
    reach: RING_R * (1 + 0.55 * Math.pow(front, 1.6)),
    tube: TUBE_R * Math.max(
      0.42 + 0.58 * Math.pow(side, 1.4),
      0.9 * Math.pow(front, 1.1) * (1 - 0.45 * notch),
      0.62 * Math.pow(back, 0.8),
    ),
  };
}
// the tube's cross-section is an ellipse lying on the pad: wider than tall,
// so the banks spread along the ground like the reference, not as two balls
const SPREAD = 1.3;
const SQUAT = 0.78;

const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

// How the ring sits right now: `form` grows it out of the ignition blast,
// `scale` and `spin` swell and speed it up while the stack lifts off.
export interface Ring { form: number; scale: number; spin: number }

export class Smoke {
  readonly inst = new Float32Array(CAP * STRIDE);
  count = 0;

  // ── the ring (fixed population, slots [0, RING_N)) ─────────────────────
  private rTh = new Float32Array(RING_N); // azimuth around the stack
  private rPh = new Float32Array(RING_N); // angle around the tube at t = 0
  private rRho = new Float32Array(RING_N); // distance from the tube's core, × tube radius
  private rSize = new Float32Array(RING_N); // puff radius, × tube radius
  private rW = new Float32Array(RING_N); // roll speed multiplier
  private rD = new Float32Array(RING_N);
  private rSeed = new Float32Array(RING_N);
  private rRot = new Float32Array(RING_N);
  private rReach = new Float32Array(RING_N);
  private rTube = new Float32Array(RING_N);
  private phase = 0; // ∫ roll speed dt

  // ── emitted puffs (slots [RING_N, CAP)) ────────────────────────────────
  private alive = new Uint8Array(CAP);
  private kind = new Uint8Array(CAP);
  private born = new Float32Array(CAP);
  private life = new Float32Array(CAP);
  private ox = new Float32Array(CAP);
  private oy = new Float32Array(CAP);
  private oz = new Float32Array(CAP);
  private dx = new Float32Array(CAP);
  private dz = new Float32Array(CAP);
  private v0 = new Float32Array(CAP);
  private vy = new Float32Array(CAP);
  private k = new Float32Array(CAP);
  private buoy = new Float32Array(CAP);
  private r0 = new Float32Array(CAP);
  private r1 = new Float32Array(CAP);
  private d0 = new Float32Array(CAP);
  private rot0 = new Float32Array(CAP);
  private rotV = new Float32Array(CAP);
  private seed = new Float32Array(CAP);
  private acc = [0, 0, 0];
  private cursor = RING_N;
  private rand = rng(0x5eed);

  constructor() {
    const R = this.rand;
    for (let i = 0; i < RING_N; i++) {
      // puffs where there is cloud: weighted by the tube's cross-section and
      // the arc's length at that azimuth
      let th = 0, sh = shapeAt(0);
      for (let tries = 0; tries < 48; tries++) {
        th = R() * Math.PI * 2;
        sh = shapeAt(th);
        if (R() < ((sh.tube / TUBE_R) ** 2 * sh.reach) / (RING_R * 1.55)) break;
      }
      this.rReach[i] = sh.reach;
      this.rTube[i] = sh.tube;
      const body = i < RING_BODY;
      const lobe = !body && i < RING_BODY + RING_LOBES;
      this.rTh[i] = th;
      this.rPh[i] = R() * Math.PI * 2;
      // lobes sit deep in the body so only their caps break the surface;
      // the small heads ride right on it — one mass with cauliflower relief
      this.rRho[i] = body ? R() * 0.3 : lobe ? 0.6 + R() * 0.24 : 0.86 + R() * 0.16;
      this.rSize[i] = body ? 0.72 + R() * 0.14 : lobe ? 0.36 + R() * 0.16 : 0.16 + R() * 0.12;
      this.rW[i] = body ? 0.85 + R() * 0.1 : 0.9 + R() * 0.2;
      this.rD[i] = body ? 1.25 + R() * 0.35 : 1.0 + R() * 0.5;
      this.rSeed[i] = R();
      this.rRot[i] = R() * Math.PI * 2;
    }
  }

  private slot(): number {
    const span = CAP - RING_N;
    for (let n = 0; n < span; n++) {
      const i = RING_N + ((this.cursor - RING_N + n) % span);
      if (!this.alive[i]) { this.cursor = i + 1 >= CAP ? RING_N : i + 1; return i; }
    }
    // full: recycle the slot under the cursor (oldest-ish)
    const i = this.cursor;
    this.cursor = i + 1 >= CAP ? RING_N : i + 1;
    return i;
  }

  private gauss() {
    const R = this.rand;
    return (R() + R() + R() - 1.5) * 1.15;
  }

  private spawn(kind: number, t: number) {
    const R = this.rand;
    const i = this.slot();
    this.alive[i] = 1;
    this.kind[i] = kind;
    this.born[i] = t;
    this.seed[i] = R();
    this.rot0[i] = R() * Math.PI * 2;

    if (kind === BLAST || kind === BOIL) {
      // blast: racing out left/right on screen into where the ring forms;
      // boil: slow, short, hot, churning at the jet's foot
      const boil = kind === BOIL;
      const u = R();
      const phi = boil ? R() * Math.PI * 2
        : u < 0.48 ? RIGHT_AZ + this.gauss() * 0.5
        : u < 0.96 ? RIGHT_AZ + Math.PI + this.gauss() * 0.45
        : R() * Math.PI * 2;
      this.dx[i] = Math.cos(phi);
      this.dz[i] = Math.sin(phi);
      this.ox[i] = (R() - 0.5) * 4;
      this.oy[i] = 2 + R() * 2;
      this.oz[i] = (R() - 0.5) * 4;
      this.v0[i] = boil ? 7 + R() * 9 : 46 + R() * 34;
      this.k[i] = boil ? 0.9 : 0.62 + R() * 0.2;
      // the boil churns at the base — it never floats up as a loose ball
      this.vy[i] = boil ? 0.4 + R() * 1.4 : 0.5 + R() * 3;
      this.buoy[i] = boil ? 0.3 + R() * 0.6 : 0.8 + R() * 1.2;
      // the boil is many small short-lived puffs, so most of them are mid
      // erosion at any moment: turbulent exhaust, not a string of beads
      this.r0[i] = boil ? 2 + R() * 1.4 : 4 + R() * 3;
      this.r1[i] = this.r0[i] + (boil ? 2.5 + R() * 2.5 : 6 + R() * 7);
      this.d0[i] = boil ? 0.9 + R() * 0.4 : 1.0 + R() * 0.5;
      this.life[i] = boil ? 1.2 + R() * 0.8 : 3.4 + R() * 2.2;
      // spin with the ring's roll: the top of a billow moves back toward the
      // stack — counter-clockwise on the right-hand bank (a negative angle in
      // the noise frame), clockwise on the left
      const sx = Math.cos(phi - RIGHT_AZ);
      this.rotV[i] = -(0.3 + R() * 0.3) * Math.sign(sx || 1);
    } else {
      // a continuous jet of steam: many small dense puffs from a narrow base,
      // fast at the bottom, braking and fanning out near the top
      this.ox[i] = COLUMN_BASE[0] + (R() - 0.5) * 3;
      this.oy[i] = COLUMN_BASE[1] + R() * 2;
      this.oz[i] = COLUMN_BASE[2] + (R() - 0.5) * 3;
      this.dx[i] = -1.2 + R() * 1.4; // slight lean away from the tower
      this.dz[i] = -0.8 + R() * 1.6;
      this.v0[i] = 0;
      this.vy[i] = 30 + R() * 11;
      this.k[i] = 0.45 + R() * 0.12;
      this.buoy[i] = 2.0 + R() * 1.2;
      this.r0[i] = 1.8 + R() * 1.3;
      this.r1[i] = this.r0[i] + 4 + R() * 4;
      this.d0[i] = 1.05 + R() * 0.5;
      this.life[i] = 4.4 + R() * 2.2;
      this.rotV[i] = (R() - 0.5) * 0.6;
    }
  }

  // rates: puffs/second for [blast, column, boil].
  update(t: number, dt: number, rates: [number, number, number], ring: Ring) {
    for (let e = 0; e < 3; e++) {
      this.acc[e] += rates[e] * dt;
      while (this.acc[e] >= 1) {
        this.acc[e] -= 1;
        this.spawn(e, t - this.rand() * dt);
      }
    }

    const out = this.inst;
    let n = 0;
    const put = (x: number, y: number, z: number, r: number, dens: number, heat: number, rot: number, fade: number, seed: number) => {
      const o = n * STRIDE;
      out[o] = x; out[o + 1] = y; out[o + 2] = z; out[o + 3] = r;
      out[o + 4] = dens; out[o + 5] = heat; out[o + 6] = rot;
      out[o + 7] = Math.floor(Math.min(1, Math.max(0, fade)) * 255) + seed * 0.999;
      n++;
    };

    // ── the ring ─────────────────────────────────────────────────────────
    this.phase += dt * ROLL * ring.spin;
    const form = ring.form;
    if (form > 0.002) {
      // it blows out of the ignition blast (form = seconds since ignition):
      // radius and tube grow out with the let-go, then hold
      const grow = 1 - Math.exp(-form * 1.8);
      const reachK = ring.scale * (0.3 + 0.7 * grow);
      const presence = smooth(0.15, 1.1, form);
      for (let i = 0; i < RING_N; i++) {
        const th = this.rTh[i];
        const ringR = this.rReach[i] * reachK;
        const tube = this.rTube[i] * ring.scale * (0.45 + 0.55 * grow);
        const turn = this.phase * this.rW[i];
        const ph = this.rPh[i] + turn;
        // breathing, so the skin never reads as a rigid rotating shape
        const rho = this.rRho[i] + 0.06 * Math.sin(t * 0.6 + this.rSeed[i] * 40);
        // φ = 0 outer face, π/2 top, π inner face, 3π/2 the ground
        const radial = ringR + rho * tube * SPREAD * Math.cos(ph);
        const y = tube * SQUAT * 0.8 + 0.5 + rho * tube * SQUAT * Math.sin(ph);
        // a lobe is crushed flat as it rolls under against the pad and swells
        // back out as it climbs the outer face — the body turning in on itself
        const swell = i < RING_BODY ? 1 : 0.35 + 0.65 * smooth(-0.95, -0.15, Math.sin(ph));
        // no head smaller than 3 m: anything less reads as a loose speck
        const r = Math.max(this.rSize[i] * tube * swell, i < RING_BODY + RING_LOBES ? 0 : 3);
        const sx = Math.cos(th - RIGHT_AZ);
        // the inner-bottom quarter is the fresh exhaust coming off the jet
        const heat = 0.42 * Math.max(0, -Math.cos(ph)) * Math.max(0, -Math.sin(ph));
        put(
          Math.cos(th) * radial, Math.max(y, r * 0.3), Math.sin(th) * radial, r,
          this.rD[i] * presence, heat,
          this.rRot[i] - Math.sign(sx || 1) * turn, presence, this.rSeed[i],
        );
      }
    }

    // ── emitted puffs ─────────────────────────────────────────────────────
    for (let i = RING_N; i < CAP; i++) {
      if (!this.alive[i]) continue;
      const a = t - this.born[i];
      const life = this.life[i];
      if (a >= life) { this.alive[i] = 0; continue; }
      if (a < 0) continue;

      let x: number, y: number, z: number, r: number, heat: number;
      const kind = this.kind[i];
      const k = this.k[i];
      const e = 1 - Math.exp(-k * a);
      if (kind === COLUMN) {
        y = this.oy[i] + (this.vy[i] * e) / k + this.buoy[i] * a;
        x = this.ox[i] + this.dx[i] * a;
        z = this.oz[i] + this.dz[i] * a;
        r = this.r0[i] + (this.r1[i] - this.r0[i]) * (1 - Math.exp(-a / 1.9)) + 0.45 * a;
        heat = 0.6 * Math.exp(-a / 2.0);
      } else {
        const run = (this.v0[i] * e) / k;
        x = this.ox[i] + this.dx[i] * run;
        z = this.oz[i] + this.dz[i] * run;
        y = this.oy[i] + (this.vy[i] * e) / k + (0.5 * this.buoy[i] * a * a) / (1 + a);
        r = this.r0[i] + (this.r1[i] - this.r0[i]) * (1 - Math.exp(-a / 1.6));
        y = Math.max(y, r * 0.42); // billows sit on the pad, never sink into it
        heat = kind === BOIL ? 0.65 * Math.exp(-a / 0.8) : Math.exp(-a / 1.1);
      }

      const fade = smooth(0, Math.min(0.45, life * 0.12), a) * (1 - smooth(life * 0.5, life, a));
      const dens = this.d0[i] * fade * Math.pow(this.r0[i] / r, 0.42);
      // a puff this thin would erode to a lone stray fragment: drop it
      if (dens < 0.03) continue;
      put(x, y, z, r, dens, heat, this.rot0[i] + this.rotV[i] * a, fade, this.seed[i]);
    }
    this.count = n;
  }
}
