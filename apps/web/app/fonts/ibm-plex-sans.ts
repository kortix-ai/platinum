// IBM Plex Sans split by script, one face per file, stacked in --font-plex: a browser fetches a file only when the page
// holds a character in its unicode-range, so a Latin page downloads the latin file alone. Only that file is
// preloaded and computes the size-adjusted fallback face.
//
// These are the exact files next/font/google served on prod (deploy p3af3d06910fb, 2026-11-16) for
// IBM_Plex_Sans({ subsets: ['latin'], weight: ['400', '500', '600'], variable: '--font-plex' }) in app/docs/(guides)/layout.tsx,
// with the same unicode-range per file. That loader fetched them from Google Fonts at BUILD time, and two of the
// last 100 web deploys failed there with "next/font/google queries have exactly one entry" (main 2026-11-14,
// prod 3af3d0691 2026-11-16: the prod web deploy failed and needed a rerun). Inter moved to next/font/local for
// the same error (README.md). Licence: OFL.txt beside the files.
//
// file    IBMPlexSans-latin.woff2  40240 bytes  sha256 056e4e2459f57a0033c8c9c844ff19d6e42ac8602027803d4345823bcc939818
// file    IBMPlexSans-latin-ext.woff2  25868 bytes  sha256 ae1d854fefa1167a79071f1afe01d4d51b60c5840c1be36dd74bd5fe7375b405
// file    IBMPlexSans-vietnamese.woff2  9612 bytes  sha256 526a4dd36c3af41f73a623e852302d8947d7fd4c00ee3026d82ef1f24a412fcd
// file    IBMPlexSans-cyrillic.woff2  25408 bytes  sha256 5bac72520e0a9a5669e08b15fa1e15be6f4da74aa0b2d4315a97c11e1465120a
// file    IBMPlexSans-cyrillic-ext.woff2  19684 bytes  sha256 c01b3de8c8058462caadd044a6b874a9f4d7098d7d71d6c70e6a278096b8640e
// file    IBMPlexSans-greek.woff2  16296 bytes  sha256 a29d4e6345cdb7e2b6daabf4961a6dcafcbc7ed1eac26186ca4a004cd32d64d8
import localFont from 'next/font/local';

export const plexLatin = localFont({
  src: './ibm-plex-sans/IBMPlexSans-latin.woff2',
  weight: '400 600',
  style: 'normal',
  variable: '--font-plex-latin',
  display: 'swap',
  preload: true,
  declarations: [{ prop: 'unicode-range', value: 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD' }],
});

export const plexLatinExt = localFont({
  src: './ibm-plex-sans/IBMPlexSans-latin-ext.woff2',
  weight: '400 600',
  style: 'normal',
  variable: '--font-plex-latin-ext',
  display: 'swap',
  preload: false,
  adjustFontFallback: false,
  declarations: [{ prop: 'unicode-range', value: 'U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C4, U+2113, U+2C60-2C7F, U+A720-A7FF' }],
});

export const plexVietnamese = localFont({
  src: './ibm-plex-sans/IBMPlexSans-vietnamese.woff2',
  weight: '400 600',
  style: 'normal',
  variable: '--font-plex-vietnamese',
  display: 'swap',
  preload: false,
  adjustFontFallback: false,
  declarations: [{ prop: 'unicode-range', value: 'U+0102-0103, U+0110-0111, U+0128-0129, U+0168-0169, U+01A0-01A1, U+01AF-01B0, U+0300-0301, U+0303-0304, U+0308-0309, U+0323, U+0329, U+1EA0-1EF9, U+20AB' }],
});

export const plexCyrillic = localFont({
  src: './ibm-plex-sans/IBMPlexSans-cyrillic.woff2',
  weight: '400 600',
  style: 'normal',
  variable: '--font-plex-cyrillic',
  display: 'swap',
  preload: false,
  adjustFontFallback: false,
  declarations: [{ prop: 'unicode-range', value: 'U+0301, U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116' }],
});

export const plexCyrillicExt = localFont({
  src: './ibm-plex-sans/IBMPlexSans-cyrillic-ext.woff2',
  weight: '400 600',
  style: 'normal',
  variable: '--font-plex-cyrillic-ext',
  display: 'swap',
  preload: false,
  adjustFontFallback: false,
  declarations: [{ prop: 'unicode-range', value: 'U+0460-052F, U+1C80-1C8A, U+20B4, U+2DE0-2DFF, U+A640-A69F, U+FE2E-FE2F' }],
});

export const plexGreek = localFont({
  src: './ibm-plex-sans/IBMPlexSans-greek.woff2',
  weight: '400 600',
  style: 'normal',
  variable: '--font-plex-greek',
  display: 'swap',
  preload: false,
  adjustFontFallback: false,
  declarations: [{ prop: 'unicode-range', value: 'U+0370-0377, U+037A-037F, U+0384-038A, U+038C, U+038E-03A1, U+03A3-03FF' }],
});

const faces = [plexLatin, plexLatinExt, plexVietnamese, plexCyrillic, plexCyrillicExt, plexGreek];
const families = (f: { style: { fontFamily: string } }) => f.style.fontFamily.split(',').map((s) => s.trim());

/** The value of --font-plex: each script's family in order, then the Latin face's size-adjusted fallback. A family's
 *  own name can't be shared across localFont calls (Turbopack points the variable at the call's generated name),
 *  so the faces stay separate families and the stack walks them per character. */
export const plexStack = [...faces.map((f) => families(f)[0]), ...families(plexLatin).slice(1)].join(', ');

/** Every face's class, so each @font-face is in the page's CSS. */
export const plexVariables = faces.map((f) => f.variable).join(' ');
