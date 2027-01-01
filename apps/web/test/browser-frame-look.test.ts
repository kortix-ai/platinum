// The live browser's frame (the tab strip and toolbar around the page) looks like a default desktop Chrome window
// (owner, 12-06): light or dark by the colour scheme, neutral greys, no Platinum colours, and the same controls and
// labels as before. The dashboard's full-size view (app/dashboard/BrowserView.tsx, its CSS in app/globals.css) and
// the embeddable /live page (app/live), which Kortix frames in its session panel.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (p: string) => readFileSync(join(import.meta.dirname, '..', p), 'utf8');
/** The rules between two markers of a stylesheet. */
const between = (css: string, from: string, to: string) => {
  const a = css.indexOf(from), b = css.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `markers ${from} … ${to}`);
  return css.slice(a, b);
};
// Platinum's colours: the violet accent and the dashboard's own ramps and tokens.
const BRAND = /--bv-accent|violet|#a78bfa|--color-zinc|--ui-accent|--pt-/i;

test('the dashboard view\'s frame: Chrome\'s shapes, both colour schemes, none of Platinum\'s colours', () => {
  const frame = between(read('app/globals.css'), "/* the browser's own chrome", '/* the page: fitted to the stage');
  // Light by default, dark when the system says so; its own tokens, not the dashboard's theme.
  // The tokens sit on the whole view (12-07), so what is drawn over the page uses the frame's blue too.
  // Chrome 159's own colours, measured from Chrome for Testing 159 on an X display (12-07).
  assert.match(frame, /\.bv \{\n  --cr-frame: #d3e3fd; --cr-toolbar: #ffffff; --cr-text: #1f1f1f;[^}]*--cr-omni: #edf2fa;/);
  assert.match(frame, /@media \(prefers-color-scheme: dark\) \{\n  \.bv \{\n    --cr-frame: #1c1e22; --cr-toolbar: #363840; --cr-text: #dadbe5;[^}]*--cr-omni: #22242a;/);
  assert.match(frame, /\.bv-chrome \{\n  flex-shrink: 0; background: var\(--cr-frame\); color: var\(--cr-text\); color-scheme: light;/);
  assert.doesNotMatch(frame, BRAND);
  assert.match(frame, /font-family: system-ui,/);
  // The shown tab joins the toolbar (its feet are the toolbar's colour), the address bar is a pill, the buttons round.
  assert.match(frame, /\.bv-tab\.on \{ z-index: 1; background: var\(--cr-toolbar\);/);
  assert.match(frame, /\.bv-tab\.on::before \{ left: -8px; background: radial-gradient\(circle at 0 0, transparent 7\.5px, var\(--cr-toolbar\) 8px\); \}/);
  assert.match(frame, /\.bv-omni \{[^}]*border-radius: 17px;/);
  assert.match(frame, /\.bv-nav \{[^}]*border-radius: 50%;/);
  // Reduced motion stops the tab's loading ring too.
  assert.match(read('app/globals.css'), /@media \(prefers-reduced-motion: reduce\) \{[^}]*\.bv-chrome \.bv-tab\.loading \.brw-fav \{ animation: none; \}/);
});

test('the dashboard view keeps every control and label of its frame (the web E2E and screen readers find them by name)', () => {
  const view = read('app/dashboard/BrowserView.tsx');
  for (const name of ['Back', 'Forward', 'Reload', 'Stop']) assert.match(view, new RegExp(`h\\(NavButton, \\{ n: '[a-z]+', label: '${name}',`));
  assert.match(view, /className: 'bv-tabs', role: 'tablist', 'aria-label': 'Tabs'/);
  assert.match(view, /'aria-label': 'Close ' \+ name/);
  assert.match(view, /className: 'bv-newtab', 'aria-label': 'New tab'/);
  assert.match(view, /'aria-label': 'Address and search bar'/);
  assert.match(view, /'aria-label': 'Follow agent'/);
  assert.match(view, /const CHIP = \{ agent: 'Take control', you: 'Release', other: 'End it' \};/);
});

test('/live: the same Chrome frame in both schemes; an omnibox with a lock for https around the address or URL', () => {
  const css = read('app/live/live.css');
  // All of it is the frame now (no ring around the page, 12-07).
  assert.doesNotMatch(css, BRAND);
  assert.match(css, /@media \(prefers-color-scheme: dark\) \{\n  \.lv-root \{/);
  assert.match(css, /\.lv-tab\.on::after \{ right: -8px; background: radial-gradient\(circle at 100% 0, transparent 7\.5px, var\(--lv-toolbar\) 8px\); \}/);
  const page = read('app/live/live-page.tsx');
  const from = page.indexOf('<div className="lv-omni">'), to = page.indexOf("<button className={'lv-btn lv-seg lv-icon-btn' + (live.follow");
  assert.ok(from >= 0 && to > from, 'the omnibox, then the Follow agent button');
  const omni = page.slice(from, to);
  assert.match(omni, /cur && isSecure\(cur\.url\) \? <LockSimple size=\{15\} \/>/);
  // The address field (a drive link) and the URL (a view or control link) are both inside it, as before.
  assert.match(omni, /<input className="lv-address"[\s\S]*aria-label="Address"/);
  assert.match(omni, /<span className="lv-trunc lv-url">/);
  // Take control keeps its toggle; driving it reads Release, in the same cell (no change of width).
  assert.match(page, /className=\{'lv-btn lv-seg lv-take' \+ \(interact \? ' on' : ''\)\} aria-pressed=\{interact\} disabled=\{!isLive\}/);
  assert.match(page, /<span aria-hidden=\{interact \|\| undefined\}>Take control<\/span><span aria-hidden=\{!interact \|\| undefined\}>Release<\/span>/);
});
