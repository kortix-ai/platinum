// JetBrains Mono split by script, one face per file, stacked in --font-jetbrains: a browser fetches a file only when the page
// holds a character in its unicode-range, so a Latin page downloads the latin file alone. Only that file is
// preloaded and computes the size-adjusted fallback face.
//
// These are the exact files next/font/google served on prod (deploy p3af3d06910fb, 2026-11-16) for
// JetBrains_Mono({ subsets: ["latin"], weight: ["300", "400", "500", "600"], variable: "--font-jetbrains", display: "swap" }) in app/layout.tsx,
// with the same unicode-range per file. That loader fetched them from Google Fonts at BUILD time, and two of the
// last 100 web deploys failed there with "next/font/google queries have exactly one entry" (main 2026-11-14,
// prod 3af3d0691 2026-11-16: the prod web deploy failed and needed a rerun). Inter moved to next/font/local for
// the same error (README.md). Licence: OFL.txt beside the files.
//
// file    JetBrainsMono-latin.woff2  40480 bytes  sha256 1e06740a02a443fb7f3eeda8fcaa685a0f6c620e3f01e6666e847295469ce3ad
// file    JetBrainsMono-latin-ext.woff2  15204 bytes  sha256 7db7affbce1fdee69c1ffc2641bbca289b049867f524c9d861fe35ab6670bf29
// file    JetBrainsMono-vietnamese.woff2  7468 bytes  sha256 1390e86cc2823e759358918c01c4fcc1b6e4f01bca915bdbeb6d68eb5c244405
// file    JetBrainsMono-cyrillic.woff2  12064 bytes  sha256 af7486955880be1c2b972e9c766acffb776768d669b6576ed9a0919ce72e7ca6
// file    JetBrainsMono-cyrillic-ext.woff2  2020 bytes  sha256 992eea2f70210457ddd1196de4df3240919ffe068ad188c79d985fba4565d3bf
// file    JetBrainsMono-greek.woff2  9084 bytes  sha256 3edf363dbf9d5fa0cdc784ae2b431a8a4152f4055a8a8858028c0bd668808273
import localFont from 'next/font/local';

export const jetbrainsLatin = localFont({
  src: './jetbrains-mono/JetBrainsMono-latin.woff2',
  weight: '300 600',
  style: 'normal',
  variable: '--font-jetbrains-latin',
  display: 'swap',
  preload: true,
  declarations: [{ prop: 'unicode-range', value: 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD' }],
});

export const jetbrainsLatinExt = localFont({
  src: './jetbrains-mono/JetBrainsMono-latin-ext.woff2',
  weight: '300 600',
  style: 'normal',
  variable: '--font-jetbrains-latin-ext',
  display: 'swap',
  preload: false,
  adjustFontFallback: false,
  declarations: [{ prop: 'unicode-range', value: 'U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C4, U+2113, U+2C60-2C7F, U+A720-A7FF' }],
});

export const jetbrainsVietnamese = localFont({
  src: './jetbrains-mono/JetBrainsMono-vietnamese.woff2',
  weight: '300 600',
  style: 'normal',
  variable: '--font-jetbrains-vietnamese',
  display: 'swap',
  preload: false,
  adjustFontFallback: false,
  declarations: [{ prop: 'unicode-range', value: 'U+0102-0103, U+0110-0111, U+0128-0129, U+0168-0169, U+01A0-01A1, U+01AF-01B0, U+0300-0301, U+0303-0304, U+0308-0309, U+0323, U+0329, U+1EA0-1EF9, U+20AB' }],
});

export const jetbrainsCyrillic = localFont({
  src: './jetbrains-mono/JetBrainsMono-cyrillic.woff2',
  weight: '300 600',
  style: 'normal',
  variable: '--font-jetbrains-cyrillic',
  display: 'swap',
  preload: false,
  adjustFontFallback: false,
  declarations: [{ prop: 'unicode-range', value: 'U+0301, U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116' }],
});

export const jetbrainsCyrillicExt = localFont({
  src: './jetbrains-mono/JetBrainsMono-cyrillic-ext.woff2',
  weight: '300 600',
  style: 'normal',
  variable: '--font-jetbrains-cyrillic-ext',
  display: 'swap',
  preload: false,
  adjustFontFallback: false,
  declarations: [{ prop: 'unicode-range', value: 'U+0460-052F, U+1C80-1C8A, U+20B4, U+2DE0-2DFF, U+A640-A69F, U+FE2E-FE2F' }],
});

export const jetbrainsGreek = localFont({
  src: './jetbrains-mono/JetBrainsMono-greek.woff2',
  weight: '300 600',
  style: 'normal',
  variable: '--font-jetbrains-greek',
  display: 'swap',
  preload: false,
  adjustFontFallback: false,
  declarations: [{ prop: 'unicode-range', value: 'U+0370-0377, U+037A-037F, U+0384-038A, U+038C, U+038E-03A1, U+03A3-03FF' }],
});

const faces = [jetbrainsLatin, jetbrainsLatinExt, jetbrainsVietnamese, jetbrainsCyrillic, jetbrainsCyrillicExt, jetbrainsGreek];
const families = (f: { style: { fontFamily: string } }) => f.style.fontFamily.split(',').map((s) => s.trim());

/** The value of --font-jetbrains: each script's family in order, then the Latin face's size-adjusted fallback. A family's
 *  own name can't be shared across localFont calls (Turbopack points the variable at the call's generated name),
 *  so the faces stay separate families and the stack walks them per character. */
export const jetbrainsStack = [...faces.map((f) => families(f)[0]), ...families(jetbrainsLatin).slice(1)].join(', ');

/** Every face's class, so each @font-face is in the page's CSS. */
export const jetbrainsVariables = faces.map((f) => f.variable).join(' ');
