// Where the live page (live-page.tsx) draws the browser's page, and what fills the rest of its screen.
//
// Chrome draws a page from its toolbar down, edge to edge. The live page shows a browser whose viewport is
// its own: the create's `viewport`, or the fingerprint's window (apps/api browsers/fingerprint.ts). It never
// changes it: the agent's screenshots and coordinates, a customer's chosen viewport and the fingerprint's
// window all hang on that size, and no live link's scope can resize a window (liveScope.ts). So the
// picture is laid out as Chrome lays out a page: as large as the screen allows at the page's own aspect,
// against the toolbar, centred across, and never cropped (a view link cannot scroll, and a control link's
// person must reach a banner at the page's bottom). Where the viewer's shape differs from the page's, the
// area the picture leaves is painted the colour of the page's edge beside it, so the page reads as running
// edge to edge. An edge of many colours (a photo, a gradient) leaves the colour of a blank page, the toolbar's.

import { fitRect } from '../dashboard/browser-view';

export type PageRect = { width: number; height: number; left: number; top: number };
/** The area the picture leaves: under it (the page is wider than the screen's shape), beside it, or none. */
export type Bands = 'none' | 'below' | 'beside';
/** The colour of each page edge a band touches. null: the edge has many colours; undefined: nothing was read
 *  (no frame on the canvas, as between two tabs), so the last colour stays. */
export type Edges = { below?: string | null; left?: string | null; right?: string | null };

/** The page's picture in a screen of `boxW` x `boxH` CSS pixels: the largest rectangle at the page's aspect, in
 *  whole pixels, against the top, centred across. */
export function pageRect(boxW: number, boxH: number, pageW: number, pageH: number): PageRect {
  return { ...fitRect(boxW, boxH, pageW, pageH), top: 0 };
}

/** Which band the picture leaves in its screen. A pixel or less is none: rounding, not a band. */
export function bandsOf(boxW: number, boxH: number, r: PageRect): Bands {
  if (!(r.width > 0 && r.height > 0)) return 'none';
  if (boxH - r.height >= 2) return 'below';
  if (boxW - r.width >= 2) return 'beside';
  return 'none';
}

/** Pixels whose channels are each within this of the commonest colour's count as that colour (JPEG noise). */
const NEAR = 10;
/** The share of an edge one colour must hold for a band to take it. */
export const EDGE_SHARE = 0.5;

/**
 * The colour an edge of the page is drawn in, from its pixels (RGBA, as getImageData gives them): the colour
 * most of them share, when at least `share` of the opaque ones are within NEAR of it, as `rgb(r, g, b)`. Null
 * for an edge of many colours; undefined for one with no opaque pixel (no frame drawn: a cleared canvas).
 */
export function edgeColor(px: ArrayLike<number>, share = EDGE_SHARE): string | null | undefined {
  const n = Math.floor(px.length / 4);
  const counts = new Map<number, number>();
  let best = -1, most = 0, opaque = 0;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    if (px[o + 3] !== 255) continue;
    opaque++;
    const k = ((px[o] >> 3) << 10) | ((px[o + 1] >> 3) << 5) | (px[o + 2] >> 3);
    const c = (counts.get(k) ?? 0) + 1;
    counts.set(k, c);
    if (c > most) { most = c; best = k; }
  }
  if (best < 0) return undefined;
  // The commonest 8-level bucket's middle, then every opaque pixel near it, averaged.
  const mid = [((best >> 10) & 31) * 8 + 4, ((best >> 5) & 31) * 8 + 4, (best & 31) * 8 + 4];
  let r = 0, g = 0, b = 0, m = 0;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    if (px[o + 3] !== 255) continue;
    if (Math.abs(px[o] - mid[0]) > NEAR || Math.abs(px[o + 1] - mid[1]) > NEAR || Math.abs(px[o + 2] - mid[2]) > NEAR) continue;
    r += px[o]; g += px[o + 1]; b += px[o + 2]; m++;
  }
  if (m < share * opaque) return null;
  return `rgb(${Math.round(r / m)}, ${Math.round(g / m)}, ${Math.round(b / m)})`;
}

/**
 * The edges a band touches, from a small copy of the whole frame (`w` x `h`, RGBA): its last row under the
 * picture, its first and last columns beside it. One copy per read: the shown canvas is drawn out once.
 */
export function edgeLines(px: ArrayLike<number>, w: number, h: number, bands: Bands): Edges {
  if (!(w > 0 && h > 0) || px.length < w * h * 4) return {};
  const at = (x: number, y: number, i: number) => px[(y * w + x) * 4 + i];
  const line = (n: number, pick: (k: number) => [number, number]) => {
    const out = new Uint8ClampedArray(n * 4);
    for (let k = 0; k < n; k++) { const [x, y] = pick(k); for (let i = 0; i < 4; i++) out[k * 4 + i] = at(x, y, i); }
    return edgeColor(out);
  };
  if (bands === 'below') return { below: line(w, (k) => [k, h - 1]) };
  if (bands === 'beside') return { left: line(h, (k) => [0, k]), right: line(h, (k) => [w - 1, k]) };
  return {};
}

/** A new read of the edges over the last one: an edge that read nothing (undefined) keeps its last colour. */
export const mergeEdges = (last: Edges, next: Edges): Edges => ({
  below: next.below === undefined ? last.below : next.below,
  left: next.left === undefined ? last.left : next.left,
  right: next.right === undefined ? last.right : next.right,
});

/**
 * The edges after a read. A read of nothing at all (a cleared canvas) keeps the last colours once, as between two
 * tabs, and drops them on the next one in a row: a tab that draws nothing (Chromium's New Tab page, which the
 * screencast leaves blank) must not show the last tab's colour across the whole screen. `empties` counts such reads.
 */
export function afterRead(last: Edges, read: Edges, empties: number): { edges: Edges; empties: number } {
  if (read.below !== undefined || read.left !== undefined || read.right !== undefined) return { edges: mergeEdges(last, read), empties: 0 };
  return { edges: empties >= 1 ? {} : last, empties: empties + 1 };
}

/** The frame Chromium sends for a screencast asked at `shot`: the page fitted inside it. Two asks are compared by
 *  this, not by what was asked, so a band that grows (the box) or the first paint (box, then picture) restarts
 *  nothing when the frame would be the same. */
export const fittedShot = (shot: { maxWidth: number; maxHeight: number }, pageW: number, pageH: number) => {
  const r = pageRect(shot.maxWidth, shot.maxHeight, pageW, pageH);
  return { maxWidth: r.width, maxHeight: r.height };
};

/** The screen's paint for its bands: the edge's colour under the picture, each side's beside it (a blank page's
 *  colour, the toolbar's, for a side of many colours), or nothing (the stylesheet's, the same blank page). */
export function fillStyle(bands: Bands, e: Edges): { backgroundColor?: string; backgroundImage?: string } {
  if (bands === 'below' && e.below) return { backgroundColor: e.below };
  if (bands === 'beside' && (e.left || e.right)) {
    const l = e.left || 'var(--lv-toolbar)', r = e.right || 'var(--lv-toolbar)';
    return l === r ? { backgroundColor: l } : { backgroundImage: `linear-gradient(90deg, ${l} 50%, ${r} 50%)` };
  }
  return {};
}

/** Whether two reads of the edges are the same (the page re-renders only on a change). */
export const sameEdges = (a: Edges, b: Edges) => a.below === b.below && a.left === b.left && a.right === b.right;
