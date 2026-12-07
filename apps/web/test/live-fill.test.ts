// The embeddable live page (/live) draws the browser's page as Chrome does under its toolbar: as large as the
// screen allows, against the toolbar, never cropped, and the area the page's shape leaves takes the colour of the
// page's edge beside it instead of a grey band. It never resizes the browser: the frames are asked at its size.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bandsOf, edgeColor, fillStyle, pageRect, sameEdges } from '../app/live/page-fill';

const read = (p: string) => readFileSync(join(import.meta.dirname, '..', p), 'utf8');

/** An edge of RGBA pixels: `n` of each [r, g, b] in turn. */
const edge = (...runs: Array<[number, [number, number, number]]>) => {
  const out: number[] = [];
  for (const [n, [r, g, b]] of runs) for (let i = 0; i < n; i++) out.push(r, g, b, 255);
  return Uint8ClampedArray.from(out);
};

test('the page fills the screen\'s width against the toolbar, at its own aspect, and is never cropped', () => {
  // Dev's default browser (1366x649 viewport) in the 1440x900 viewer's screen (1440x814 once the empty footer is gone).
  assert.deepEqual(pageRect(1440, 814, 1366, 649), { width: 1440, height: 684, left: 0, top: 0 });
  // Scaled up too: a frame smaller than the screen fills it (it used to stay at its own size, banded on four sides).
  assert.deepEqual(pageRect(1920, 1000, 1366, 649), { width: 1920, height: 912, left: 0, top: 0 });
  // A 420x800 panel (Kortix's): the page's whole width, from the toolbar down.
  assert.deepEqual(pageRect(420, 714, 1366, 649), { width: 420, height: 199, left: 0, top: 0 });
  // A short, wide screen: the page's whole height, centred across, still against the toolbar.
  assert.deepEqual(pageRect(1000, 400, 1366, 649), { width: 841, height: 400, left: 79, top: 0 });
  for (const [bw, bh, pw, ph] of [[1440, 814, 1366, 649], [420, 714, 1920, 1080], [1000, 400, 1280, 720], [777, 333, 500, 1080]]) {
    const r = pageRect(bw, bh, pw, ph);
    assert.ok(r.width <= bw && r.height <= bh, 'inside the screen: nothing of the page is cut off');
    assert.equal(r.top, 0);
    assert.ok(Math.abs(r.width / r.height - pw / ph) < 0.01, 'the page\'s own aspect');
    assert.ok(r.width === bw || r.height === bh, 'as large as fits');
  }
  assert.deepEqual(pageRect(0, 0, 1366, 649), { width: 0, height: 0, left: 0, top: 0 });
});

test('the band is under the page, beside it, or none; a pixel of rounding is none', () => {
  assert.equal(bandsOf(1440, 814, pageRect(1440, 814, 1366, 649)), 'below');
  assert.equal(bandsOf(1000, 400, pageRect(1000, 400, 1366, 649)), 'beside');
  assert.equal(bandsOf(1366, 649, pageRect(1366, 649, 1366, 649)), 'none');
  assert.equal(bandsOf(1367, 650, pageRect(1367, 650, 1366, 649)), 'none');
  assert.equal(bandsOf(0, 0, pageRect(0, 0, 1366, 649)), 'none');
});

test('an edge\'s colour is the one most of it shares, through JPEG noise and text; an edge of many colours has none', () => {
  // example.com's #eeeeee, give or take the encoder's noise, across a bucket boundary (239/240).
  assert.equal(edgeColor(edge([40, [238, 238, 238]], [40, [240, 240, 241]], [48, [237, 239, 238]])), 'rgb(238, 239, 239)');
  // White with dark text crossing the edge: white.
  assert.equal(edgeColor(edge([90, [255, 255, 255]], [38, [32, 33, 36]])), 'rgb(255, 255, 255)');
  // A dark page.
  assert.equal(edgeColor(edge([128, [18, 18, 18]])), 'rgb(18, 18, 18)');
  // Four colours in equal parts (a photo, a gradient): none holds half.
  assert.equal(edgeColor(edge([32, [200, 30, 30]], [32, [30, 200, 30]], [32, [30, 30, 200]], [32, [240, 240, 240]])), null);
  // No frame drawn yet: transparent pixels are no colour.
  assert.equal(edgeColor(new Uint8ClampedArray(128 * 4)), null);
  assert.equal(edgeColor(new Uint8ClampedArray(0)), null);
});

test('the band takes the edge\'s colour, each side its own; an edge of many colours keeps the frame\'s grey', () => {
  assert.deepEqual(fillStyle('below', { below: 'rgb(238, 238, 238)' }), { backgroundColor: 'rgb(238, 238, 238)' });
  assert.deepEqual(fillStyle('below', { below: null }), {});
  assert.deepEqual(fillStyle('beside', { left: 'rgb(1, 2, 3)', right: 'rgb(1, 2, 3)' }), { backgroundColor: 'rgb(1, 2, 3)' });
  assert.deepEqual(fillStyle('beside', { left: 'rgb(1, 2, 3)', right: null }),
    { backgroundImage: 'linear-gradient(90deg, rgb(1, 2, 3) 50%, var(--lv-frame) 50%)' });
  assert.deepEqual(fillStyle('beside', { left: null, right: null }), {});
  assert.deepEqual(fillStyle('none', { below: 'rgb(1, 2, 3)' }), {});
  assert.ok(sameEdges({ below: 'a' }, { below: 'a' }) && !sameEdges({ below: 'a' }, { below: null }));
});

test('the live page places the canvas itself, asks frames at its screen\'s size, and never resizes the browser', () => {
  const page = read('app/live/live-page.tsx');
  const css = read('app/live/live.css');
  // The canvas is where pageRect says, not shrunk by max-width/max-height to its frame's own size.
  assert.match(page, /const rect = pageRect\(box\.w, box\.h, page\.w, page\.h\);/);
  assert.match(page, /style=\{\{ left: rect\.left, top: rect\.top, width: rect\.width, height: rect\.height,/);
  assert.match(css, /\.lv-canvas \{ position: absolute; display: block; outline: none; \}/);
  assert.doesNotMatch(css, /max-width: 100%; max-height: 100%/);
  // No outline on the canvas itself: it would draw the page's bottom edge as a line; its focus is the screen's ring.
  assert.doesNotMatch(css, /\.lv-canvas:focus-visible \{ outline/);
  // The band's paint is the page's edge, read on a canvas of its own.
  assert.match(page, /<div ref=\{screenRef\} className=\{'lv-screen' \+ \(interact \? ' driving' : ''\)\} style=\{fillStyle\(bands, edges\)\}>/);
  assert.match(page, /getContext\('2d', \{ willReadFrequently: true \}\)/);
  // Frames at the screen's size, restarted only on a real change, and not while the display stream shows.
  assert.match(page, /const next = screencastSize\(\{ width: box\.w, height: box\.h \}, window\.devicePixelRatio \|\| 1\);\n    if \(needsRescreen\(shotRef\.current, next\)\) \{ shotRef\.current = next; live\.screencast\(next\); \}/);
  assert.match(page, /if \(!box\.w \|\| !box\.h \|\| screenLive\) return;/);
  // No link of any mode resizes the browser from here (liveScope.ts allows none of these anyway).
  for (const m of ['Emulation.', 'Browser.setWindowBounds', 'setDeviceMetricsOverride', 'setVisibleSize']) assert.ok(!page.includes(m), m);
  // No empty footer bar under the page: it shows only with something to say.
  assert.match(page, /\{\(foot \|\| info\?\.origin_rules\?\.length\) \? \(\n\s*<footer className="lv-foot">/);
});
