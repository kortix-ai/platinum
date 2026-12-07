// The embeddable live page (app/live) for a person handed the browser: a handoff's own link starts with their
// mouse and keys on the page, a drive or control link takes input once they take control, and the frame
// around the page carries no black letterbox and no Platinum violet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (p: string) => readFileSync(join(import.meta.dirname, '..', p), 'utf8');

test('a handoff\'s own link starts in control, once per handoff; any other link starts watching', () => {
  const page = read('app/live/live-page.tsx');
  // Only a link that can act, only while its own handoff is the browser's and has not ended here.
  assert.match(page, /const handedId = control && info\?\.own_handoff && !ended \? info\.handoff\?\.id \?\? null : null;/);
  assert.match(page, /if \(!handedId \|\| tookFor\.current === handedId\) return;\n    tookFor\.current = handedId;\n    setInteract\(true\);/);
  // Everyone else still starts watching, and presses Take control.
  assert.match(page, /const \[interact, setInteract\] = useState\(false\);/);
});

test('drive and control links both take the person\'s input; a view link takes none', () => {
  const page = read('app/live/live-page.tsx');
  assert.match(page, /const drive = info\?\.mode === 'drive';\n  const control = info\?\.mode === 'control' \|\| drive;/);
  // The page's input goes through on interact alone, whatever the link's mode (the relay judges the scope).
  assert.match(page, /const mouse = [^\n]*\n    if \(!interactRef\.current\) return;/);
  assert.match(page, /\{control && \(\n\s*<button className=\{'lv-btn lv-seg lv-take'/);
  assert.match(page, /\{screenLive && control && interact && <ScreenInput/);
  assert.match(page, /\{info && !control && <span className="lv-badge" title="This link can watch but not act">View only<\/span>\}/);
});

test('around the page is a blank page\'s colour (a display stream\'s, the frame\'s grey) and the driving ring the frame\'s blue, in both schemes; no violet left', () => {
  const css = read('app/live/live.css');
  // The page's own edge colour is painted inline (live-fill.test.ts); the stylesheet's is the toolbar's, never black.
  assert.match(css, /\.lv-screen \{[^}]*background: var\(--lv-toolbar\);/);
  assert.match(css, /\.lv-screen\.lv-display \{ background: var\(--lv-frame\); \}/);
  // The ring is drawn over the page (which now fills the screen and would cover an inset shadow), and takes no pointer;
  // the canvas's keyboard focus draws the same ring, in a rule of its own (a browser without :has drops only that one).
  assert.match(css, /\.lv-screen\.driving::after \{[^}]*pointer-events: none; box-shadow: inset 0 0 0 2px var\(--lv-blue\); \}/);
  assert.match(css, /\.lv-screen:has\(> \.lv-canvas:focus-visible\)::after \{[^}]*box-shadow: inset 0 0 0 2px var\(--lv-blue\); \}/);
  // --lv-frame and --lv-blue are defined for light and again for dark.
  assert.equal((css.match(/--lv-frame: #/g) || []).length, 2);
  assert.equal((css.match(/--lv-blue: #/g) || []).length, 2);
  for (const src of [css, read('app/live/live-page.tsx')]) assert.doesNotMatch(src, /#a78bfa|violet|purple/i);
  assert.doesNotMatch(css, /\.lv-screen \{[^}]*background: #000/);
});
