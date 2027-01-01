// /design-system at a 320px viewport (WCAG 1.4.10 reflow). On 2026-11-15 the Tabs specimen's four uppercase,
// tracked labels needed ~310px in a ~270px stage, and since a flex item never shrinks below its content the row
// pushed the whole page 33px sideways (Playwright: scrollWidth 353 at 320). The tabs may now shrink and wrap.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const css = readFileSync(join(resolve(import.meta.dirname, '..'), 'app/design-system/design-system.css'), 'utf8');

test('the Tabs specimen can shrink below its labels at phone width', () => {
  const rule = css.match(/\.landing-root \.pt-ds-tabs \.pt-tab \{[^}]*flex: 1 1 0;[^}]*\}/);
  assert.ok(rule, 'the tabs share the row instead of sizing to their label');
  assert.match(rule[0], /min-width: 0/, 'a flex item without min-width: 0 never shrinks below its text');
  assert.match(rule[0], /white-space: normal/, 'a two-word label wraps');
  const narrow = css.slice(css.indexOf('@media (max-width: 400px) {'));
  assert.match(narrow, /\.pt-ds-spec > \.stage:not\(\.flush\) \{ padding-left: 12px; padding-right: 12px; \}/, 'the stage gives the row its room');
  assert.match(narrow, /\.pt-ds-tabs \.pt-tab \{ padding: 0 4px; letter-spacing: 0\.08em; \}/);
});

test("the pricing sliders show keyboard focus in Firefox as well as Chromium", () => {
  const landing = readFileSync(join(resolve(import.meta.dirname, '..'), 'app/_landing/landing.css'), 'utf8');
  for (const thumb of ['::-webkit-slider-thumb', '::-moz-range-thumb']) {
    assert.ok(landing.includes(`.landing-root .pt-range:focus-visible${thumb} { outline: 1px solid var(--pt-accent); }`), thumb);
  }
});
