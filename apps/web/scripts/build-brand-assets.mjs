// Regenerates apps/web/public/brand/* — the Platinum logo, mark and app icon —
// from the canonical geometry, then the zip the /brand page offers.
//
//   npm i --no-save opentype.js@1.3.4   # once
//   node scripts/build-brand-assets.mjs <JetBrainsMono-Regular.ttf> public/brand
//   (cd public/brand && rm -f platinum-brand-assets.zip && zip -q -X platinum-brand-assets.zip platinum-*.svg platinum-*.png)
//
// Needs rsvg-convert (brew install librsvg) for the PNGs. The font is OFL
// (https://github.com/JetBrains/JetBrainsMono); it is NOT committed.
// Builds the Platinum brand assets from the canonical geometry:
// mark = a flat square; app icon = the square inset 5/24 on a tile;
// wordmark = square (side = font size) + 1 font-size gap + "PLATINUM" in
// JetBrains Mono Regular, tracking 0.22em, outlined to paths.
import opentype from 'opentype.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const [fontPath, out] = [process.argv[2], process.argv[3]];
const font = opentype.loadSync(fontPath);
const INK = { dark: '#0a0a0a', light: '#fafafb' };
mkdirSync(out, { recursive: true });
const svg = (w, h, body) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${body}</svg>\n`;

// Mark: the square alone, edge to edge.
for (const [name, fill] of [['black', INK.dark], ['white', INK.light]]) {
  writeFileSync(`${out}/platinum-mark-${name}.svg`, svg(24, 24, `<rect width="24" height="24" fill="${fill}"/>`));
}
// App icon: the favicon geometry (square 14 inset 5 in a 24 tile).
for (const [name, tile, fill] of [['dark', INK.dark, INK.light], ['light', INK.light, INK.dark]]) {
  writeFileSync(`${out}/platinum-app-icon-${name}.svg`,
    svg(24, 24, `<rect width="24" height="24" fill="${tile}"/><rect x="5" y="5" width="14" height="14" fill="${fill}"/>`));
}
// Wordmark: F = font size; square F×F; gap F; letters advance + 0.22F tracking.
const F = 48, TRACK = 0.22 * F, TEXT = 'PLATINUM';
const scale = F / font.unitsPerEm;
let x = 2 * F, d = '';
for (let i = 0; i < TEXT.length; i++) {
  const glyph = font.charToGlyph(TEXT[i]);
  // Cap glyphs vertically centred on the square, as `align-items: center` does for the text line box.
  const capH = (font.tables.os2.sCapHeight ?? font.unitsPerEm * 0.73) * scale;
  const baseline = F / 2 + capH / 2;
  d += glyph.getPath(x, baseline, F).toPathData(2);
  x += glyph.advanceWidth * scale + (i < TEXT.length - 1 ? TRACK : 0);
}
const W = Math.ceil(x), H = F;
for (const [name, fill] of [['black', INK.dark], ['white', INK.light]]) {
  writeFileSync(`${out}/platinum-wordmark-${name}.svg`,
    svg(W, H, `<rect width="${F}" height="${F}" fill="${fill}"/><path d="${d}" fill="${fill}"/>`));
}
// PNGs.
const png = (src, dst, w, h) =>
  execFileSync('rsvg-convert', ['-w', String(w), ...(h ? ['-h', String(h)] : []), '-o', `${out}/${dst}`, `${out}/${src}`]);
for (const n of ['black', 'white']) png(`platinum-mark-${n}.svg`, `platinum-mark-${n}-512.png`, 512);
for (const n of ['dark', 'light']) { png(`platinum-app-icon-${n}.svg`, `platinum-app-icon-${n}-512.png`, 512); png(`platinum-app-icon-${n}.svg`, `platinum-app-icon-${n}-1024.png`, 1024); }
for (const n of ['black', 'white']) png(`platinum-wordmark-${n}.svg`, `platinum-wordmark-${n}-1200.png`, 1200);
console.log(`wordmark ${W}×${H}`);
