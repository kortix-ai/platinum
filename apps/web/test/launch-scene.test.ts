// The sign-in launch scene runs for as long as the sign-in tab stays open, so
// the two properties that matter are pinned here without a GPU:
//   1. the static CAD buffers are well-formed (no NaN vertex silently
//      collapsing a primitive, strides the renderer assumes);
//   2. the smoke simulation reaches a steady state and STAYS there — a leak
//      or runaway spawn would grow the cloud (and the per-frame upload) for
//      every minute the tab sits idle.
// node:test like the other .ts web tests (the web tsconfig has no bun types).
//
// Run: cd apps/web && bun test test/launch-scene.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildSite } from '../app/dashboard/_launch/geometry';
import { CAP, RING_N, STRIDE, Smoke } from '../app/dashboard/_launch/smoke';
import { altitude, DISSOLVE_AT, DISSOLVE_FOR, flight, LIFTOFF } from '../app/dashboard/_launch/timeline';

const site = buildSite();

test('launch geometry: buffers have the strides the renderer binds', () => {
  assert.equal(site.linePos.length % 8, 0); // 2 verts × (xyz + sil)
  assert.equal(site.lineCol.length, site.linePos.length); // rgba per vert
  assert.equal(site.fillPos.length % 12, 0); // 3 verts × (xyz + shade)
  assert.equal(site.label.length % 15, 0); // 3 verts × (xyz + uv)
  assert.ok(site.linePos.length / 8 > 1000);
});

test('launch geometry: every vertex is finite', () => {
  for (const buf of [site.linePos, site.fillPos, site.label]) {
    for (const v of buf) assert.ok(Number.isFinite(v));
  }
});

test('launch geometry: the moving parts are contiguous groups covering every vertex', () => {
  // the liftoff draws each group with its own transform; a vertex outside
  // every group would never be drawn, one in two would be drawn twice
  const order = ['site', 'armFront', 'armBack', 'qd', 'vehicle'] as const;
  let line = 0, fill = 0;
  for (const k of order) {
    const g = site.groups[k];
    assert.equal(g.line0, line, `${k} lines start where the previous group ended`);
    assert.equal(g.fill0, fill, `${k} fills start where the previous group ended`);
    assert.ok(g.lineN > 0, `${k} has lines`);
    line += g.lineN;
    fill += g.fillN;
  }
  assert.equal(line, site.linePos.length / 4);
  assert.equal(fill, site.fillPos.length / 4);
});

test('launch geometry: the stencil strip maps the whole texture, upright', () => {
  const us: number[] = [], vs: number[] = [];
  for (let i = 0; i < site.label.length; i += 5) { us.push(site.label[i + 3]); vs.push(site.label[i + 4]); }
  assert.equal(Math.min(...us), 0);
  assert.equal(Math.max(...us), 1);
  assert.equal(Math.min(...vs), 0);
  assert.equal(Math.max(...vs), 1);
  // v runs up the stack: the bottom of the strip (smallest y) is v = 0
  let lowY = Infinity, lowV = -1;
  for (let i = 0; i < site.label.length; i += 5) if (site.label[i + 1] < lowY) { lowY = site.label[i + 1]; lowV = site.label[i + 4]; }
  assert.equal(lowV, 0);
});

// mirrors scene.ts step(): ignition at 1 s, the let-go blast for 1.4 s, the
// vortex ring growing out of it, column + boil steady
const run = (seconds: number, smoke = new Smoke(), from = 0) => {
  const dt = 1 / 30;
  let t = from;
  for (let i = 0; i < Math.round(seconds * 30); i++) {
    t += dt;
    const letGo = t > 1.02 && t < 2.4;
    smoke.update(t, dt, [letGo ? 110 : 0, 12, 7], { form: Math.max(0, t - 1.1), scale: 1, spin: 1 });
  }
  return { smoke, t };
};

test('launch smoke: reaches a bounded steady state and holds it for minutes', () => {
  const a = run(30);
  const at30 = a.smoke.count;
  const at180 = run(150, a.smoke, a.t).smoke.count;
  assert.ok(at30 > 150, `steady cloud too thin: ${at30}`);
  assert.ok(at30 < CAP && at180 < CAP, `pool saturated: ${at30} / ${at180}`);
  assert.ok(Math.abs(at180 - at30) / at30 < 0.25, `cloud drifted: ${at30} → ${at180}`);
});

test('launch smoke: the vortex ring is one persistent body once formed', () => {
  // the ring's puffs never die: after ignition they are all on screen, every
  // frame, so the cloud cannot fall apart into separate clouds
  const { smoke } = run(10);
  assert.ok(smoke.count >= RING_N, `ring incomplete: ${smoke.count} < ${RING_N}`);
  const a = Array.from(smoke.inst.subarray(0, 3));
  const b = run(10 + 1 / 30).smoke.inst.subarray(0, 3);
  // continuous motion: one frame moves a ring puff by less than a metre
  assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < 1, 'ring puff jumped');
});

test('launch smoke: every live puff is finite, above the pad, and sane', () => {
  const { smoke } = run(20);
  for (let i = 0; i < smoke.count; i++) {
    const o = i * STRIDE;
    const [x, y, z, r, dens, heat] = smoke.inst.subarray(o, o + 6);
    for (const v of [x, y, z, r, dens, heat]) assert.ok(Number.isFinite(v));
    assert.ok(y >= 0, `puff below the pad: y=${y}`);
    assert.ok(r > 0 && r < 60, `radius out of range: ${r}`);
    assert.ok(dens > 0 && dens <= 2, `density out of range: ${dens}`);
    assert.ok(heat >= 0 && heat <= 1, `heat out of range: ${heat}`);
  }
});

test('launch smoke: the fade rides in the seed slot without corrupting it', () => {
  const { smoke } = run(12);
  for (let i = 0; i < smoke.count; i++) {
    const packed = smoke.inst[i * STRIDE + 7];
    const fade = Math.floor(packed) / 255, seed = packed - Math.floor(packed);
    assert.ok(fade >= 0 && fade <= 1, `fade out of range: ${fade}`);
    assert.ok(seed >= 0 && seed < 1, `seed out of range: ${seed}`);
  }
});

test('launch smoke: deterministic (same seed → same cloud)', () => {
  const a = run(5).smoke, b = run(5).smoke;
  assert.equal(a.count, b.count);
  assert.deepEqual(Array.from(a.inst.subarray(0, a.count * STRIDE)), Array.from(b.inst.subarray(0, b.count * STRIDE)));
});

const here = import.meta.dirname;
const css = readFileSync(resolve(here, '../app/dashboard/_launch/launch.css'), 'utf8');
const pane = readFileSync(resolve(here, '../app/dashboard/_launch/launch-pane.tsx'), 'utf8');

test('launch pane: display:none below the split breakpoint', () => {
  assert.match(css, /@media \(max-width: 1023px\)\s*{\s*\.pt-launch\s*{\s*display:\s*none;/);
});

test('launch pane: the WebGL module loads only once the pane has a real box', () => {
  // the dynamic import sits behind the size gate; only a type import (erased
  // at build time) may name the module at the top level
  assert.doesNotMatch(pane, /^import (?!type\b).*['"]\.\/scene['"]/m);
  assert.match(pane, /clientWidth > 0 && stage\.clientHeight > 0/);
  assert.match(pane, /import\('\.\/scene'\)/);
});

test('liftoff timeline: holds, climbs monotonically, and always finishes', () => {
  assert.equal(altitude(0), 0);
  assert.equal(flight(LIFTOFF - 0.01, 0.2).alt, 0); // still clamped down
  let prev = -1;
  for (let L = 0; L <= DISSOLVE_AT + DISSOLVE_FOR + 0.1; L += 1 / 30) {
    const f = flight(L, 0.2352);
    assert.ok(f.alt >= prev, `altitude went backwards at ${L.toFixed(2)}s`);
    prev = f.alt;
    assert.ok(f.dissolve >= 0 && f.dissolve <= 1);
    if (L < DISSOLVE_AT) assert.equal(f.dissolve, 0);
  }
  const end = flight(DISSOLVE_AT + DISSOLVE_FOR + 0.06, 0.2352);
  assert.equal(end.dissolve, 1);
  assert.ok(end.done);
  assert.ok(end.alt > 40, `stack barely left the pad: ${end.alt} m`);
  assert.equal(end.anchorX, 0.5); // panned to centre
});

test('liftoff timeline: a skip goes straight to the dissolve and ends early', () => {
  const skipAt = 0.9;
  assert.ok(!flight(skipAt + 0.3, 0.2, skipAt, 0.32).done);
  assert.ok(flight(skipAt + 0.38, 0.2, skipAt, 0.32).done);
});

// The handoff is load-bearing in page.tsx (@ts-nocheck, so nothing else
// checks it): Login must sit in the same keyed fragment slot in the signed-out
// and the signed-in return, or a successful sign-in remounts it and the
// running scene dies mid-liftoff; and the OAuth button must drop the flag
// BEFORE leaving the page, or the cold liftoff never plays.
const page = readFileSync(resolve(here, '../app/dashboard/page.tsx'), 'utf8');
test('liftoff handoff: Login keeps one instance across the sign-in', () => {
  assert.match(page, /key: 'login'/);
  assert.match(page, /if \(!sessionAuthed\) return h\(React\.Fragment, null, null, loginEl\);/);
  assert.match(page, /return h\(React\.Fragment, null, h\(ChartThemeCtx\.Provider/);
  assert.match(page, /\)\), loginEl\);\n}/);
});

test('liftoff handoff: OAuth marks the liftoff before redirecting', () => {
  assert.match(page, /markLiftoff\(\); window\.location\.href = j\.url;/);
});
