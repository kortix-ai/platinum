// The moving 3D side of each product picture: one small moment that shows what the product does, with no labels and no
// lines. Every function returns a pure pose for a moment `t` of the loop (timeline.ts); `now` only drives idling.

import type * as THREE from 'three';
import * as M from './models';
import type { Build, Piece, Stage3D } from './engine';
import { BEATS, MODELS, WEB, type ArtId } from './timeline';

const clamp = (v: number) => Math.min(1, Math.max(0, v));
const ramp = (t: number, a: number, len: number) => clamp((t - a) / len);
const ease = (k: number) => (k < 0.5 ? 4 * k ** 3 : 1 - (-2 * k + 2) ** 3 / 2);
/** arrives a little past the end and settles back */
const spring = (k: number) => 1 + 2.4 * (k - 1) ** 3 + 1.4 * (k - 1) ** 2;
const mix = (a: number, b: number, k: number) => a + (b - a) * k;
const wrap = (v: number, n: number) => ((v % n) + n) % n;
/** a knock: down, up past rest, and still again */
const knock = (since: number) => (since > 0 && since < 1.6 ? Math.sin(since * 11) * Math.exp(-since * 4) : 0);
type P3 = readonly [number, number, number];

/** squash (+) or stretch (−) a group, keeping its volume */
const squash = (g: THREE.Object3D, k: number, size = 1) => g.scale.set(size * (1 + k * 0.5), size * (1 - k), size * (1 + k * 0.5));

/** a thrown cube: a spinning arc from one point to another, hidden before and after */
function toss(p: Piece, from: P3, to: P3, height: number, k: number) {
  p.visible = k > 0 && k < 1;
  if (!p.visible) return;
  p.position.set(mix(from[0], to[0], k), mix(from[1], to[1], k) + 4 * height * k * (1 - k), mix(from[2], to[2], k));
  p.rotation.set(k * 4, k * 5, 0);
}
const cube = (s: Stage3D, size: number) => { const p = s.add(M.cube(size)); p.visible = false; return p; };

/** An agent. It sways, blinks and looks about; `hop` (0..1) takes it through one crouch, jump and landing. */
function agent(s: Stage3D, i: number, size: number, turn: number) {
  const g = s.group();
  s.add(M.agent(), 1, 0, 0, 0, g);
  const eyes = s.add(M.eyes(), 1, 0, 0, 0, g);
  return (now: number, [x, y, z]: P3, hop = 0, awake = 1) => {
    const air = Math.sin(ramp(hop, 0.22, 0.56) * Math.PI);
    const crouch = Math.sin(ramp(hop, 0, 0.3) * Math.PI) * 0.22 + Math.sin(ramp(hop, 0.74, 0.26) * Math.PI) * 0.18;
    squash(g, crouch - air * 0.08 + Math.sin(now * 3 + i * 1.7) * 0.025, size);
    g.position.set(x, y + air * 7, z);
    g.rotation.set(0, turn + Math.sin(now * 0.9 + i * 2.1) * 0.16 * awake, Math.sin(now * 1.5 + i) * 0.03 * awake);
    const blink = (now + i * 1.3) % 3.4 < 0.13 ? 0.12 : 0.25 + 0.75 * awake;
    eyes.scale.y = blink;
    eyes.position.set(Math.sin(now * 1.1 + i * 1.4) * 0.9 * awake, 5.1, 4.7);
  };
}

/** One computer writes some code, then forks: two identical ones slide out of it and each goes its own way. */
const sandboxes: Build = (s) => {
  const [, fork, apart, end] = BEATS.sandboxes.at, SIZE = 1.12, GAP = 31;
  const sets = [0, 1, -1].map((side, i) => {
    const g = s.group();
    s.add(M.computer(), 1, 0, 0, 0, g);
    return { side, g, first: s.add(M.code(0), 1, 0, 0, 0, g), then: s.add(M.code(i + 1), 1, 0, 0, 0, g) };
  });
  return (t, now) => {
    const back = ease(ramp(t, end, 0.9));
    sets.forEach(({ side, g, first, then }, i) => {
      const out = t < end ? spring(ramp(t, fork + 0.15, 0.95)) : 1 - back;
      g.visible = side === 0 || (t > fork + 0.15 && back < 1);
      // it winds up, splits, and each one hops when its own code is done
      const done = ramp(t, apart + 2.3 + i * 0.22, 0.6);
      const typing = t < fork || (t > apart && t < apart + 2) ? 1 : 0;
      squash(g, Math.sin(ramp(t, fork - 0.35, 0.7) * Math.PI) * 0.12 + knock(t - end - 0.8) * 0.1 - Math.sin(done * Math.PI) * 0.05, SIZE);
      g.position.set(side * GAP * out, Math.sin(done * Math.PI) * 5 + (side ? Math.sin(clamp(out) * Math.PI) * 4 : 0), 0);
      g.rotation.set(Math.sin(now * 7 + i) * 0.012 * typing, 0, Math.sin(now * 1.4 + i * 2) * 0.02);
      first.build(ramp(t, 0.2, 2) * (t < apart ? 1 : 0));
      then.build(ramp(t, apart + 0.05 + i * 0.15, 1.9) * (t < end ? 1 : 0));
    });
  };
};

/** Four agents around one drive. One throws a file in; the drive takes it, and the same file pops out to the rest. */
const volumes: Build = (s) => {
  const { at } = BEATS.volumes, TOP = 3 * (M.DISK + 1);
  const spots = [[-30, -1], [30, -29], [-1, -30], [-29, 30]] as const;
  const poses = spots.map(([x, z], i) => agent(s, i, 1.15, x < z ? Math.PI / 2 : 0));
  const disks = [0, 1, 2].map(() => s.add(M.disk()));
  const slot = s.add(M.slot());
  const file = cube(s, 4.4);
  const copies = [0, 1, 2].map(() => cube(s, 3.8));
  const IN = 0.4, FLY = 0.75, OUT = 1.4;
  return (t, now) => {
    const round = Math.max(0, at.findLastIndex((a) => t >= a));
    const k = t - at[round];
    const head = (i: number): P3 => [spots[i][0], 14, spots[i][1]];
    toss(file, head(round), [0, TOP - 2, 0], 11, ramp(k, IN, FLY));
    const others = [0, 1, 2, 3].filter((i) => i !== round);
    copies.forEach((c, n) => toss(c, [0, TOP - 2, 0], head(others[n]), 13, ramp(k, OUT + n * 0.09, FLY)));
    poses.forEach((pose, i) => {
      const n = others.indexOf(i);
      pose(now, [spots[i][0], 0, spots[i][1]], n < 0 ? ramp(k, IN - 0.3, 0.75) : ramp(k, OUT + n * 0.09 + FLY - 0.3, 0.7));
    });
    // the drive breathes, and swallows and gives back with a bounce
    const kick = -knock(k - IN - FLY) * 1.6 + knock(k - OUT) * 1.2;
    let y = 0;
    disks.forEach((d, n) => {
      if (n) y += M.DISK + Math.max(0.25, 1.3 + Math.sin(now * 1.9 - n * 0.9) * 0.7 + kick);
      d.position.y = y;
    });
    slot.position.y = y + M.DISK - 0.1;
  };
};

const BARS: [number, number][] = [[8, 18], [14, 9], [10, 24], [20, 15]];
/** A browser an agent works in: its pointer (product-art.tsx) presses real tiles, then you take a turn. */
const browsers: Build = (s) => {
  const at = BEATS.browsers.at, { w, h, d, turn } = WEB, FRONT = d / 2 + 0.7;
  const g = s.group();
  g.rotation.y = turn;
  s.add(M.web(w, h, d), 1, 0, 0, 0, g);
  const on = (b: M.Block[], u: number, v: number) => s.add(b, 1, u - w / 2, v, FRONT, g);
  const nav = [25, 18.5, 12].map((v) => on(M.tile(12, 4, 'low'), 6, v));
  const bars = BARS.map((_, i) => on(M.tile(3.6, 26, 'mid', 'y'), 23.5 + i * 6, 6));
  const card = on(M.tile(20, 13, 'low'), 50, 17);
  const button = on(M.tile(20, 7, 'hi'), 50, 6);
  const helper = agent(s, 0, 1.05, turn);
  const press = (p: Piece, t: number, a: number) => { p.position.z = FRONT - Math.sin(ramp(t, a, 0.4) * Math.PI) * 1.3; };
  return (t, now) => {
    const back = ramp(t, BEATS.browsers.total - 0.7, 0.6);
    const page = spring(ramp(t, at[2] + 0.2, 0.8)) * (1 - ease(back));
    nav.forEach((p, i) => { p.tint(i === 0 ? 1 - page : i === 1 ? page : 0); });
    press(nav[1], t, at[2]); press(card, t, at[4]); press(button, t, at[6]);
    card.tint(ramp(t, at[4], 0.2) - back, true);
    button.tint(ramp(t, at[6], 0.2) - back);
    bars.forEach((b, i) => b.build((mix(BARS[i][0], BARS[i][1], page) + Math.sin(now * 2.2 + i * 1.6) * 1.3) / 26));
    // it hops up and down the top edge while it works, and sits still while you drive
    const HOP = 0.8, hops = Math.floor(BEATS.browsers.total / HOP);          // 13 hops a loop
    const working = t < at[5] || t > at[7];
    const n = Math.min(hops - 1, Math.floor(t / HOP)), k = t / HOP - n;
    const place = (j: number) => { const u = Math.min(j * HOP, at[5]) + Math.max(0, j * HOP - at[7]); return 6 + 22 * Math.sin((u / (at[5] + BEATS.browsers.total - at[7])) * Math.PI * 2); };
    const x = mix(place(n), place(n + 1), ease(ramp(k, 0.22, 0.56)));
    const c = Math.cos(turn), sn = Math.sin(turn);
    helper(now, [x * c, h, -x * sn], working ? k : 0, 1 - ramp(t, at[5], 0.4) + ramp(t, at[7], 0.4));
  };
};

/** Jobs keep coming: each drops in, moves up as its bar fills, and is gone when it is done. */
const runners: Build = (s) => {
  const { at: [, beat] } = BEATS.runners, STEP = 31, PLACES = 3;
  const jobs = [-1, 1].flatMap((lane) => [0, 1, 2].map((i) => {
    const g = s.group();
    s.add(M.crate(), 1.2, 0, 0, 0, g);
    return { lane, i, g, bar: s.add(M.bar(), 1.2, 0, 0, 0, g) };
  }));
  return (t) => {
    jobs.forEach(({ lane, i, g, bar }) => {
      const u = t / beat + (lane > 0 ? 0.5 : 0), n = Math.floor(u), k = u - n;
      const place = wrap(i + n, PLACES), x = (p: number) => (p - (PLACES - 1) / 2) * STEP;
      if (place < PLACES - 1) {
        // up one place, the one in front first
        const from = 0.12 + (PLACES - 2 - place) * 0.1, go = ramp(k, from, 0.3);
        g.visible = true;
        g.position.set(x(place + ease(go)), Math.sin(go * Math.PI) * 5, lane * 11);
        squash(g, knock((k - from - 0.28) * beat) * 0.14 - Math.sin(go * Math.PI) * 0.05);
        bar.build((place + k) / (PLACES - 1));
        return;
      }
      // done: up and away; then a fresh one drops into the first place
      const out = ramp(k, 0, 0.16), into = ramp(k, 0.56, 0.2), fresh = k > 0.4;
      const size = fresh ? ease(into) : 1 - out ** 2;
      g.visible = size > 0.01;
      g.position.set(x(fresh ? 0 : place), fresh ? (1 - into ** 2) * 18 : out * 14, lane * 11);
      squash(g, knock((k - 0.76) * beat) * 0.2, Math.max(size, 0.01));
      bar.build(fresh ? 0 : 1);
    });
  };
};

/** Every request goes through one gate and comes out at the model it asked for. */
const gateway: Build = (s) => {
  const { at, total } = BEATS['ai-gateway'], HOME = -34;
  const pose = agent(s, 1, 1.3, Math.PI / 2);
  s.add(M.posts());
  const beam = s.add(M.beam());
  const blocks = MODELS.map(({ x, z, logo }) => {
    const g = s.group(x, 0, z);
    s.add(M.model(), 1, 0, 0, 0, g);
    const top = s.add(M.modelTop(), 1, 0, 0, 0, g);
    s.decal(`/landing/providers/${logo}.svg`, 8, M.MODEL + 0.3, g);
    return { g, top };
  });
  const asks = MODELS.map(() => cube(s, 4.8));
  const GO = 0.35, FLY = 0.7, HOP = 0.7;
  return (t, now) => {
    let nod = 0, hop = 0;
    MODELS.forEach(({ x, z }, i) => {
      const k = wrap(t - at[i], total);
      const a = ramp(k, GO, FLY), b = ramp(k, GO + FLY, HOP);
      if (b > 0) toss(asks[i], [0, 9, 0], [x, M.MODEL, z], 9, b);
      else toss(asks[i], [HOME + 6, 10, 0], [0, 9, 0], 2, a);
      nod += knock(k - GO - FLY + 0.12);
      if (k < 0.9) hop = ramp(k, GO - 0.3, 0.75);
      const hit = k - GO - FLY - HOP;
      squash(blocks[i].g, knock(hit) * 0.3);
      blocks[i].top.tint(hit > 0 ? 1 - ramp(hit, 0, 1.1) : 0);
    });
    pose(now, [HOME, 0, 0], hop);
    beam.position.y = 19.5 + Math.sin(now * 1.8) * 0.4 + Math.max(-0.4, nod * 3.2);
  };
};

export const SCENES: Record<ArtId, Build> = { sandboxes, volumes, browsers, runners, 'ai-gateway': gateway };
