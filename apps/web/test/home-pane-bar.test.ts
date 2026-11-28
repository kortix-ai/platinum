// The journey pane's bottom bar on the home page (app/page.tsx .pt-pane-bar): Get Started left, the scene quote
// and the theme toggle right. The quote never wraps (landing.css .pt-quote), and its longest line, "Reduced to
// first principles.", is the one a phone shows when it reaches this bar at the bottom of the page. In one row
// that needs 414 px: on prod (2026-11-15) the toggle sat at x = 375-397 on a 390 px iPhone 13 and a 360 px
// Galaxy S8, off screen, and it is the only theme switch a phone has. Below 414 px the bar is two rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { LINES } from '../app/_landing/journey/bands';

const WEB = resolve(import.meta.dirname, '..');
const PAGE = readFileSync(join(WEB, 'app/page.tsx'), 'utf8');
const CSS = readFileSync(join(WEB, 'app/_landing/landing.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

const bar = () => {
  const at = PAGE.indexOf('pt-pane-bar');
  assert.ok(at > 0, 'the bar carries .pt-pane-bar');
  return PAGE.slice(PAGE.lastIndexOf('<div', at), PAGE.indexOf('>', PAGE.indexOf('}}', at)) + 1);
};

test('the bar holds Get Started first and the quote with the toggle last', () => {
  const open = PAGE.indexOf('pt-pane-bar');
  const body = PAGE.slice(open, PAGE.indexOf('<LandingCtaProbe', open));
  assert.ok(body.indexOf('hero-cta-primary') < body.indexOf('<JourneyQuote />'));
  assert.match(body, /<JourneyQuote \/>\s*<ThemeToggle \/>/);
});

test('below 414 px the bar is two rows: Get Started takes the first, the quote and toggle sit right on the second', () => {
  const media = /@media \(max-width: 413\.98px\) \{([\s\S]*?)\n\}/.exec(CSS)?.[1] ?? '';
  assert.match(media, /\.landing-root \.pt-pane-bar \{[^}]*flex-wrap:\s*wrap/);
  assert.match(media, /\.landing-root \.pt-pane-bar > :first-child \{[^}]*flex-basis:\s*100%/);
  assert.match(media, /\.landing-root \.pt-pane-bar > :last-child \{[^}]*margin-left:\s*auto/);
});

test('the bar sets only its column gap inline, so the stylesheet row gap applies when it wraps', () => {
  assert.match(bar(), /columnGap: '1\.5rem'/);
  assert.doesNotMatch(bar(), /[{,]\s*gap:/, 'an inline gap would override the row-gap of the two-row bar');
});

test('the quote still never wraps, and no line is longer than the one the bar was measured with', () => {
  assert.match(CSS, /\.landing-root \.pt-quote \{[^}]*white-space:\s*nowrap/);
  const measured = 'Reduced to first principles.'.length;   // the 414 px measurement used this line
  for (const l of LINES) assert.ok(l.length <= measured, `"${l}" is longer than the measured line`);
});
