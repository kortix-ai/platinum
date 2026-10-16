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
import { CAP, STRIDE, Smoke } from '../app/dashboard/_launch/smoke';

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

// mirrors scene.ts step(): ignition at 1 s, burst for 1.4 s, then steady
const run = (seconds: number, smoke = new Smoke(), from = 0) => {
  const dt = 1 / 30;
  let t = from;
  for (let i = 0; i < Math.round(seconds * 30); i++) {
    t += dt;
    const burst = t > 1.02 && t < 2.4 ? 1 : 0;
    smoke.update(t, dt, [burst ? 115 : 24, 6.5], burst);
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
