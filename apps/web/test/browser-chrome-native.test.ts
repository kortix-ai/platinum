// The live browser's frame, as Chrome draws its own (owner, 12-07): no thick ring and no bars inside the address bar, no
// blue bar or robot on the agent's tab, a toolbar that never moves when control changes hands (icon buttons and one
// chip), who is in control said as Chrome says its automation (a bar under the toolbar), no black and no ring around the
// page, and a neutral New Tab with a search box that works. The dashboard's full-size view (BrowserView.tsx,
// globals.css) and the embeddable /live page (live-page.tsx, live.css), which Kortix frames.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (p: string) => readFileSync(join(import.meta.dirname, '..', p), 'utf8');
const between = (s: string, from: string, to: string) => { const a = s.indexOf(from), b = s.indexOf(to, a); assert.ok(a >= 0 && b > a, from); return s.slice(a, b); };

test('the address bar: focused it lifts as Chrome\'s does, with no ring, and its input draws nothing of its own', () => {
  const css = read('app/globals.css');
  assert.match(css, /\.bv-omni\.focus \{ background: var\(--cr-omni-focus\); box-shadow: var\(--cr-lift\); \}/);
  // The two bars were the site-wide input:focus halo (and .pt-light's, more specific): the reset outweighs both.
  assert.match(css, /\.bv-omni-input, \.bv \.bv-omni-input:focus \{[^}]*outline: none; box-shadow: none;/);
  assert.match(css, /\.pt-light :is\(input, select, textarea\):focus \{/, 'the rule the reset must outweigh is still there');
  const live = read('app/live/live.css');
  assert.match(live, /\.lv-omni:focus-within \{ background: var\(--lv-omni-focus\); box-shadow: var\(--lv-lift\); \}/);
  assert.match(live, /\.lv-address, \.lv-address:focus \{[^}]*outline: none; box-shadow: none; \}/);
  assert.doesNotMatch(live, /\.lv-omni:focus-within \{[^}]*0 0 0 2px/);
});

test('the agent\'s tab: no blue bar, no robot or person glyph; a small dot on its favicon and a tooltip', () => {
  const view = read('app/dashboard/BrowserView.tsx');
  const strip = between(view, 'function TabStrip(', '// The address bar:');
  assert.doesNotMatch(strip, /bv-tab-agent|bv-tab-badge|bv-tab-you|n: 'agent'|n: 'you'/);
  // Drawn on the favicon, read after the name.
  assert.match(strip, /t\.id === live\.agent && h\('span', \{ className: 'bv-tab-mark', 'aria-hidden': true \}\)/);
  assert.match(strip, /h\('span', \{ className: 'bv-tab-name brw-trunc' \}, name, t\.id === live\.agent && h\('span', \{ className: 'bv-sr' \}, ', the agent is using this tab'\)\)/);
  assert.match(strip, /\(t\.id === live\.agent \? '\\nThe agent is using this tab' : t\.by === 'person' \? '\\nYou opened this tab' : ''\)/);
  const css = read('app/globals.css');
  assert.doesNotMatch(css, /\.bv-tab-agent \{|\.bv-tab-badge \{/);
  assert.match(css, /\.bv-tab-mark \{[^}]*background: var\(--cr-text-2\);/);
  const page = read('app/live/live-page.tsx');
  assert.doesNotMatch(page, /lv-agent-line/);
  assert.match(page, /\{t\.id === live\.agent && <span className="lv-tab-mark" aria-hidden \/>\}/);
  assert.match(page, /\{tabName\(t\)\}\{t\.id === live\.agent && <span className="lv-sr">, the agent is using this tab<\/span>\}/);
});

test('the toolbar never moves when control changes hands: one chip as wide in every state, who is in control under it', () => {
  const view = read('app/dashboard/BrowserView.tsx');
  // Follow agent: an icon toggle that keeps its name (the web E2E finds it by name).
  assert.match(view, /className: 'bv-follow' \+ \(live\.follow \? ' on' : ''\), 'aria-pressed': live\.follow, disabled: !canDrive,\n\s*'aria-label': 'Follow agent',/);
  // The chip: every label rendered, only the current one named and visible, all in one grid cell.
  assert.match(view, /const CHIP = \{ agent: 'Take control', you: 'Release', other: 'End it' \};/);
  assert.match(view, /\.\.\.Object\.entries\(CHIP\)\.map\(\(\[key, text\]\) => h\('span', \{ key, 'aria-hidden': key === k \? undefined : true \}, text\)\)/);
  const css = read('app/globals.css');
  assert.match(css, /\.bv-take > span \{ grid-area: 1 \/ 1; text-align: center; \}/);
  assert.match(css, /\.bv-take > span\[aria-hidden='true'\] \{ visibility: hidden; \}/);
  // Nothing beside the chip changes with the state: no robot, no "Agent in control" text, no countdown in the toolbar.
  const toolbar = between(view, "h('div', { className: 'bv-toolbar' },", '// ── the page ──');
  assert.doesNotMatch(toolbar, /Agent in control|n: 'agent'|bv-control/);
  // Who is in control: one line under the toolbar, the same height in every state (a note takes the line).
  assert.match(view, /h\(InfoBar, \{ controller, handoff, now, metaAsCtrl, phase, canTake: canDrive && phase === 'live' && !hidden, note:/);
  assert.match(view, /'An agent is controlling this browser'/);
  // The take hint only when the chip can act; one status element whatever the bar says.
  assert.match(view, /controller === 'agent' && canTake \? ' · Take control to use the mouse and keyboard' : ''/);
  assert.equal((between(view, 'function InfoBar(', 'function NewTabSurface(').match(/role: 'status'/g) || []).length, 1);
  assert.match(css, /\.bv-info \{ height: 36px; flex-shrink: 0;/);
  assert.doesNotMatch(css, /\.bv-note \{ display: flex;/, 'no second bar appears under the toolbar for a note');
});

test('the page: no black and no ring around it, from the toolbar down', () => {
  const css = read('app/globals.css');
  assert.match(css, /\.bv-stage \{[^}]*background: var\(--cr-toolbar\); \}/);
  assert.match(css, /\.bv-frame \{ position: absolute; background: var\(--cr-toolbar\); \}/);
  assert.doesNotMatch(css, /\.bv-frame\.you \{|\.bv-frame \{[^}]*box-shadow/);
  assert.match(read('app/dashboard/BrowserView.tsx'), /style: \{ width: rect\.width, height: rect\.height, left: rect\.left, top: 0 \} \}/);
  const live = read('app/live/live.css');
  assert.doesNotMatch(live, /\.lv-screen\.driving::after|\.lv-screen:has/);
});

test('an empty tab is a neutral start page: the window\'s colour and one search box that opens what is typed', () => {
  const view = read('app/dashboard/BrowserView.tsx');
  const ntp = between(view, 'function NewTabSurface(', '// What the live picture needs said');
  assert.match(ntp, /const to = addressTarget\(text\);\n    if \(!to \|\| busy\.current\) return;/);
  assert.match(ntp, /if \(await live\.navigate\(to\.url\)\) \{ setText\(''\); onDone\?\.\(\); \}/);
  // A press anywhere in the box puts the caret in it.
  assert.match(ntp, /onMouseDown: \(e\) => \{ if \(e\.target !== input\.current\) \{ e\.preventDefault\(\); input\.current\?\.focus\(\); \} \}/);
  assert.match(ntp, /h\('form', \{ className: 'bv-ntp-box', role: 'search', onSubmit: go,/);
  assert.match(ntp, /placeholder: 'Search or type a URL'/);
  // Neutral: no wordmark, no product name, no logo in what it renders (its comments may say so).
  const code = ntp.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.doesNotMatch(code, /Platinum|Kortix|Google|logo|wordmark/i);
  const css = read('app/globals.css');
  assert.match(css, /\.bv-ntp \{ position: absolute; inset: 0;[^}]*background: var\(--cr-toolbar\);/);
  assert.match(css, /\.bv-ntp-box \{[^}]*background: var\(--cr-omni\);/);
});
