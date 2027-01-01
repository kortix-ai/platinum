// /design-system's live 3D viewer (app/design-system/scene-viewer.tsx), mounted in a DOM. It is off until the
// reader turns it on: no canvas, no three.js, the render in the stage. Turned on in a browser without WebGL (this
// DOM has none), the render stays and nothing throws, for a journey scene and for the launch tower.
import { afterEach, expect, test } from 'bun:test';
import React, { act } from 'react';
import { Window } from 'happy-dom';

// react-dom loads under a DOM, then the globals go back (spawn-sandbox-modal-runtime.test.mjs says why).
const boot = new Window();
const outside = Object.fromEntries(['window', 'document', 'navigator'].map((k) => [k, globalThis[k]]));
Object.assign(globalThis, { window: boot, document: boot.document, navigator: boot.navigator });
const { createRoot } = await import('react-dom/client');
Object.assign(globalThis, outside);

const { default: SceneViewer } = await import('../app/design-system/scene-viewer.tsx');
const { LINES, lineAt, sceneProgress } = await import('../app/_landing/journey/bands.ts');

const CHOICES = [
  { key: 'satellite', name: 'Satellite', start: 0.45, still: '/brand/3d/preview/platinum-3d-platform-1920x1200.jpg' },
  { key: 'quark', name: 'Quark confinement', start: 0.5, still: '/brand/3d/preview/platinum-3d-quark-1920x1200.jpg' },
  { key: 'launch', name: 'Launch tower', start: 0.35, still: '/brand/3d/preview/platinum-3d-launch-1920x1200.jpg' },
];

const cleanups = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

async function mount() {
  const window = new Window({ url: 'https://platinum.dev/design-system' });
  const keys = ['window', 'document', 'navigator', 'IntersectionObserver', 'ResizeObserver', 'IS_REACT_ACT_ENVIRONMENT'];
  const prev = Object.fromEntries(keys.map((k) => [k, globalThis[k]]));
  class Quiet { observe() {} disconnect() {} unobserve() {} }
  // A browser's IntersectionObserver reports each target's current state once after observe(). The stage is on
  // screen, so it reports it intersecting; WebGLOnly mounts nothing, not even the render, until it hears that.
  class OnScreen {
    constructor(cb) { this.cb = cb; this.live = true; }
    observe(target) { queueMicrotask(() => { if (this.live) this.cb([{ target, isIntersecting: true }], this); }); }
    disconnect() { this.live = false; }
    unobserve() {}
  }
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  Object.assign(globalThis, { window, document: window.document, navigator: window.navigator, IntersectionObserver: OnScreen, ResizeObserver: Quiet, IS_REACT_ACT_ENVIRONMENT: true });
  const errors = [];
  const onError = (e) => errors.push(String(e?.error ?? e));
  window.addEventListener('error', onError);
  const host = window.document.createElement('div');
  window.document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(React.createElement(SceneViewer, { choices: CHOICES })));
  cleanups.push(async () => { await act(async () => root.unmount()); Object.assign(globalThis, prev); });
  const $ = (s) => host.querySelector(s);
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });
  return { host, $, errors, settle, window };
}

test('off by default: the render in the stage, no canvas, no Depth, the landing’s readout for that point', async () => {
  const m = await mount();
  expect(m.$('.pt-ds-stage-still').getAttribute('src')).toBe(CHOICES[0].still);
  expect(m.$('canvas')).toBeNull();
  expect(m.$('input[type="range"]')).toBeNull();
  const btn = m.$('button');
  expect(btn.textContent).toBe('Turn on 3D');
  expect(btn.getAttribute('aria-pressed')).toBe('false');
  expect(m.$('.pt-ds-stage-line').textContent).toBe(LINES[lineAt(sceneProgress('satellite', 0.45))]);
  expect(m.$('.pt-ds-stage-line').textContent).toBe('Isolation, by design.');
});

test('the scene picker swaps the render and the line while off', async () => {
  const m = await mount();
  const sel = m.$('select');
  await act(async () => { sel.value = 'quark'; sel.dispatchEvent(new m.window.Event('change', { bubbles: true })); });
  expect(m.$('.pt-ds-stage-still').getAttribute('src')).toBe(CHOICES[1].still);
  expect(m.$('.pt-ds-stage-line').textContent).toBe('Contained at the boundary.');
});

test('turned on without WebGL, the render stays: a journey scene and the launch tower', async () => {
  const m = await mount();
  await act(async () => m.$('button').click());
  await m.settle();
  expect(m.$('button').textContent).toBe('Turn off 3D');
  expect(m.$('button').getAttribute('aria-pressed')).toBe('true');
  expect(m.$('input[type="range"]')).not.toBeNull();
  expect(m.$('.pt-ds-stage .pt-ds-stage-still').getAttribute('src')).toBe(CHOICES[0].still);   // WebGLOnly's fallback
  expect(m.$('.pt-ds-stage canvas')).toBeNull();
  expect([...m.host.querySelectorAll('button')].map((b) => b.textContent)).not.toContain('Save PNG');   // no scene, no frame
  const sel = m.$('select');
  await act(async () => { sel.value = 'launch'; sel.dispatchEvent(new m.window.Event('change', { bubbles: true })); });
  for (let i = 0; i < 20 && m.$('.pt-ds-stage canvas'); i++) await m.settle();   // mountLaunch returns null: no WebGL2
  expect(m.$('.pt-ds-stage .pt-ds-stage-still').getAttribute('src')).toBe(CHOICES[2].still);
  expect(m.$('.pt-ds-stage').className).toContain('dark-only');
  expect(m.errors).toEqual([]);
});

test('a saved frame is named for its scene and depth', async () => {
  const { snapshotName } = await import('../app/design-system/scene-viewer.tsx');
  expect(snapshotName('quark', 0.5)).toBe('platinum-3d-quark-50.png');
  expect(snapshotName('satellite', 0.004)).toBe('platinum-3d-satellite-0.png');
});
