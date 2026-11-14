// Regenerates apps/web/public/brand/*: the Platinum wordmark, mark and app icon (SVG + PNG), then the logo kit
// zip that /design-system offers. Wallpapers come from build-brand-wallpapers.mjs (they need a browser).
//
//   cd apps/web
//   npm i --no-save opentype.js@1.3.4        # once; sharp is already a dependency of next
//   node scripts/build-brand-assets.mjs <JetBrainsMono-Regular.ttf>
//
// The font is OFL (github.com/JetBrains/JetBrainsMono, v2.304 fonts/ttf); it is NOT committed. With that font
// the SVGs come out byte-identical to the committed ones: the geometry has not changed since #1837.
//
// Geometry (PtLogo draws the same thing in CSS, components/pt-logo.tsx):
//   mark      = a flat square, edge to edge.
//   app icon  = the square at 14/24 of a 24 tile, inset 5 on every side (the favicon). Its corners sit 9.9/24
//               from the centre, inside a 12/24 circle, so a round avatar crop never cuts the square.
//   wordmark  = square (side F = font size) + gap F + "PLATINUM" in JetBrains Mono Regular, tracked 0.22F,
//               cap glyphs centred on the square, outlined to paths.
import opentype from 'opentype.js';
import sharp from 'sharp';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { writeBrandManifest } from './brand-manifest.mjs';

const fontPath = process.argv[2];
if (!fontPath) throw new Error('usage: node scripts/build-brand-assets.mjs <JetBrainsMono-Regular.ttf>');
const out = new URL('../public/brand/', import.meta.url).pathname;
const font = opentype.loadSync(fontPath);
const INK = { dark: '#0a0a0a', light: '#fafafb' };
mkdirSync(out, { recursive: true });
const svg = (w, h, body) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${body}</svg>\n`;

for (const [name, fill] of [['black', INK.dark], ['white', INK.light]]) {
  writeFileSync(`${out}platinum-mark-${name}.svg`, svg(24, 24, `<rect width="24" height="24" fill="${fill}"/>`));
}
for (const [name, tile, fill] of [['dark', INK.dark, INK.light], ['light', INK.light, INK.dark]]) {
  writeFileSync(`${out}platinum-app-icon-${name}.svg`,
    svg(24, 24, `<rect width="24" height="24" fill="${tile}"/><rect x="5" y="5" width="14" height="14" fill="${fill}"/>`));
}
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
  writeFileSync(`${out}platinum-wordmark-${name}.svg`,
    svg(W, H, `<rect width="${F}" height="${F}" fill="${fill}"/><path d="${d}" fill="${fill}"/>`));
}

// PNGs, rasterised by sharp (librsvg) at the target width so edges are drawn, not scaled.
async function png(src, dst, w) {
  const file = `${out}${src}`;
  const { width } = await sharp(file).metadata();
  const img = sharp(file, { density: 72 * (w / width) });   // lands on exactly w px: no resample pass
  const { info } = await img.clone().raw().toBuffer({ resolveWithObject: true });
  if (info.width !== w) throw new Error(`${src} rasterised to ${info.width} px, wanted ${w}`);
  await img.png({ compressionLevel: 9, palette: true, colours: 256, dither: 0 }).toFile(`${out}${dst}`);
}
for (const n of ['black', 'white']) await png(`platinum-mark-${n}.svg`, `platinum-mark-${n}-512.png`, 512);
for (const n of ['dark', 'light']) {
  await png(`platinum-app-icon-${n}.svg`, `platinum-app-icon-${n}-512.png`, 512);
  await png(`platinum-app-icon-${n}.svg`, `platinum-app-icon-${n}-1024.png`, 1024);
}
for (const n of ['black', 'white']) await png(`platinum-wordmark-${n}.svg`, `platinum-wordmark-${n}-1200.png`, 1200);

// The logo kit: every logo file in a folder of its kind, plus README.txt. Written here (deflate, fixed
// timestamps) so the same inputs give the same zip on any machine, with no zip binary needed.
const KIT = {
  logo: ['platinum-wordmark-black.svg', 'platinum-wordmark-black-1200.png', 'platinum-wordmark-white.svg', 'platinum-wordmark-white-1200.png'],
  mark: ['platinum-mark-black.svg', 'platinum-mark-black-512.png', 'platinum-mark-white.svg', 'platinum-mark-white-512.png'],
  'app-icon': ['platinum-app-icon-dark.svg', 'platinum-app-icon-dark-512.png', 'platinum-app-icon-dark-1024.png',
    'platinum-app-icon-light.svg', 'platinum-app-icon-light-512.png', 'platinum-app-icon-light-1024.png'],
};
const README = `Platinum logo kit
https://platinum.dev/design-system

logo/      The wordmark: the square and PLATINUM. Use it wherever it fits.
mark/      The square alone, for avatars, favicons and provider lists.
app-icon/  The square at 14/24 of a tile. Also the profile picture: a round crop never cuts the square.

black and dark files go on light surfaces; white and light files go on dark surfaces.

Colors
  Ink    #0a0a0a  the logo on light surfaces
  Paper  #fafafb  the logo on dark surfaces
  The logo is only ever ink or paper.

Type
  JetBrains Mono  the wordmark (Regular, uppercase, tracked 0.22em), headings, labels, buttons, code
  Inter           running text

Rules
  Keep clear space of one square on every side of the logo.
  The square has sharp corners. Never round it.
  Never stretch, rotate, outline, recolor or add effects to the logo.
  Never retype the wordmark. Use these files.
  In a sentence the name is Platinum, not PLATINUM. The capitals belong to the wordmark.
`;
const files = [['platinum-brand/README.txt', Buffer.from(README)]];
for (const [dir, names] of Object.entries(KIT)) for (const n of names) files.push([`platinum-brand/${dir}/${n}`, readFileSync(`${out}${n}`)]);
writeFileSync(`${out}platinum-brand-assets.zip`, zip(files));
console.log(`wordmark ${W}×${H}; zip ${files.length} files; manifest ${writeBrandManifest()} files`);

function zip(entries) {
  const TIME = 0, DATE = ((2026 - 1980) << 9) | (1 << 5) | 1; // 2026-01-01 00:00, so a rebuild changes no byte
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name), body = deflateRawSync(data, { level: 9 }), crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0800, 6); head.writeUInt16LE(8, 8);
    head.writeUInt16LE(TIME, 10); head.writeUInt16LE(DATE, 12); head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(body.length, 18); head.writeUInt32LE(data.length, 22); head.writeUInt16LE(nameBuf.length, 26);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(0x0314, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(8, 10); cen.writeUInt16LE(TIME, 12); cen.writeUInt16LE(DATE, 14); cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20); cen.writeUInt32LE(data.length, 24); cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE((0o100644 << 16) >>> 0, 38); cen.writeUInt32LE(offset, 42);
    locals.push(head, nameBuf, body); centrals.push(cen, nameBuf);
    offset += head.length + nameBuf.length + body.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

function crc32(buf) {
  let c = ~0;
  for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
  return ~c >>> 0;
}
