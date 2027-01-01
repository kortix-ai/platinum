// A headful browser's display stream as the live view uses it (app/dashboard/screen.ts): the URL
// it opens for a link, what noVNC is told, the state each of noVNC's events leads to, and when the
// view falls back to the CDP screencast. The vendored noVNC is checked to be the pinned release.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DISPLAY, NOVNC_RFB, RFB_SETTINGS, SCREEN_PATH, nextScreenState, onPage, pageBox, screenUrlFrom, showScreen, type ScreenState } from '../app/dashboard/screen';
import { mouseParams } from '../app/dashboard/live-session';

test('the stream\'s URL is the link\'s own host and token on /.pt/screen, and nothing else', () => {
  assert.equal(screenUrlFrom('wss://3000-01kx.eu-west.sbx-dev.platinum.dev/?t=lv1.a.b'), 'wss://3000-01kx.eu-west.sbx-dev.platinum.dev/.pt/screen?t=lv1.a.b');
  assert.equal(screenUrlFrom('wss://3000-01kx.sbx.platinum.dev/devtools/browser/x?t=lv1.a.b#frag'), 'wss://3000-01kx.sbx.platinum.dev/.pt/screen?t=lv1.a.b');
  assert.equal(screenUrlFrom('ws://3000-x.localhost:8080/?t=lv1.a.b'), 'ws://3000-x.localhost:8080/.pt/screen?t=lv1.a.b');
  for (const bad of [null, undefined, '', 'not a url', 'https://3000-x.sbx.platinum.dev/?t=a', 'javascript:alert(1)']) assert.equal(screenUrlFrom(bad), null);
  assert.equal(SCREEN_PATH, '/.pt/screen');
});

test('noVNC is told: shared, subprotocol binary, quality 6, compression 2, scaled, never resizing the remote screen', () => {
  assert.deepEqual(RFB_SETTINGS, { shared: true, wsProtocols: ['binary'], qualityLevel: 6, compressionLevel: 2, scaleViewport: true, resizeSession: false });
});

test('the stream\'s states: live once connected; never connected is failed (fall back); dropped after live is closed', () => {
  const run = (...evs: Parameters<typeof nextScreenState>[1][]) => evs.reduce<ScreenState>((s, e) => nextScreenState(s, e), 'off');
  assert.equal(run('start'), 'connecting');
  assert.equal(run('start', 'connect'), 'live');
  assert.equal(run('start', 'disconnect'), 'failed');
  assert.equal(run('start', 'securityfailure'), 'failed');
  assert.equal(run('start', 'timeout'), 'failed');
  assert.equal(run('start', 'connect', 'disconnect'), 'closed');
  // A late timeout or a second connect changes nothing once decided.
  assert.equal(run('start', 'connect', 'timeout'), 'live');
  assert.equal(run('start', 'timeout', 'connect'), 'failed');
  assert.equal(run('connect'), 'off');
});

test('the display is drawn while there is a URL and the stream has not failed; otherwise the screencast', () => {
  assert.equal(showScreen('wss://x/.pt/screen?t=a', 'connecting'), true);
  assert.equal(showScreen('wss://x/.pt/screen?t=a', 'live'), true);
  assert.equal(showScreen('wss://x/.pt/screen?t=a', 'failed'), false);
  assert.equal(showScreen(null, 'live'), false);
});

test('the vendored noVNC is 1.6.0, its MPL-2.0 notice beside it, and the path the view loads exists', () => {
  const root = join(__dirname, '..', 'public', 'vendor', 'novnc-1.6.0');
  assert.equal(NOVNC_RFB, '/vendor/novnc-1.6.0/core/rfb.js');
  assert.ok(existsSync(join(__dirname, '..', 'public', NOVNC_RFB)));
  for (const f of ['LICENSE.txt', 'LICENSE.MPL-2.0', 'AUTHORS', 'README.md', 'vendor/pako/LICENSE']) assert.ok(existsSync(join(root, f)), f);
  assert.match(readFileSync(join(root, 'LICENSE.txt'), 'utf8'), /MPL 2\.0/);
  assert.match(readFileSync(join(root, 'README.md'), 'utf8'), /5066103959ef4e9b10f37e5a148627360dd8414e4cf8a7db92bdbd022e728aaa/);
  // Unmodified: the release's own header, and the API the view uses.
  const rfb = readFileSync(join(root, 'core', 'rfb.js'), 'utf8');
  assert.match(rfb, /Licensed under MPL 2\.0/);
  for (const api of ['set viewOnly', 'set scaleViewport', 'set qualityLevel', 'set compressionLevel', 'disconnect()']) assert.ok(rfb.includes(api), api);
});

test('a control link\'s input lands on the page: the bottom of the drawn display, under the browser\'s bars', () => {
  // The display drawn at half size at (100, 50); the page is 937 of its 1080 rows (143 of bars above).
  const canvas = { left: 100, top: 50, width: 960, height: 540 };
  const t = pageBox(canvas, 937)!;
  assert.deepEqual(t.viewport, { w: 1920, h: 937 });
  assert.equal(t.box.top, 50 + 540 * 143 / 1080);
  // The tab strip, the address bar and the window's buttons are off the page: no press goes there.
  assert.equal(onPage({ clientX: 1050, clientY: 55 }, t.box), false);
  assert.equal(onPage({ clientX: 1050, clientY: 50 + 71 }, t.box), false);
  // A point on the page maps to its CSS pixel, as Input.dispatchMouseEvent takes it.
  const e = { clientX: 100 + 480, clientY: 50 + 540 * (143 + 400) / 1080, button: 0, buttons: 1, detail: 1, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };
  assert.equal(onPage(e, t.box), true);
  const p = mouseParams('mousePressed', e, t.box, t.viewport);
  assert.deepEqual([p.x, p.y, p.button], [960, 400, 'left']);
  // No page height known, or one taller than the display: no target at all.
  assert.equal(pageBox(canvas, null), null);
  assert.equal(pageBox(canvas, DISPLAY.h + 1), null);
});
