// Regenerates apps/web/public/brand/v2/* — the plain square mark, the
// PLATINUM wordmark (outlined Unbounded Light) and the app icon — from the same geometry the React
// components draw (app/brand/_kit/wordmark-geometry.mjs), then the zip /brand
// offers. No font needed: the wordmark is outlined geometry.
//
//   node scripts/build-brand-assets-v2.mjs public/brand/v2
//
// Needs rsvg-convert (brew install librsvg) and zip.
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { markPathAt } from '../app/brand/_kit/wordmark-geometry.mjs';
import { UNB_CAP, UNB_PATH, UNB_WIDTH } from '../app/brand/_kit/unbounded-wordmark.mjs';

const out = process.argv[2];
const INK = '#0b0b0d', PAPER = '#f4f4f7';
mkdirSync(out, { recursive: true });
const svg = (w, h, body) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${body}</svg>\n`;
const path = (d, fill) => `<path d="${d}" fill="${fill}" fill-rule="evenodd"/>`;

// Mark: the plain, filled square, edge to edge.
for (const [name, fill] of [['black', INK], ['white', PAPER]]) {
  writeFileSync(`${out}/platinum-mark-${name}.svg`, svg(24, 24, path(markPathAt(0, 0, 24), fill)));
}
// App icon: the mark at 14/24 of the tile, centred.
for (const [name, tile, fill] of [['dark', INK, PAPER], ['light', PAPER, INK]]) {
  writeFileSync(`${out}/platinum-app-icon-${name}.svg`,
    svg(240, 240, `<rect width="240" height="240" fill="${tile}"/>${path(markPathAt(50, 50, 140), fill)}`));
}
// Wordmark: the mark (1.45 cap heights) + outlined Unbounded, 0.95 cap
// heights apart, caps centred on the mark — the same lockup as <Wordmark>.
const M = 1.45 * UNB_CAP, G = 0.95 * UNB_CAP, W = Math.ceil(M + G + UNB_WIDTH), Y = (M - UNB_CAP) / 2;
for (const [name, fill] of [['black', INK], ['white', PAPER]]) {
  writeFileSync(`${out}/platinum-wordmark-${name}.svg`,
    svg(W, M, path(markPathAt(0, 0, M), fill) + `<path transform="translate(${M + G} ${Y})" d="${UNB_PATH}" fill="${fill}"/>`));
}

const png = (src, dst, w) => execFileSync('rsvg-convert', ['-w', String(w), '-o', `${out}/${dst}`, `${out}/${src}`]);
for (const n of ['black', 'white']) png(`platinum-mark-${n}.svg`, `platinum-mark-${n}-1024.png`, 1024);
for (const n of ['dark', 'light']) png(`platinum-app-icon-${n}.svg`, `platinum-app-icon-${n}-1024.png`, 1024);
for (const n of ['black', 'white']) png(`platinum-wordmark-${n}.svg`, `platinum-wordmark-${n}-2400.png`, 2400);

rmSync(`${out}/platinum-brand-v2.zip`, { force: true });
execFileSync('sh', ['-c', 'zip -q -X platinum-brand-v2.zip platinum-*.svg platinum-*.png'], { cwd: out });
console.log('ok');
