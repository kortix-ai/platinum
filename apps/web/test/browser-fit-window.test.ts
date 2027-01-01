// A person's window (flags.browser_fit_window): what the dashboard's view and /live ask the browser's window to be
// (browser-view.ts fitAsk -> Platinum.fitWindow on the live link, judged again by the relay). Only a person in control
// under their own handoff asks, with a tab shown and an area of some size; watching, following the agent and a view
// link never ask, so the browser keeps its size and the page is scaled to fit. The asks are debounced (150 ms).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIT_DEBOUNCE_MS, fitAsk } from '../app/dashboard/browser-view';

const read = (p: string) => readFileSync(join(import.meta.dirname, '..', p), 'utf8');
const box = { w: 1180.6, h: 690.2 };

test('only a person in control under their own handoff asks, for the area in whole CSS pixels', () => {
  assert.deepEqual(fitAsk({ on: true, driving: true, targetId: 'T1', box, handoff: 'hnd_A' }), { targetId: 'T1', width: 1180, height: 690, handoff: 'hnd_A' });
  // A handoff's own link names none (the relay knows it from the link).
  assert.deepEqual(fitAsk({ on: true, driving: true, targetId: 'T1', box }), { targetId: 'T1', width: 1180, height: 690 });
  // Watching (or following the agent), off for the org or on a display stream, no tab, no area: never.
  assert.equal(fitAsk({ on: true, driving: false, targetId: 'T1', box, handoff: 'hnd_A' }), null);
  assert.equal(fitAsk({ on: false, driving: true, targetId: 'T1', box, handoff: 'hnd_A' }), null);
  assert.equal(fitAsk({ on: true, driving: true, targetId: null, box }), null);
  assert.equal(fitAsk({ on: true, driving: true, targetId: 'T1', box: { w: 0, h: 690 } }), null);
  assert.equal(FIT_DEBOUNCE_MS, 150);
});

test('the dashboard asks while you drive under your own handoff; /live only on a handoff\'s own link while driving', () => {
  const view = read('app/dashboard/BrowserView.tsx');
  assert.match(view, /fitAsk\(\{ on: fitOn && !screenLive, driving: controller === 'you' && !!mine && handoff\?\.id === mine, targetId: live\.watched, box, handoff: mine \}\)/);
  assert.match(view, /setTimeout\(\(\) => \{ void liveRef\.current\?\.call\('Platinum\.fitWindow', fit\); \}, FIT_DEBOUNCE_MS\)/);
  const page = read('app/live/live-page.tsx');
  assert.match(page, /fitAsk\(\{ on: !!info\?\.fit_window && !screenLive && !ended, driving: interact && control && !!info\?\.own_handoff, targetId: live\.watched, box \}\)/);
  // A view link has no control: it never asks (and the relay refuses it anyway, liveRelay.fit.test.ts).
  assert.match(page, /const control = info\?\.mode === 'control' \|\| drive;/);
});
