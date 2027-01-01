// The embeddable live page (/live) draws the browser's page as Chrome does under its toolbar: as large as the
// screen allows, against the toolbar, never cropped, and the area the page's shape leaves takes the colour of the
// page's edge beside it instead of a grey band. It never resizes the browser: the frames are asked at its size.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterRead, bandsOf, edgeColor, edgeLines, fillStyle, fittedShot, mergeEdges, pageRect, sameEdges } from '../app/live/page-fill';

const read = (p: string) => readFileSync(join(import.meta.dirname, '..', p), 'utf8');

type RGB = [number, number, number];
/** An edge of RGBA pixels: `n` of each [r, g, b] in turn. */
const edge = (...runs: Array<[number, RGB]>) => {
  const out: number[] = [];
  for (const [n, [r, g, b]] of runs) for (let i = 0; i < n; i++) out.push(r, g, b, 255);
  return Uint8ClampedArray.from(out);
};
/** A w x h image whose pixel at (x, y) is `at(x, y)`. */
const image = (w: number, h: number, at: (x: number, y: number) => RGB) => {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const [r, g, b] = at(x, y); out.set([r, g, b, 255], (y * w + x) * 4); }
  return out;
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
  // Four colours in equal parts (a photo, a gradient): none holds half, so null (the blank page's colour).
  assert.equal(edgeColor(edge([32, [200, 30, 30]], [32, [30, 200, 30]], [32, [30, 30, 200]], [32, [240, 240, 240]])), null);
  // Nothing drawn (a canvas cleared between two tabs): undefined, which keeps the last colour.
  assert.equal(edgeColor(new Uint8ClampedArray(128 * 4)), undefined);
  assert.equal(edgeColor(new Uint8ClampedArray(0)), undefined);
});

test('the edges are read from one small copy of the frame: its last row, or its first and last columns', () => {
  // A white page with a dark footer row at the bottom, a grey scrollbar column on the right, and red text inside.
  const w = 16, h = 8;
  const px = image(w, h, (x, y) => (y === h - 1 ? [20, 20, 20] : x === w - 1 ? [241, 241, 241] : x > 4 && x < 9 && y === 3 ? [200, 0, 0] : [255, 255, 255]));
  assert.deepEqual(edgeLines(px, w, h, 'below'), { below: 'rgb(20, 20, 20)' });
  // The columns: left is white (its last pixel is the footer: one of eight), right is the scrollbar's grey.
  assert.deepEqual(edgeLines(px, w, h, 'beside'), { left: 'rgb(255, 255, 255)', right: 'rgb(241, 241, 241)' });
  assert.deepEqual(edgeLines(px, w, h, 'none'), {});
  assert.deepEqual(edgeLines(px, 0, 0, 'below'), {});
  assert.deepEqual(edgeLines(px.subarray(0, 8), w, h, 'below'), {}, 'a short buffer reads nothing');
  // A cleared copy reads nothing, and the last colour stays; a busy edge does replace it.
  assert.deepEqual(edgeLines(new Uint8ClampedArray(w * h * 4), w, h, 'below'), { below: undefined });
  assert.deepEqual(mergeEdges({ below: 'rgb(1, 2, 3)' }, { below: undefined }), { below: 'rgb(1, 2, 3)', left: undefined, right: undefined });
  assert.deepEqual(mergeEdges({ below: 'rgb(1, 2, 3)' }, { below: null }), { below: null, left: undefined, right: undefined });
});

test('a read of nothing keeps the last colour once (between two tabs) and drops it on the next (a tab that draws nothing)', () => {
  const last = { below: 'rgb(20, 20, 20)' };
  const nothing = { below: undefined };
  const one = afterRead(last, nothing, 0);
  assert.deepEqual(one, { edges: last, empties: 1 });
  // Chromium's New Tab page leaves the canvas blank: the last tab's dark footer must not fill the whole screen.
  assert.deepEqual(afterRead(one.edges, nothing, one.empties), { edges: {}, empties: 2 });
  assert.deepEqual(afterRead(last, {}, 5), { edges: {}, empties: 6 });
  // Any colour read starts the count again; a busy edge (null) is a read too.
  assert.deepEqual(afterRead(last, { below: 'rgb(1, 2, 3)' }, 1), { edges: { below: 'rgb(1, 2, 3)', left: undefined, right: undefined }, empties: 0 });
  assert.deepEqual(afterRead(last, { below: null }, 1), { edges: { below: null, left: undefined, right: undefined }, empties: 0 });
});

test('two screencast asks are told apart by the frame they give, so a growing band or the first paint restarts nothing', () => {
  // A 1920x961 page in the 1440x900 viewer's screen (1440x814): the frame is 1440 wide whatever the band's height.
  assert.deepEqual(fittedShot({ maxWidth: 1440, maxHeight: 814 }, 1920, 961), { maxWidth: 1440, maxHeight: 720 });
  assert.deepEqual(fittedShot({ maxWidth: 1440, maxHeight: 600 }, 1920, 961), { maxWidth: 1198, maxHeight: 600 });
  assert.deepEqual(fittedShot({ maxWidth: 1440, maxHeight: 721 }, 1920, 961), fittedShot({ maxWidth: 1440, maxHeight: 814 }, 1920, 961));
});

test('the band takes the edge\'s colour, each side its own; an edge of many colours is a blank page\'s colour', () => {
  assert.deepEqual(fillStyle('below', { below: 'rgb(238, 238, 238)' }), { backgroundColor: 'rgb(238, 238, 238)' });
  assert.deepEqual(fillStyle('below', { below: null }), {});
  assert.deepEqual(fillStyle('beside', { left: 'rgb(1, 2, 3)', right: 'rgb(1, 2, 3)' }), { backgroundColor: 'rgb(1, 2, 3)' });
  assert.deepEqual(fillStyle('beside', { left: 'rgb(1, 2, 3)', right: null }),
    { backgroundImage: 'linear-gradient(90deg, rgb(1, 2, 3) 50%, var(--lv-toolbar) 50%)' });
  assert.deepEqual(fillStyle('beside', { left: null, right: null }), {});
  assert.deepEqual(fillStyle('none', { below: 'rgb(1, 2, 3)' }), {});
  assert.ok(sameEdges({ below: 'a' }, { below: 'a' }) && !sameEdges({ below: 'a' }, { below: null }));
});

test('the live page places the canvas itself, asks frames at its screen\'s size, and never resizes the browser', () => {
  const page = read('app/live/live-page.tsx');
  const css = read('app/live/live.css');
  const has = (s: string) => assert.ok(page.includes(s), s);
  // The canvas is where pageRect says, not shrunk by max-width/max-height to its frame's own size.
  has('const rect = pageRect(box.w, box.h, page.w, page.h);');
  has('left: rect.left, top: rect.top, width: rect.width, height: rect.height');
  assert.match(css, /\.lv-canvas \{ position: absolute;/);
  assert.doesNotMatch(css, /max-width: 100%; max-height: 100%/);
  // No outline on the canvas itself: it would draw the page's bottom edge as a line; its focus is the screen's ring.
  assert.doesNotMatch(css, /\.lv-canvas:focus-visible \{ outline/);
  // The band's paint is the page's edge, read from one copy of the frame on a canvas of its own.
  has('style={fillStyle(bands, edges)}');
  has('edgeLines(ctx.getImageData(0, 0, w, h).data, w, h, bands)');
  // Frames at the screen's size, restarted only when the frame they give differs, and not while the display stream shows.
  has('const next = screencastSize({ width: box.w, height: box.h }, window.devicePixelRatio || 1);');
  has('needsRescreen(fittedShot(was, page.w, page.h), fittedShot(next, page.w, page.h))');
  has('if (!box.w || !box.h || screenLive) return;');
  // One read of nothing keeps the last colour, a second drops it.
  has('const r = afterRead(o, read, empties);');
  // A wheel over the band scrolls the page while the person drives (it is painted as the page), never the embedder.
  has("el.addEventListener('wheel', onWheel, { passive: false });");
  // No link of any mode resizes the browser from here (liveScope.test.ts holds every method the viewer sends).
  for (const m of ['Emulation.', 'Browser.setWindowBounds', 'setDeviceMetricsOverride', 'setVisibleSize']) assert.ok(!page.includes(m), m);
  // No empty footer bar under the page: it shows only with something to say.
  assert.match(page, /\{\(foot \|\| info\?\.origin_rules\?\.length\) \? \(\s*<footer className="lv-foot">/);
});
