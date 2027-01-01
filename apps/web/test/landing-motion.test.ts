// prefers-reduced-motion on the landing's WebGL. Until 2026-11-14 journey-canvas.tsx read the setting and then
// ignored it (`const p = reduced ? getProgress() : getProgress()`): with "Reduce motion" on, the 3D scene kept
// spinning and following the mouse and the violet grain behind it never stopped. These tests hold the stopped
// clock, the frame loop that draws only to follow the reader, and the wiring in both components.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SETTLE_FRAMES, STILL_T, frameLoop, sceneClock } from '../app/_landing/motion';

const WEB = resolve(import.meta.dirname, '..');
const src = (p: string) => readFileSync(join(WEB, p), 'utf8');

/** A requestAnimationFrame that runs only when the test says a frame passed. */
function fakeClock() {
  let next = 1;
  let ms = 0;
  const queued = new Map<number, () => void>();
  return {
    raf: (cb: () => void) => { queued.set(next, cb); return next++; },
    caf: (id: number) => { queued.delete(id); },
    now: () => ms,
    pending: () => queued.size,
    /** One display refresh: every queued callback runs once. */
    frame() {
      ms += 16;
      const cbs = [...queued.values()];
      queued.clear();
      cbs.forEach((cb) => cb());
    },
    frames(n: number) { for (let i = 0; i < n; i++) this.frame(); },
  };
}

test('sceneClock: moving time advances (dt capped at 50 ms); reduced time stands at STILL_T with dt 0', () => {
  assert.deepEqual(sceneClock(false, 1000, 1984, 2000), { t: 1, dt: 0.016 });
  assert.deepEqual(sceneClock(false, 0, 0, 900), { t: 0.9, dt: 0.05 });
  for (const now of [0, 16, 60_000]) assert.deepEqual(sceneClock(true, 0, 0, now), { t: STILL_T, dt: 0 });
});

test('frameLoop moving: a frame every refresh while on screen, paused off screen, resumed once', () => {
  const c = fakeClock();
  const drawn: number[] = [];
  const loop = frameLoop(false, (t) => drawn.push(t), c);
  c.frames(100);
  assert.equal(drawn.length, 100);
  assert.ok(drawn[99] > drawn[0], 'time moves');
  loop.setVisible(false);
  c.frames(10);
  assert.equal(drawn.length, 101, 'the frame already queued runs, then nothing');
  loop.setVisible(true);
  loop.setVisible(true);
  assert.equal(c.pending(), 1, 'coming back queues one frame, not two');
  c.frames(5);
  assert.equal(drawn.length, 106);
  loop.stop();
  assert.equal(c.pending(), 0);
  c.frames(5);
  assert.equal(drawn.length, 106);
});

test('frameLoop reduced: frames settle and stop; a scroll or a resize wakes it; every frame is the same moment', () => {
  const c = fakeClock();
  const drawn: Array<[number, number]> = [];
  const loop = frameLoop(true, (t, dt) => drawn.push([t, dt]), c);
  c.frames(SETTLE_FRAMES + 50);
  assert.equal(drawn.length, SETTLE_FRAMES, 'it stops after the settle frames');
  assert.equal(c.pending(), 0, 'and nothing is queued while the reader does nothing');
  loop.wake();                       // the reader scrolled, or the canvas was resized and cleared
  loop.wake();
  assert.equal(c.pending(), 1);
  c.frames(SETTLE_FRAMES + 50);
  assert.equal(drawn.length, 2 * SETTLE_FRAMES);
  c.frames(10);
  loop.wake();                       // a wake mid-settle extends it rather than doubling frames
  c.frames(10);
  loop.wake();
  c.frames(SETTLE_FRAMES + 10);
  assert.equal(drawn.length, 2 * SETTLE_FRAMES + 10 + SETTLE_FRAMES);
  assert.ok(drawn.every(([t, dt]) => t === STILL_T && dt === 0), 'the scene never sees time pass');
  loop.setVisible(false);
  loop.wake();
  assert.equal(c.pending(), 0, 'off screen nothing draws');
  loop.setVisible(true);
  assert.equal(c.pending(), 1, 'back on screen it draws again');
});

test('the 3D scene and the backdrop are wired to it', () => {
  const canvas = src('app/_landing/journey-canvas.tsx');
  assert.doesNotMatch(canvas, /reduced \? getProgress\(\) : getProgress\(\)/);
  assert.match(canvas, /const reduced = prefersReducedMotion\(\)/);
  assert.match(canvas, /frameLoop\(reduced,/, 'the loop is told');
  assert.match(canvas, /hasHover = !reduced &&/, 'no mouse parallax when reduced');
  assert.match(canvas, /if \(!reduced\) mount\.addEventListener\('pointerdown'/, 'no click burst when reduced');
  assert.match(canvas, /reduced \? subscribeProgress\(loop\.wake\)/, 'a still scene draws on scroll');
  assert.match(canvas, /mgr\.resize\(w, h\);\s*loop\.wake\(\);/, 'and after a resize clears it');
  assert.doesNotMatch(canvas, /requestAnimationFrame/, 'every frame goes through frameLoop');

  const noise = src('app/_landing/journey-noise-bg.tsx');
  assert.match(noise, /setMoving\(!prefersReducedMotion\(\)\)/);
  assert.match(noise, /\{moving === false && still\}/, 'reduced: the still field');
  assert.match(noise, /\{moving && \(\s*<WebGLOnly fallback=\{still\}>\s*<GrainGradient/, 'the shader only when moving');
});

test('the stopped clock still reaches the satellite: no per-t dedupe, the manager updates an instance once', () => {
  // The satellite is registered for two bands. It used to skip update() when t equalled the last frame's t (to
  // run once during its own crossfade); with the clock stopped at STILL_T that skipped EVERY frame after the
  // first, so under reduced motion it ignored the scroll through both its bands and its engine never lit.
  const sat = src('app/_landing/journey/scene1-satellite.ts');
  assert.doesNotMatch(sat, /t === this\.lastFrameT/);
  assert.doesNotMatch(sat, /lastFrameT/);
  const mgr = src('app/_landing/journey/scene-manager.ts');
  assert.match(mgr, /if \(b !== a && this\.scenes\[b\] !== this\.scenes\[a\]\) this\.scenes\[b\]\.update\(/);
});
