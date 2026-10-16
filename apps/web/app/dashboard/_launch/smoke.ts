// Exhaust-cloud simulation. Every puff follows a closed-form trajectory
// (drag-decayed launch + buoyant rise + entrainment growth), so the CPU work
// per frame is a few hundred exp() calls and one 20 KB buffer upload — no
// integration error, no fluid solver, no per-frame allocation.
//
// Two emitters, matched to the reference photo:
//   ground  — a reversed mushroom: the jet drives DOWN into the deflector,
//             the cloud races outward along the pad, and its leading edge
//             curls up and back over itself toward the stack — every ground
//             puff rides that toroidal roll (out along the ground, up the
//             outer face, inward across the top) while the ring keeps
//             spreading and slowly lifts
//   column  — deluge steam shoved up beside the tower (the tall left plume)
//
// The renderer splats each puff as a noise-eroded sphere into a density
// buffer; this file only decides where puffs are, how big, how dense, how hot.

import { COLUMN_BASE } from './geometry';
import { rng } from './math';

export const CAP = 768;
// x, y, z, radius, density, heat, rotation, fade·255 + seed. The shader
// splits the last one: the integer part is the puff's fade (it erodes fading
// puffs into wisps), the fraction its noise seed.
export const STRIDE = 8;

const GROUND = 0, COLUMN = 1;

// the base camera's screen-right, as a world azimuth (yaw 17°)
const RIGHT_AZ = (-17 * Math.PI) / 180;

const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export class Smoke {
  readonly inst = new Float32Array(CAP * STRIDE);
  count = 0;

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
  // toroidal roll (ground puffs): roll angle φ(t) = φ0 + φmax·(1 − e^(−t/τ))
  // about a vortex core of radius ρ(t) that rides the outward-running front
  private ph0 = new Float32Array(CAP);
  private phM = new Float32Array(CAP);
  private tau = new Float32Array(CAP);
  private rho0 = new Float32Array(CAP);
  private rho1 = new Float32Array(CAP);
  private seed = new Float32Array(CAP);
  private acc = [0, 0];
  private cursor = 0;
  private rand = rng(0x5eed);

  private slot(): number {
    for (let n = 0; n < CAP; n++) {
      const i = (this.cursor + n) % CAP;
      if (!this.alive[i]) { this.cursor = (i + 1) % CAP; return i; }
    }
    // full: recycle the slot under the cursor (oldest-ish)
    const i = this.cursor;
    this.cursor = (i + 1) % CAP;
    return i;
  }

  private gauss() {
    const R = this.rand;
    return (R() + R() + R() - 1.5) * 1.15;
  }

  private spawn(kind: number, t: number, burst: number) {
    const R = this.rand;
    const i = this.slot();
    this.alive[i] = 1;
    this.kind[i] = kind;
    this.born[i] = t;
    this.seed[i] = R();
    this.rot0[i] = R() * Math.PI * 2;

    if (kind === GROUND) {
      // spread left/right on screen; only a few leave toward or away from the
      // camera (depth) — the ones that would roll up in front of the stack
      // and bury the jet
      const u = R();
      const phi = u < 0.46 ? RIGHT_AZ + this.gauss() * 0.5
        : u < 0.92 ? RIGHT_AZ + Math.PI + this.gauss() * 0.45
        : R() * Math.PI * 2;
      this.dx[i] = Math.cos(phi);
      this.dz[i] = Math.sin(phi);
      this.ox[i] = (R() - 0.5) * 5;
      this.oy[i] = 2.2 + R() * 2.2;
      this.oz[i] = (R() - 0.5) * 5;
      const fast = burst > 0 ? 1 : 0;
      // one in five is the fireball boiling at the jet's foot: slow, short,
      // hot, barely rolling — the rest race out into the ring
      const boil = !fast && R() < 0.2;
      this.v0[i] = fast ? 48 + R() * 36 : boil ? 7 + R() * 9 : 30 + R() * 28;
      this.k[i] = boil ? 0.9 : 0.45 + R() * 0.17;
      this.vy[i] = 0.6 + R() * 3.6;
      this.buoy[i] = 0.9 + R() * 1.9;
      this.r0[i] = fast ? 4.2 + R() * 3.2 : 3.0 + R() * 2.6;
      this.r1[i] = (this.r0[i] + 6 + R() * 9 * (this.v0[i] / 48)) * (R() < 0.22 ? 1.45 : 1);
      this.d0[i] = 0.95 + R() * 0.65;
      this.life[i] = boil ? 2.2 + R() * 1.6 : 9 + R() * 5.5;
      // the roll: half to two-thirds of a turn, fast while the front is
      // young, settling as the ring spreads (bigger, faster puffs roll wider)
      this.ph0[i] = R() * 0.4;
      this.phM[i] = (1.9 + R() * 1.1) * (boil ? 0.35 : 1);
      this.tau[i] = 2.4 + R() * 2.0;
      this.rho0[i] = 1.6 + R() * 1.6;
      this.rho1[i] = this.rho0[i] + (4 + R() * 7) * (this.v0[i] / 48);
      // the puff's own texture spins with the roll: the top of a billow moves
      // back toward the stack, i.e. counter-clockwise on the right-hand bank
      // (a negative angle in the noise frame) and clockwise on the left
      const sx = Math.cos(phi - RIGHT_AZ);
      this.rotV[i] = -(0.22 + R() * 0.3) * Math.sign(sx || 1);
    } else if (kind === COLUMN) {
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

  // rates: puffs/second per emitter. `burst` > 0 during the ignition burst.
  update(t: number, dt: number, rates: [number, number], burst: number) {
    for (let e = 0; e < 2; e++) {
      this.acc[e] += rates[e] * dt;
      while (this.acc[e] >= 1) {
        this.acc[e] -= 1;
        this.spawn(e, t - this.rand() * dt, e === GROUND ? burst : 0);
      }
    }

    const out = this.inst;
    let n = 0;
    for (let i = 0; i < CAP; i++) {
      if (!this.alive[i]) continue;
      const a = t - this.born[i];
      const life = this.life[i];
      if (a >= life) { this.alive[i] = 0; continue; }
      if (a < 0) continue;

      let x: number, y: number, z: number, r: number, heat: number;
      const kind = this.kind[i];
      if (kind === GROUND) {
        const k = this.k[i];
        const e = 1 - Math.exp(-k * a);
        const front = (this.v0[i] * e) / k; // the ring's outward run
        const rho = this.rho0[i] + (this.rho1[i] - this.rho0[i]) * (1 - Math.exp(-a / 2.6));
        // the roll only starts once the puff has left the jet: the blast at
        // the base stays on the ground and the core stays hollow
        const ph = this.ph0[i] + this.phM[i] * (1 - Math.exp(-Math.max(0, a - 0.35) / this.tau[i]));
        // out along the ground (φ≈0), up the outer face (π/2), back in over
        // the top (π) — never through the stack's axis
        const radial = Math.max(1, front + rho * Math.sin(ph));
        x = this.ox[i] + this.dx[i] * radial;
        z = this.oz[i] + this.dz[i] * radial;
        y = this.oy[i] + (this.vy[i] * e) / k + rho * (1 - Math.cos(ph))
          + 0.6 * this.buoy[i] * (a - (1 - Math.exp(-0.35 * a)) / 0.35);
        r = this.r0[i] + (this.r1[i] - this.r0[i]) * (1 - Math.exp(-a / 2.3)) + 0.28 * a;
        y = Math.max(y, r * 0.42); // billows sit on the pad, never sink into it
        heat = Math.exp(-a / 1.25);
      } else {
        const k = this.k[i];
        const e = 1 - Math.exp(-k * a);
        y = this.oy[i] + (this.vy[i] * e) / k + this.buoy[i] * a;
        x = this.ox[i] + this.dx[i] * a;
        z = this.oz[i] + this.dz[i] * a;
        r = this.r0[i] + (this.r1[i] - this.r0[i]) * (1 - Math.exp(-a / 1.9)) + 0.45 * a;
        heat = 0.6 * Math.exp(-a / 2.0);
      }

      const fade = smooth(0, Math.min(0.45, life * 0.12), a) * (1 - smooth(life * 0.55, life, a));
      const dens = this.d0[i] * fade * Math.pow(this.r0[i] / r, 0.42);
      if (dens < 0.004) continue;

      const o = n * STRIDE;
      out[o] = x; out[o + 1] = y; out[o + 2] = z; out[o + 3] = r;
      out[o + 4] = dens; out[o + 5] = heat;
      out[o + 6] = this.rot0[i] + this.rotV[i] * a;
      out[o + 7] = Math.floor(fade * 255) + this.seed[i] * 0.999;
      n++;
    }
    this.count = n;
  }
}
