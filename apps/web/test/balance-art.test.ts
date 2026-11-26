// The credit balance card's art (EaArt.wallet in app/dashboard/page.tsx) is a stack of dollar notes. The renderer
// and the piece are cut out of the page source and rendered on their own, the way the card renders them.
//
// Run: cd apps/web && bun test test/balance-art.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const src = readFileSync(resolve(__dirname, '../app/dashboard/page.tsx'), 'utf8');
const between = (start: string, end: string) => {
  const i = src.indexOf(start);
  assert.ok(i >= 0, `page.tsx no longer has ${start}`);
  return src.slice(i, src.indexOf(end, i));
};
const renderer = between('const EA_Z = 14.8;', '// The balance card');
const piece = between('  wallet: () => {', '  // secrets').trim().replace(/^wallet: /, '').replace(/,$/, '');
const svg = renderToStaticMarkup(new Function('h', `${renderer}\nreturn (${piece})();`)(h));

test('balance art: three note slabs, the top one brighter', () => {
  // The top note is 9 x 4 cells with nothing above it, so all 36 of its top faces are drawn in the bright set.
  const bright = (svg.match(/fill:var\(--ea-vox-t-p\)/g) || []).length;
  assert.equal(bright, 36, 'the top note shows 36 bright top faces');
  assert.ok(!svg.includes('rx="3.4"'), 'the wallet clasp dot is gone');
});

test('balance art: the top note is engraved with a "$" in a ring', () => {
  assert.match(svg, /<text[^>]*>\$<\/text>/);
  assert.match(svg, /<ellipse[^>]*rx="1.25"/);
  assert.match(svg, /matrix\(13 7 -13 7 0 -12\.6/, 'the engraving lies on the top face of the third note');
});

test('balance art: draws larger than the shared 0.72 cap and stays inside the card', () => {
  const w = Number(svg.match(/width="(\d+)"/)?.[1]);
  const hgt = Number(svg.match(/height="(\d+)"/)?.[1]);
  assert.ok(w > 150 && w <= 210, `width ${w}`);
  assert.ok(hgt <= 140, `height ${hgt}`);
});
