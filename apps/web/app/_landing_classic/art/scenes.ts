// The moving 3D side of each product picture. Every function returns a pure pose for a moment `t` of the loop
// (timeline.ts), so the pieces and the DOM windows beside them always tell the same story; `now` only drives idling.

import * as THREE from 'three';
import * as M from './models';
import type { Build, Piece } from './engine';
import { BEATS, SPOTS, type ArtId } from './timeline';

const clamp = (v: number) => Math.min(1, Math.max(0, v));
const ramp = (t: number, a: number, len: number) => clamp((t - a) / len);
const ease = (k: number) => (k < 0.5 ? 4 * k ** 3 : 1 - (-2 * k + 2) ** 3 / 2);
/** up fast, down slow: a light answering an arrival */
const pulse = (t: number, a: number, len = 1.4) => (t < a ? 0 : (1 - ramp(t, a, len)) ** 2);
const breathe = (now: number, i = 0) => Math.sin(now * 1.1 + i * 1.9);
const v = new THREE.Vector3();

/** moves a packet along a track between two moments, hidden outside them */
function carry(p: Piece, track: { at: (k: number, o: THREE.Vector3) => THREE.Vector3 }, t: number, a: number, len: number, back = false) {
  const k = ramp(t, a, len);
  p.visible = k > 0 && k < 1;
  if (!p.visible) return;
  const e = ease(k);
  track.at(back ? 1 - e : e, v);
  p.position.set(v.x, 1.6 + Math.sin(k * Math.PI) * 1.2, v.z);
}

const sandboxes: Build = (s) => {
  const S = SPOTS.sandboxes, at = BEATS.sandboxes.at;
  const tracks = S.copies.map((c, i) => s.track(S.parent, c, i === 2 ? 'x' : 'z'));
  const parent = s.piece(M.computer(), S.parent, 1.35);
  const copies = S.copies.map((c) => s.piece(M.computer(), c, 0.78));
  const packets = S.copies.map(() => s.packet());
  return (t, now) => {
    parent.light = 0.86 + 0.1 * breathe(now * 2);
    copies.forEach((c, i) => {
      const land = at[7 + i];
      const out = ramp(t, BEATS.sandboxes.total - 0.9, 0.8);
      c.build(ramp(t, land - 0.25, 0.9) - out);
      c.light = ramp(t, land + 0.6, 0.3) * (0.84 + 0.12 * breathe(now * 2, i + 1));
      carry(packets[i], tracks[i], t, land - 1.1, 1);
      tracks[i].light = 0.16 + 0.5 * ramp(t, land - 1.1, 0.4) * (1 - out);
    });
  };
};

const volumes: Build = (s) => {
  const S = SPOTS.volumes, at = BEATS.volumes.at;
  const tracks = [s.track(S.agents[0], S.drive, 'x'), s.track(S.agents[1], S.drive, 'z'), s.track(S.agents[2], S.drive, 'z')];
  const out = s.track(S.drive, S.bucket, 'x');
  const agents = S.agents.map((a) => s.piece(M.terminal(), a, 1));
  s.piece(M.driveFoot(), S.drive);
  const disks = Array.from({ length: M.DISKS }, () => [s.piece(M.seam(), S.drive), s.piece(M.platter(), S.drive)] as const);
  const cap = s.piece(M.driveCap(), S.drive);
  const pail = s.piece(M.bucket(), S.bucket, 1.05);
  const packets = [0, 1, 2].map(() => s.packet());
  const copy = s.packet(1.3);
  return (t, now) => {
    let hit = 0;
    let lift = 0;
    [0, 1, 2].forEach((i) => {
      const go = at[i * 2], land = at[i * 2 + 1];
      carry(packets[i], tracks[i], t, go + 0.3, land - go - 0.3);
      const on = t >= go && t < land + 0.6 ? 1 : 0;
      agents[i].light = 0.6 + 0.4 * on;
      tracks[i].light = 0.2 + 0.45 * on;
      hit = Math.max(hit, pulse(t, land, 2));
      lift = Math.max(lift, Math.sin(ramp(t, land, 0.9) * Math.PI));
    });
    // a write lands: the platters part by a hair, the seams light, and it settles
    disks.forEach(([seam, disk], n) => {
      const y = 1 + n * 4 + lift * n * 0.28;
      seam.position.y = y; disk.position.y = y + 1;
      seam.light = 0.5 + 0.08 * breathe(now, n) + 0.42 * hit;
    });
    cap.position.y = 1 + M.DISKS * 4 + lift * M.DISKS * 0.28;
    cap.light = 0.5 + 0.5 * hit;
    carry(copy, out, t, at[5] + 0.5, 1.1);
    out.light = 0.18 + 0.4 * (t > at[5] + 0.3 && t < at[5] + 1.8 ? 1 : 0);
    pail.light = 0.5 + 0.5 * pulse(t, at[5] + 1.5, 1.6);
  };
};

const BOT = 0.98;
const browsers: Build = (s) => {
  const S = SPOTS.browsers, at = BEATS.browsers.at;
  const bot = s.piece(M.robot(), S.robot, BOT);
  const look = s.piece(M.eyes(), S.robot, BOT);
  const home = bot.position.clone();
  return (t, now) => {
    // it works while it drives, and waits while you do
    const waiting = ramp(t, at[6], 0.5) - ramp(t, at[9], 0.5);
    const bob = Math.max(0, Math.sin(now * 2.1)) * 0.35 * (1 - waiting);
    bot.position.set(home.x, bob, home.z);
    bot.light = 0.9 - 0.6 * waiting;
    const blink = now % 3.7 < 0.13 ? 0.12 : 1 - 0.55 * waiting;
    look.scale.set(BOT, BOT * blink, BOT);
    const glance = Math.sin(now * 0.7) * 0.9 * (1 - waiting);
    look.position.set(home.x + glance, bob + (10.5 - blink) * BOT, home.z + 2.75 * BOT);
  };
};

const runners: Build = (s) => {
  const S = SPOTS.runners, at = BEATS.runners.at;
  const pads = S.pods.map((p) => s.piece(M.pad(), p));
  const boxes = S.pods.map((p) => s.piece(M.container(), p));
  const sparks = S.pods.map((p) => { const k = s.packet(1); s.put(k, p); return k; });
  // slots 0, 1 and 3 are done and gone; 2 and 4 run. When a job ends its sandbox is deleted and the next job
  // gets a new one in another slot, so nothing is ever reused in place.
  const life: [number, number][] = [[at[4], 99], [at[2], 99], [-9, at[1]], [-9, -9], [-9, at[3]]];
  return (t, now) => {
    const reset = ramp(t, BEATS.runners.total - 0.9, 0.85);
    boxes.forEach((b, i) => {
      const [from, to] = life[i];
      let p = ramp(t, from, 1) - ramp(t, to, 0.9);
      if (to === 99) p -= reset;                        // the loop's end puts back the opening picture
      else if (from < 0 && to > 0) p = Math.max(p, reset);
      b.build(p);
      b.position.y = 1;
      const run = p >= 1;
      const y = 9.2 + 0.35 * breathe(now * 2, i);
      sparks[i].visible = run;
      sparks[i].position.y = y;
      sparks[i].rotation.y = now * 0.9 + i;
      pads[i].light = 1;
    });
  };
};

const gateway: Build = (s) => {
  const S = SPOTS['ai-gateway'], at = BEATS['ai-gateway'].at;
  const mouth: [number, number] = [S.gate[0], S.gate[1]];
  const ins = [s.track(S.callers[0], mouth, 'x'), s.track(S.callers[1], mouth, 'z')];
  const outs = [s.track(mouth, S.models[0], 'z'), s.track(mouth, S.models[1], 'z'), s.track(mouth, S.models[2], 'x')];
  const callers = [s.piece(M.terminal(), S.callers[0], 1.15), s.piece(M.phone(), S.callers[1], 1)];
  s.piece(M.gate(), S.gate, 0.92);
  const veil = s.piece(M.veil(), S.gate, 0.92);
  veil.position.y = 0.92;
  const racks = S.models.map((m) => s.piece(M.blades(), m, 0.92));
  const lights = S.models.map((m) => { const l = s.piece(M.bladeLights(), m, 0.92); l.position.x += 2.6; l.position.z += 4.2; return l; });
  const packets = [0, 1, 2].flatMap(() => [s.packet(), s.packet()]);
  return (t, now) => {
    let through = 0;
    ins.forEach((k) => { k.light = 0.2; });
    callers.forEach((c) => { c.light = 0.65; });
    racks.forEach((_, i) => {
      const go = at[i * 3], mid = at[i * 3 + 1], hit = at[i * 3 + 2];
      const who = i % 2;
      carry(packets[i * 2], ins[who], t, go + 0.1, mid - go - 0.1);
      carry(packets[i * 2 + 1], outs[i], t, mid, hit - mid);
      const on = t >= go && t < hit + 1 ? 1 : 0;
      if (on) { ins[who].light = 0.65; callers[who].light = 1; }
      outs[i].light = t >= mid && t < hit + 1 ? 0.75 : 0.18;
      lights[i].light = 0.4 + 0.6 * pulse(t, hit - 0.05, 2.6);
      through = Math.max(through, pulse(t, mid - 0.1, 1));
    });
    veil.light = 0.4 + 0.05 * breathe(now) + 0.4 * through;
  };
};

export const SCENES: Record<ArtId, Build> = { sandboxes, volumes, browsers, runners, 'ai-gateway': gateway };
