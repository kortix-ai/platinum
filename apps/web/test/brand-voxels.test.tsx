// /design-system's voxel downloads (public/brand/voxel/): the site's own pieces with landing.css's tones written
// in. Regenerated here in memory from the components and the CSS, so a changed piece or tone that was not rebuilt
// (bun scripts/build-brand-voxels.tsx) fails, and a file can never show a tone the site does not.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { VOXELS, voxelFile, voxelSvg, voxelTones } from '../app/design-system/voxels';
import { parseRuleVars } from '../lib/brand-kit';
import { BRAND_BYTES } from '../lib/brand-files.generated';

const WEB = resolve(import.meta.dirname, '..');
const CSS = readFileSync(join(WEB, 'app/_landing/landing.css'), 'utf8');
const file = (href: string) => readFileSync(join(WEB, 'public', href), 'utf8');

test('every piece the site draws is in the set, once', () => {
  assert.equal(VOXELS.length, 13);
  assert.equal(new Set(VOXELS.map((v) => v.id)).size, 13);
  assert.deepEqual(VOXELS.filter((v) => v.bright).map((v) => v.id), ['not-found']);
});

test('each file on disk is the live piece with the site’s tones written in, for dark and light grounds', () => {
  for (const v of VOXELS) {
    const markup = renderToStaticMarkup(v.art);
    for (const ground of ['dark', 'light'] as const) {
      const href = voxelFile(v.id, ground);
      assert.equal(file(href), voxelSvg(markup, voxelTones(CSS, ground, v.bright)), `${href}: rerun bun scripts/build-brand-voxels.tsx`);
      assert.ok(BRAND_BYTES[href] > 500, `${href} is in the manifest`);
    }
  }
});

test('a file stands alone: no CSS variables, an xmlns and a size, rgba as hex + opacity, a font where there is text', () => {
  for (const v of VOXELS) {
    for (const ground of ['dark', 'light'] as const) {
      const svg = file(voxelFile(v.id, ground));
      assert.doesNotMatch(svg, /var\(/, v.id);
      assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="\d+" height="\d+"/, v.id);
      assert.doesNotMatch(svg, /rgba\(/, v.id);
      assert.doesNotMatch(svg, /\d\.\d{4,}/, `${v.id}: coordinates are rounded`);
      if (/<text[\s>]/.test(svg)) assert.match(svg, /font-family="Inter, /, `${v.id} names the site's font for its text`);
    }
  }
});

test('the tones are the landing’s: resting dark, resting light, and the 404’s bright set', () => {
  assert.equal(voxelTones(CSS, 'dark')['--vox-edge'], '#5c5c65');
  assert.equal(voxelTones(CSS, 'light')['--vox-edge'], '#9a9aa2');
  assert.equal(voxelTones(CSS, 'dark', true)['--vox-edge'], '#8a8a95');
  assert.equal(voxelTones(CSS, 'light', true)['--vox-edge'], '#7c7c85');
  assert.equal(voxelTones(CSS, 'light', true)['--vox-shadow'], 'rgba(0, 0, 0, 0.12)');
  assert.equal(voxelTones(CSS, 'dark')['--ingot-a'], '#fafafb');
  assert.equal(voxelTones(CSS, 'light')['--ingot-a'], '#2e2e35');
});

test('parseRuleVars: a selector list counts for each member, later rules win, @media is not read', () => {
  const css = `.a, .b .c { --x: 1; --y: 2 } /* .b .c { --x: 9 } */ @media (min-width: 1px) { .b .c { --y: 7 } } .b  .c { --y: 3 }`;
  assert.deepEqual(parseRuleVars(css, '.b .c'), { '--x': '1', '--y': '3' });
  assert.deepEqual(parseRuleVars(css, '.a'), { '--x': '1', '--y': '2' });
  assert.deepEqual(parseRuleVars(css, '.z'), {});
});

test('the design-system cells brighten on hover from the landing’s own rule, in both themes', () => {
  assert.match(CSS, /\.landing-root \.pt-fcard:hover \.pt-fcard-art,\n\.landing-root \.pt-ds-vox-cell:hover \.pt-fcard-art,/);
  assert.match(CSS, /\[data-pt-theme='light'\] \.landing-root \.pt-ds-vox-cell:hover \.pt-fcard-art,/);
});
