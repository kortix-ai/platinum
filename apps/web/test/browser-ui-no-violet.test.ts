// No Platinum violet anywhere in the browser UI (owner, 12-07): the full-size view (app/dashboard/BrowserView.tsx) draws
// its control ring, loading bars, take-control hint, focus rings and its cards' buttons in the frame's blue (--cr-blue,
// light or dark by the system's scheme); the Browsers tab's panel (BrowsersTab.tsx) in the same Chrome blue keyed to the
// dashboard's theme (--brw-blue). The embeddable /live page has its own test (live-handoff-input.test.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const css = readFileSync(join(import.meta.dirname, '..', 'app/globals.css'), 'utf8');
/** The browser UI's rules: from the Browsers block to the view's last rule. */
const browserCss = () => {
  const a = css.indexOf('/* ── Browsers: live screen'), b = css.indexOf('@media (prefers-reduced-motion: reduce) { .bv-chip', a);
  assert.ok(a > 0 && b > a, 'the Browsers and full-size view blocks');
  // Comments may say what is gone; the rules may not use it.
  return css.slice(a, b).replace(/\/\*[\s\S]*?\*\//g, '');
};
// Platinum's violets: the accent hexes (dark #a78bfa, light #6d4fd6), their rgb forms and the violet ramp.
const VIOLET = /#a78bfa|#6d4fd6|167,\s*139,\s*250|109\s*79\s*214|violet/i;

test('the browser UI\'s rules use no Platinum violet', () => {
  const rules = browserCss();
  const hits = rules.split('\n').filter((l) => VIOLET.test(l));
  assert.deepEqual(hits, []);
});

test('the full-size view: its accent, the dashboard accent inside it and the hint are the frame\'s blue', () => {
  const rules = browserCss();
  assert.match(rules, /--bv-accent: var\(--cr-blue\);/);
  assert.match(rules, /--ui-accent: var\(--cr-blue\); --ui-on-accent: var\(--cr-on-blue\); --ui-ring: color-mix\(in srgb, var\(--cr-blue\) 18%, transparent\);/);
  // The take-control hint; no ring around the page in any state (owner, 12-07: Chrome draws none).
  assert.match(rules, /\.bv-takehint \{[^}]*box-shadow: 0 0 0 1px color-mix\(in srgb, var\(--bv-accent\) 60%, transparent\);/);
  assert.doesNotMatch(rules, /\.bv-frame\.you \{/);
  // --cr-blue is defined on the view itself, light and dark: Chrome 159's own (12-07).
  assert.match(rules, /\.bv \{\n  --cr-frame: [^}]*--cr-blue: #0b57d0;/);
  assert.match(rules, /@media \(prefers-color-scheme: dark\) \{\n  \.bv \{\n[^}]*--cr-blue: #a8c7fa;/);
});

test('the Browsers tab\'s panel: Chrome\'s blue by the dashboard\'s theme, its live window\'s accent too', () => {
  const rules = browserCss();
  assert.match(rules, /:root \{ --brw-blue: #8ab4f8; --brw-on-blue: #202124; \}/);
  assert.match(rules, /\.pt-light, html\.pt-boot-light \{ --brw-blue: #1a73e8; --brw-on-blue: #ffffff; \}/);
  // The whole Browsers drawer (Copy, focus rings) and the panel's live window: the drawer is the dashboard's generic
  // Drawer, told apart by what only it holds (Dev, 12-07: its Copy button was the last violet in the browser UI).
  assert.match(rules, /\.brw-view, \.drawer-panel:has\(\.brw-ids, \.brw-view\) \{\n  --ui-accent: var\(--brw-blue\);/);
  for (const sel of ['.brw-follow.on', '.brw-agent', '.brw-tl-row.first .brw-tl-ic', '.brw-open-input:focus']) {
    const rule = rules.slice(rules.indexOf(sel + ' {'), rules.indexOf('}', rules.indexOf(sel + ' {')));
    assert.match(rule, /var\(--brw-blue\)/, sel);
  }
});
