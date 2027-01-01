// /cli-auth is the page `pt login` opens. It has one fixed dark palette, set inline. Its labels and notes were #5e5e64
// on the #0c0c0e card, 3.03:1, under WCAG AA (axe on prod, 2026-11-15: the "No browser?" footer, and the account / org
// labels and the authorize note a signed-in visitor sees). Every inline text colour on the page must pass AA on the card.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { contrast } from '../lib/brand-kit';

const PAGE = readFileSync(join(resolve(import.meta.dirname, '..'), 'app/cli-auth/page.tsx'), 'utf8');

test('the card is #0c0c0e on a #0a0a0b page', () => {
  assert.match(PAGE, /className="frame[^"]*" style=\{\{ background: '#0c0c0e' \}\}/);
  assert.match(PAGE, /style=\{\{ background: '#0a0a0b' \}\}/);
});

test('every inline text colour on /cli-auth passes AA on the card', () => {
  const colours = [...new Set([...PAGE.matchAll(/[{,]\s*color: '(#[0-9a-f]{6})'/gi)].map((m) => m[1].toLowerCase()))];
  assert.ok(colours.length >= 5, `found ${colours.join(' ')}`);
  for (const c of colours) {
    const r = contrast(c, '#0c0c0e');
    assert.ok(r >= 4.5, `${c} on #0c0c0e is ${r.toFixed(2)}:1`);
  }
});
