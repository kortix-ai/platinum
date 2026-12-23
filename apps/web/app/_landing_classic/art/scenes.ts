// The moving 3D side of each product picture: one small voxel moment that shows what the product does, with no labels
// and no lines. Every function returns a pure pose for a moment `t` of the loop (timeline.ts); `now` only drives idling.

import * as THREE from 'three';
import * as M from './models';
import type { Build, Piece, Stage3D } from './engine';
import { BEATS, MODELS, MODEL_TOP, WEB, type ArtId } from './timeline';

const clamp = (v: number) => Math.min(1, Math.max(0, v));
const ramp = (t: number, a: number, len: number) => clamp((t - a) / len);
const ease = (k: number) => (k < 0.5 ? 4 * k ** 3 : 1 - (-2 * k + 2) ** 3 / 2);
const mix = (a: number, b: number, k: number) => a + (b - a) * k;
/** up at once, down slowly: a light answering an arrival */
const pulse = (t: number, a: number, len = 1.4) => (t < a ? 0 : (1 - ramp(t, a, len)) ** 2);
const breathe = (now: number, i = 0) => Math.sin(now * 1.1 + i * 1.9);
type P3 = readonly [number, number, number];

/** a thrown cube: a spinning arc from one point to another, hidden before and after */
function toss(p: Piece, from: P3, to: P3, height: number, k: number) {
  p.visible = k > 0 && k < 1;
  if (!p.visible) return;
  p.position.set(mix(from[0], to[0], k), mix(from[1], to[1], k) + 4 * height * k * (1 - k), mix(from[2], to[2], k));
  p.rotation.set(k * 4, k * 5, 0);
}
const cube = (s: Stage3D, size: number) => { const p = s.add([{ x: 0, y: 0, z: 0, c: 'v' }], size); p.visible = false; return p; };

/** An agent. It bobs, blinks and looks about; `hop` (0..1) takes it through one crouch, jump and landing. */
function bot(s: Stage3D, i: number, scale: number, x: number, y: number, z: number, turn: number) {
  const g = s.group(x, y, z);
  g.rotation.y = turn;
  const body = s.add(M.robot(), 1, 0, 0, 0, g);
  const eyes = s.add(M.eyes(), 1, 0, 0, 0, g);
  return (now: number, hop = 0, awake = 1, look = 0) => {
    const beat = Math.sin(now * 2.3 + i * 1.7) * 0.018 * awake;
    const air = Math.sin(ramp(hop, 0.25, 0.55) * Math.PI);
    const crouch = Math.sin(ramp(hop, 0, 0.3) * Math.PI) * 0.16 + Math.sin(ramp(hop, 0.75, 0.25) * Math.PI) * 0.12;
    const tall = 1 + beat - crouch + air * 0.06;
    g.scale.set(scale * (2 - tall), scale * tall, scale * (2 - tall));
    g.position.y = y + air * 5 * scale;
    g.rotation.y = turn + Math.sin(now * 0.6 + i * 2.1) * 0.1 * awake + look;
    body.light = 0.35 + 0.6 * awake;
    const blink = (now + i * 1.3) % 3.9 < 0.13 ? 0.12 : 0.4 + 0.6 * awake;
    eyes.scale.y = blink;
    eyes.position.set(Math.sin(now * 0.8 + i * 1.4) * 0.8 * awake, 10.5 - blink, 2.75);
  };
}

/** One computer writes some code, then forks: two identical ones slide out of it and each goes its own way. */
const sandboxes: Build = (s) => {
  const [, fork, apart, end] = BEATS.sandboxes.at, SIZE = 1.62, GAP = 29;
  const sets = [0, 1, -1].map((side, i) => {
    const g = s.group();
    g.scale.setScalar(SIZE);
    return { side, g, body: s.add(M.computer(false), 1, 0, 0, 0, g), first: s.add(M.code(0), 1, 0, 0, 0, g), then: s.add(M.code(i + 1), 1, 0, 0, 0, g) };
  });
  return (t, now) => {
    const out = ease(ramp(t, fork, 1.3));
    const gone = ramp(t, end, 0.9);
    sets.forEach(({ side, g, body, first, then }, i) => {
      g.visible = side === 0 || t > fork;
      g.position.set(side * GAP * out, side === 0 ? 0 : Math.sin(out * Math.PI) * 2.5, 0);
      if (side) body.build(1 - gone);
      body.light = 0.75 + 0.25 * breathe(now * 2, i);
      first.build(ramp(t, 0.4, 2.6) * (t < apart + 0.2 + i * 0.25 ? 1 : 0));
      first.light = 0.95 - 0.35 * pulse(t, fork, 0.5);
      then.build(ramp(t, apart + 0.3 + i * 0.25, 2 + i * 0.7) * (1 - gone));
      then.light = 0.9 + 0.1 * breathe(now * 2, i);
    });
  };
};

/** Four agents around one drive. One throws a file in; the drive takes it, and the same file pops out to the rest. */
const volumes: Build = (s) => {
  const { at } = BEATS.volumes, SIZE = 1.5, TOP = 27;
  const spots = [[-29, -3], [30, -28], [-3, -29], [-28, 30]] as const;
  const bots = spots.map(([x, z], i) => bot(s, i, 1.05, x, 0, z, x < z ? Math.PI / 2 : 0));
  s.add(M.driveFoot(), SIZE);
  const disks = Array.from({ length: M.DISKS }, () => [s.add(M.seam(), SIZE), s.add(M.platter(), SIZE)] as const);
  const cap = s.add(M.driveCap(), SIZE);
  const file = cube(s, 3.2);
  const copies = [0, 1, 2].map(() => cube(s, 2.7));
  const IN = 0.65, FLY = 0.85, OUT = 1.85;
  return (t, now) => {
    const round = Math.max(0, at.findLastIndex((a) => t >= a));
    const k = t - at[round];
    const head = (i: number): P3 => [spots[i][0], 19, spots[i][1]];
    toss(file, head(round), [0, TOP - 1, 0], 9, ramp(k, IN, FLY));
    const others = [0, 1, 2, 3].filter((i) => i !== round);
    copies.forEach((c, n) => toss(c, [0, TOP - 1, 0], head(others[n]), 10, ramp(k, OUT + n * 0.08, FLY)));
    bots.forEach((pose, i) => {
      const n = others.indexOf(i);
      pose(now, n < 0 ? ramp(k, IN - 0.35, 0.8) : ramp(k, OUT + n * 0.08 + FLY - 0.3, 0.7));
    });
    const hit = pulse(k, IN + FLY, 1.6);
    // it swallows the file: the platters squeeze, spring apart and settle
    const since = k - IN - FLY;
    const lift = since > 0 ? Math.sin(since * 9) * Math.exp(-since * 3.2) * -1 : 0;
    disks.forEach(([seam, disk], n) => {
      const y = (1 + n * 4 + (lift + 0.12) * n * 0.5) * SIZE;
      seam.position.y = y; disk.position.y = y + SIZE;
      seam.light = 0.5 + 0.1 * breathe(now * 1.5, -n * 0.5) + 0.4 * hit;
    });
    cap.position.y = (1 + M.DISKS * 4 + (lift + 0.12) * 2) * SIZE;
    cap.light = 0.5 + 0.5 * hit;
  };
};

/** the chart's columns, in cells, before and after the page changes */
const BARS: [number, number][] = [[4, 7], [6, 4], [5, 9], [8, 6], [6, 11], [10, 8]];
/** A browser an agent works in: its pointer (product-art.tsx) presses real tiles, then you take a turn. */
const browsers: Build = (s) => {
  const at = BEATS.browsers.at, { w, h, d, scale, turn } = WEB;
  const g = s.group();
  g.rotation.y = turn;
  g.scale.setScalar(scale);
  s.add(M.web(w, h, d), 1, 0, 0, 0, g);
  const FRONT = d / 2 + 0.35;
  const on = (v: ReturnType<typeof M.slab>, u: number, y: number, z = FRONT) => s.add(v, 1, u - w / 2, y, z, g);
  /** a raised tile that turns into a lit one; `press` pushes it into the page */
  const tile = (u: number, y: number, tw: number, th: number, tone: M.Tone) => {
    const base = on(M.slab(tw, th, tone), u, y), lit = on(M.slab(tw, th, 'g'), u, y);
    return (light: number, press: number) => {
      base.position.z = lit.position.z = FRONT - press * 0.6;
      lit.light = light;
      base.visible = light < 0.5;
    };
  };
  const nav = [12, 9, 6, 3].map((y) => tile(3, y, 4, 2, 'low'));
  const card = tile(23, 8, 8, 6, 'low');
  const button = tile(23, 3, 8, 3, 'hi');
  const bars = BARS.map((_, i) => on(M.slab(1, 11, i % 2 ? 'g' : 'w', 'y'), 10 + i * 2, 3, FRONT - 0.2));
  const load = on(M.slab(w - 11, 1, 'g', 'x'), 9, h - 2, FRONT - 0.2);
  const helper = bot(s, 0, 0.98, 25, h * scale, -9, turn);
  const press = (t: number, a: number) => Math.sin(ramp(t, a, 0.45) * Math.PI);
  return (t, now) => {
    const back = ramp(t, BEATS.browsers.total - 0.8, 0.7);
    const page = ease(ramp(t, at[2] + 0.35, 0.9)) - ease(back);
    nav.forEach((set, i) => set(i === 0 ? 0.9 * (1 - page) : i === 1 ? 0.9 * page : 0, i === 1 ? press(t, at[2]) : 0));
    bars.forEach((b, i) => { b.build(mix(BARS[i][0], BARS[i][1], page) / 11); b.light = 0.85 + 0.1 * breathe(now * 2, i); });
    const sweep = ramp(t, at[2] + 0.1, 0.8);
    load.build(sweep); load.light = 0.9 * (1 - ramp(t, at[2] + 0.9, 0.4));
    card(0.95 * (ramp(t, at[4], 0.2) - back), press(t, at[4]));
    button(ramp(t, at[6], 0.2) - back, press(t, at[6]));
    // it works while its pointer moves, rests while you drive, and jumps when a step is done
    const rest = ramp(t, at[5], 0.5) - ramp(t, at[7], 0.5);
    helper(now, ramp(t, at[4] + 0.1, 0.8) % 1 || ramp(t, at[7], 0.8) % 1, 1 - rest);
  };
};

/** Jobs keep coming: each one gets a new container, fills its bar, and the container is gone. */
const runners: Build = (s) => {
  const { total } = BEATS.runners, SIZE = 1.7;
  const slots = [-1, 0, 1].flatMap((x) => [-1, 1].map((z) => [x * 29, z * 11.5] as const));
  const order = [0, 7, 3, 10, 5, 2];                                       // seconds between the slots, so no two agree
  const jobs = slots.map(([x, z]) => {
    s.add(M.pad(), SIZE * 0.92, x, 0, z);
    const g = s.group(x, 1.4, z);
    g.scale.setScalar(SIZE);
    return { g, box: s.add(M.container(), 1, 0, 0, 0, g), bar: s.add(M.progress(), 1, 0, 0, 0, g) };
  });
  return (t, now) => {
    jobs.forEach(({ g, box, bar }, i) => {
      const k = (t + order[i]) % total;
      const leave = ramp(k, 9.2, 1);
      box.build(ramp(k, 0, 1.2) - leave);
      bar.build(ramp(k, 1.4, 7) * (k < 9.4 ? 1 : 0));
      bar.light = 0.75 + 0.1 * breathe(now * 3, i) + 0.2 * pulse(k, 8.4, 1);
      // a small settle when it lands, a hum while it works, and up as it goes
      g.position.y = 1.4 + Math.sin(ramp(k, 8.5, 0.6) * Math.PI) * 2 + leave * 5;
    });
  };
};

/** Every request goes through one gate and comes out at the model it asked for. */
const gateway: Build = (s) => {
  const { at } = BEATS['ai-gateway'], SIZE = 1.5, HOME = -34;
  const agent = bot(s, 1, 1.15, HOME, 0, 0, Math.PI / 2);
  s.add(M.gate(), SIZE);
  const veil = s.add(M.veil(), SIZE, 0, SIZE, 0);
  const lights = MODELS.map(({ x, z }) => { s.add(M.block(), MODEL_TOP / 7, x, 0, z); return s.add(M.blockLight(), MODEL_TOP / 7 * 1.012, x, 3 * MODEL_TOP / 7, z); });
  const asks = MODELS.map(() => cube(s, 3.4));
  const GO = 0.5, FLY = 0.9, HOP = 0.8;
  return (t, now) => {
    let through = 0, hop = 0;
    MODELS.forEach(({ x, z }, i) => {
      const k = t - at[i];
      const a = ramp(k, GO, FLY), b = ramp(k, GO + FLY, HOP);
      if (b > 0) toss(asks[i], [0, 9, 0], [x, MODEL_TOP, z], 7, b);
      else toss(asks[i], [HOME + 7, 12, 0], [0, 9, 0], 2.5, a);
      through = Math.max(through, pulse(k, GO + FLY - 0.1, 0.9));
      if (k >= 0 && k < 1) hop = ramp(k, GO - 0.35, 0.8);
      lights[i].light = 0.22 + 0.05 * breathe(now, i) + 0.75 * pulse(k, GO + FLY + HOP - 0.05, 1.9);
    });
    agent(now, hop);
    veil.light = 0.38 + 0.06 * breathe(now * 1.4) + 0.45 * through;
  };
};

export const SCENES: Record<ArtId, Build> = { sandboxes, volumes, browsers, runners, 'ai-gateway': gateway };
