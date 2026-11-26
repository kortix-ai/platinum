// Obel Mono (typographic.systems/obel-mono, v1.004, SIL OFL 1.1: OFL.txt beside the files), the site's monospace face.
// One face per script, stacked in --font-obel: a browser fetches a file only when the page holds a character in its
// unicode-range, so a Latin page downloads the latin file alone. Only that file is preloaded and computes the
// size-adjusted fallback face. Self-hosted, never fetched at build time (test/self-hosted-fonts.test.ts).
//
// Built by scripts/build-obel-subsets.py from the release's ObelMono-VF.woff2: the weight axis cut to 300-600 (the
// weights the site uses), then subset to each script's unicode-range (the ranges below) with the variable outlines,
// the default OpenType features plus tnum, zero, case, frac, sups and subs. The stylistic alternates are dropped:
// nothing on the site selects them, and they doubled the Latin file.
//
// file    ObelMono-latin.woff2  26420 bytes  sha256 943fb531f4f736178aefed6217fb699bf44cf741edc4076590cd4a4a0b5d9252
// file    ObelMono-latin-ext.woff2  17524 bytes  sha256 3819b2f6efaeaffca938a44b937a320cfc7ef49b2c21d2d1e35c50afe5c0c28b
// file    ObelMono-vietnamese.woff2  4560 bytes  sha256 920195b41fd0aca45f835ec8a02781a76f4265b3005de6efc00026c60c1e2010
// file    ObelMono-cyrillic.woff2  19516 bytes  sha256 3e0aac8e7ec7c9725579e1188ea4f06693018ea0b9e13a182e3df967c54f6444
// file    ObelMono-cyrillic-ext.woff2  5100 bytes  sha256 a54c60fad4b72aab472080670cf761825b234d2b3121d694bc3247284fa57d00
// file    ObelMono-greek.woff2  1600 bytes  sha256 e78e3fdf039030fc9db570f288e0aedf8bddd269cca8b4e0da9694179ed101cb
import localFont from 'next/font/local';

export const obelLatin = localFont({
  src: './obel-mono/ObelMono-latin.woff2',
  weight: '300 600',
  style: 'normal',
  variable: '--font-obel-latin',
  display: 'swap',
  preload: true,
  declarations: [{ prop: 'unicode-range', value: 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD' }],
});

export const obelLatinExt = localFont({
  src: './obel-mono/ObelMono-latin-ext.woff2',
  weight: '300 600',
  style: 'normal',
  variable: '--font-obel-latin-ext',
  display: 'swap',
  preload: false,
  adjustFontFallback: false,
  declarations: [{ prop: 'unicode-range', value: 'U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C4, U+2113, U+2C60-2C7F, U+A720-A7FF' }],
});

export const obelVietnamese = localFont({
  src: './obel-mono/ObelMono-vietnamese.woff2',
  weight: '300 600',
  style: 'normal',
  variable: '--font-obel-vietnamese',
  display: 'swap',
  preload: false,
  adjustFontFallback: false,
  declarations: [{ prop: 'unicode-range', value: 'U+0102-0103, U+0110-0111, U+0128-0129, U+0168-0169, U+01A0-01A1, U+01AF-01B0, U+0300-0301, U+0303-0304, U+0308-0309, U+0323, U+0329, U+1EA0-1EF9, U+20AB' }],
});

export const obelCyrillic = localFont({
  src: './obel-mono/ObelMono-cyrillic.woff2',
  weight: '300 600',
  style: 'normal',
  variable: '--font-obel-cyrillic',
  display: 'swap',
  preload: false,
  adjustFontFallback: false,
  declarations: [{ prop: 'unicode-range', value: 'U+0301, U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116' }],
});

export const obelCyrillicExt = localFont({
  src: './obel-mono/ObelMono-cyrillic-ext.woff2',
  weight: '300 600',
  style: 'normal',
  variable: '--font-obel-cyrillic-ext',
  display: 'swap',
  preload: false,
  adjustFontFallback: false,
  declarations: [{ prop: 'unicode-range', value: 'U+0460-052F, U+1C80-1C8A, U+20B4, U+2DE0-2DFF, U+A640-A69F, U+FE2E-FE2F' }],
});

export const obelGreek = localFont({
  src: './obel-mono/ObelMono-greek.woff2',
  weight: '300 600',
  style: 'normal',
  variable: '--font-obel-greek',
  display: 'swap',
  preload: false,
  adjustFontFallback: false,
  declarations: [{ prop: 'unicode-range', value: 'U+0370-0377, U+037A-037F, U+0384-038A, U+038C, U+038E-03A1, U+03A3-03FF' }],
});

const faces = [obelLatin, obelLatinExt, obelVietnamese, obelCyrillic, obelCyrillicExt, obelGreek];
const families = (f: { style: { fontFamily: string } }) => f.style.fontFamily.split(',').map((s) => s.trim());

/** The value of --font-obel: each script's family in order, then the Latin face's size-adjusted fallback. A family's
 *  own name can't be shared across localFont calls (Turbopack points the variable at the call's generated name),
 *  so the faces stay separate families and the stack walks them per character. */
export const obelStack = [...faces.map((f) => families(f)[0]), ...families(obelLatin).slice(1)].join(', ');

/** Every face's class, so each @font-face is in the page's CSS. */
export const obelVariables = faces.map((f) => f.variable).join(' ');
