// WebGLOnly (app/_landing/webgl-only.tsx) mounts its scene only once its box comes near the viewport. On a phone
// the journey pane is 6,646 px down the home page (390x844), and until 2026-11-15 the 146 KB three.js chunk, the
// largest script on the page, downloaded and built a scene on load anyway. Mounted in a DOM with a fake
// IntersectionObserver and a fake WebGL context.
import { afterEach, expect, test } from 'bun:test';
import React, { act } from 'react';
import { Window } from 'happy-dom';

// react-dom loads under a DOM, then the globals go back (spawn-sandbox-modal-runtime.test.mjs says why).
const boot = new Window();
const outside = Object.fromEntries(['window', 'document', 'navigator'].map((k) => [k, globalThis[k]]));
Object.assign(globalThis, { window: boot, document: boot.document, navigator: boot.navigator });
const { createRoot } = await import('react-dom/client');
Object.assign(globalThis, outside);

const { default: WebGLOnly, NEAR_MARGIN } = await import('../app/_landing/webgl-only.tsx');

const cleanups = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

async function mount() {
  const window = new Window({ url: 'https://platinum.dev/' });
  const keys = ['window', 'document', 'navigator', 'IntersectionObserver', 'IS_REACT_ACT_ENVIRONMENT'];
  const prev = Object.fromEntries(keys.map((k) => [k, globalThis[k]]));
  const observers = [];
  class FakeIO {
    constructor(cb, opts) { this.cb = cb; this.opts = opts; this.watched = []; this.live = true; observers.push(this); }
    observe(el) { this.watched.push(el); }
    disconnect() { this.live = false; }
    fire(isIntersecting) { if (this.live) this.cb(this.watched.map((target) => ({ target, isIntersecting }))); }
  }
  // The probe asks a canvas for a context: hand it one, the way a browser with WebGL does. happy-dom shares one
  // HTMLCanvasElement.prototype between every Window in the process, so the stub goes back in the cleanup: left in
  // place, every later test file's DOM had WebGL (CI 2026-11-17: scene-viewer.test.mjs, run after this file, mounted
  // the scene instead of its still and failed).
  const canvas = window.HTMLCanvasElement.prototype;
  const getContext = Object.getOwnPropertyDescriptor(canvas, 'getContext');
  canvas.getContext = () => ({ getExtension: () => null });
  cleanups.push(() => { if (getContext) Object.defineProperty(canvas, 'getContext', getContext); else delete canvas.getContext; });
  Object.assign(globalThis, { window, document: window.document, navigator: window.navigator, IntersectionObserver: FakeIO, IS_REACT_ACT_ENVIRONMENT: true });
  let scenes = 0;
  function Scene() { scenes++; return React.createElement('canvas', { 'data-scene': '1' }); }
  const host = window.document.createElement('div');
  window.document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(React.createElement(WebGLOnly, { fallback: React.createElement('i', { 'data-still': '1' }) }, React.createElement(Scene))));
  cleanups.push(async () => { await act(async () => root.unmount()); Object.assign(globalThis, prev); });
  return { host, observers, scenes: () => scenes };
}

test('the scene does not mount while its box is far from the viewport', async () => {
  const m = await mount();
  expect(m.observers).toHaveLength(1);
  expect(m.observers[0].opts.rootMargin).toBe(NEAR_MARGIN);
  expect(m.scenes()).toBe(0);
  expect(m.host.querySelector('[data-scene]')).toBeNull();
  expect(m.host.querySelector('[data-still]')).toBeNull();   // nor the still: nothing to fetch for an unseen box
  await act(async () => m.observers[0].fire(false));
  expect(m.scenes()).toBe(0);
});

test('it mounts once the box comes near, and stops watching', async () => {
  const m = await mount();
  await act(async () => m.observers[0].fire(true));
  expect(m.host.querySelector('[data-scene]')).not.toBeNull();
  expect(m.observers[0].live).toBe(false);
  const after = m.scenes();
  await act(async () => m.observers[0].fire(false));   // scrolling away again does not unmount it
  expect(m.host.querySelector('[data-scene]')).not.toBeNull();
  expect(m.scenes()).toBe(after);
});

test('the wrapper is an absolute inset-0 box, like the two scenes it holds', async () => {
  const m = await mount();
  const box = m.host.firstElementChild;
  expect(box.style.position).toBe('absolute');
  expect(['0', '0px']).toContain(box.style.inset || box.style.top);
});
