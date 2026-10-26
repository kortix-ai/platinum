// The PLATINUM wordmark, drawn — not typeset. One geometry shared by the
// React component (_kit/mark.tsx) and the asset build
// (scripts/build-brand-assets-v2.mjs), so the live logo and the downloads
// can never disagree.
//
// Construction, on a cap height of 100 units:
//   • monoline stroke, butt caps; every letter is clipped to the 0–100 cap
//     box, so diagonals end flat on the baseline and cap line
//   • the A has no crossbar: the mark's centre atom sits in its counter
//     instead, the one place the logo repeats the mark
//   • the mark is a 100 u square, 60 u away from the letters
//
// Cuts (all share the construction; 'drawn' is the chosen one):
//   drawn    10 u stroke, wide, 25 u turns, mitre joins
//   orbit    12 u stroke, rounder and wider, round joins (Unbounded's warmth)
//   wide     8 u stroke, very wide, open tracking (Syncopate's stance)
//   hairline 6 u stroke on the drawn skeleton, tracked out

export const CAP = 100;
export const MARK_GAP = 60;

// [width, centreline path at x = 0, extra filled rects]
const DRAWN = {
  P: [78, 'M5 112V5H48A25 25 0 0 1 48 55H5'],
  L: [66, 'M5 -12V95H66'],
  A: [92, 'M0 114L46 -12L92 114', [[40, 56, 12, 12]]],
  T: [80, 'M0 5H80M40 5V112'],
  I: [10, 'M5 -12V112'],
  N: [88, 'M5 112V5L83 95V-12'],
  U: [84, 'M5 -12V70A25 25 0 0 0 30 95H54A25 25 0 0 0 79 70V-12'],
  M: [104, 'M5 112V5L52 82L99 5V112'],
};

const ORBIT = {
  P: [88, 'M6 112V6H56A29 29 0 0 1 56 64H6'],
  L: [70, 'M6 -12V94H70'],
  A: [100, 'M0 114L42 12Q50 -6 58 12L100 114', [[43, 56, 14, 14]]],
  T: [86, 'M0 6H86M43 6V112'],
  I: [12, 'M6 -12V112'],
  N: [96, 'M6 112V20Q6 6 16 16L80 84Q90 94 90 80V-12'],
  U: [96, 'M6 -12V52A42 42 0 0 0 90 52V-12'],
  M: [118, 'M6 112V20Q6 6 15 17L52 66Q59 75 66 66L103 17Q112 6 112 20V112'],
};

const WIDE = {
  P: [100, 'M4 112V4H66A27 27 0 0 1 66 58H4'],
  L: [84, 'M4 -12V96H84'],
  A: [116, 'M0 114L58 -12L116 114', [[52, 58, 12, 12]]],
  T: [104, 'M0 4H104M52 4V112'],
  I: [8, 'M4 -12V112'],
  N: [106, 'M4 112V4L102 96V-12'],
  U: [104, 'M4 -12V62A34 34 0 0 0 38 96H66A34 34 0 0 0 100 62V-12'],
  M: [128, 'M4 112V4L64 86L124 4V112'],
};

export const CUTS = {
  drawn: { name: 'Drawn', glyphs: DRAWN, stroke: 10, gap: 30, join: 'miter' },
  orbit: { name: 'Drawn · Orbit', glyphs: ORBIT, stroke: 12, gap: 28, join: 'round' },
  wide: { name: 'Drawn · Wide', glyphs: WIDE, stroke: 8, gap: 46, join: 'miter' },
  hairline: { name: 'Drawn · Hairline', glyphs: DRAWN, stroke: 6, gap: 40, join: 'miter' },
};

// the chosen cut's constants, kept as named exports for existing callers
export const STROKE = CUTS.drawn.stroke;
export const GAP = CUTS.drawn.gap;

/** Stroke paths (with translate offsets) and filled rects for a word. */
export function layoutWord(word = 'PLATINUM', x0 = 0, cut = 'drawn') {
  const { glyphs, gap } = CUTS[cut];
  const strokes = [], rects = [];
  let x = x0;
  for (const ch of word) {
    const [w, d, extra] = glyphs[ch];
    strokes.push({ x, d });
    for (const [rx, ry, rw, rh] of extra ?? []) rects.push([x + rx, ry, rw, rh]);
    x += w + gap;
  }
  return { strokes, rects, width: x - gap };
}

/** The mark at (x, y), side m: the plain, filled square (decided 2026-10-23). */
export function markPathAt(x, y, m) {
  return `M${x} ${y}H${x + m}V${y + m}H${x}Z`;
}

/** The retired face-centred mark (square with its centre atom knocked out), kept for the brand book's history. */
export function faceMarkPathAt(x, y, m) {
  const k = m / 6, c = (m - k) / 2;
  return `M${x} ${y}H${x + m}V${y + m}H${x}Z M${x + c} ${y + c}V${y + c + k}H${x + c + k}V${y + c}Z`;
}

/** A standalone SVG string: the lockup (mark + word) or the word alone. */
export function wordmarkSvg({ fill = '#0b0b0d', mark = true, cut = 'drawn' } = {}) {
  const { stroke, join } = CUTS[cut];
  const off = mark ? CAP + MARK_GAP : 0;
  const { strokes, rects, width } = layoutWord('PLATINUM', off, cut);
  const W = off + width;
  const body = [
    mark ? `<path d="${markPathAt(0, 0, CAP)}" fill="${fill}" fill-rule="evenodd"/>` : '',
    `<g fill="none" stroke="${fill}" stroke-width="${stroke}" stroke-linecap="butt" stroke-linejoin="${join}" stroke-miterlimit="10">`,
    ...strokes.map((s) => `<path transform="translate(${s.x} 0)" d="${s.d}"/>`),
    '</g>',
    ...rects.map(([x, y, w, h]) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}"/>`),
  ].join('');
  return { svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${CAP}" viewBox="0 0 ${W} ${CAP}" overflow="hidden">${body}</svg>\n`, width: W };
}
