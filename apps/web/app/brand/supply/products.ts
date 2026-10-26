// PLATINUM Supply, drop 002 "Sandbox Program": product copy, prices, specs,
// and how each view is made: a real photo blank with print placements
// (mockup-engine.ts), a zoomed detail of another view, or the flat print.
// Quads are hand-measured on the blanks in public/brand/supply/blanks; the
// *-studio blanks share their source photo's pixel geometry, so one quad
// serves both.

import type { Blank, Placement } from './mockup-engine';
import type { PrintKey } from './prints';
import { DROP_003 } from './drop-003-products';
import { DROP_004 } from './drop-004-products';

export type Kind = 'tee' | 'hoodie' | 'cap' | 'stickers' | 'poster';

export type View =
  | { id: string; label: string; photo: Blank }
  | { id: string; label: string; detail: { of: string; cx: number; cy: number; zoom: number } }
  | { id: string; label: string; flat: PrintKey; bg: string };

export type Product = {
  slug: string;
  name: string;
  price: number;
  kind: Kind;
  colorway: string;
  sizes: string[];
  views: View[];
  blurb: string;
  description: string[];
  specs: [string, string][];
  printFile: { key: PrintKey; scale: number; label: string };
  /** more print files, offered after printFile */
  extraFiles?: { key: PrintKey; scale: number; label: string }[];
  /** the view the grid tile shows (default: the first) */
  tile?: string;
  /** the product line it belongs to, with that line's light */
  line?: { name: string; light: string };
  /** where the design comes from, when it isn't ours from scratch */
  credit?: string;
};

/** The studio sweep every product tile sits on (matches the studio blanks). */
export const STUDIO = '#e4e4e1';
export const STUDIO_BG = 'radial-gradient(120% 90% at 50% 40%, #ececea 0%, #dededb 60%, #d2d2cf 100%)';
const SANDBOXES = { name: 'Sandboxes', light: '#8b7bff' };

const APPAREL = ['XS', 'S', 'M', 'L', 'XL', 'XXL'];
const ONE = ['One size'];
const B = '/brand/supply/blanks';

const TEE_BACK = { src: `${B}/tee-back-studio.jpg`, w: 1500, h: 1488 };
const TEE_FRONT = { src: `${B}/tee-front-studio.jpg`, w: 1500, h: 1488 };
const HOODIE = { src: `${B}/hoodie-front-studio.jpg`, w: 1100, h: 1467 };
/** Derived from the CC0 front blank: hood opening and pocket filled with fleece (see LICENSES.md). */
const HOODIE_BACK = { src: `${B}/hoodie-back-studio.jpg`, w: 1100, h: 1467 };
/** Full-zip front, built from both CC0 blanks by scripts/make-zip-hoodie.py (see LICENSES.md). */
const HOODIE_ZIP = { src: `${B}/hoodie-zip-front-studio.jpg`, w: 1100, h: 1467 };
const CAP = { src: `${B}/cap.jpg`, w: 1400, h: 1400 };
const LAPTOP = { src: `${B}/laptop.jpg`, w: 2000, h: 1333 };

/** A rectangle quad: x, y, width, height. */
const rect = (x: number, y: number, w: number, h: number): Placement['quad'] => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];

const backPrint = (print: PrintKey, ratio = 1.25): Placement => ({ print, mode: 'ink', quad: rect(472, 262, 540, 540 * ratio) });
const chestMark: Placement = { print: 'chest-mark', mode: 'ink', quad: rect(800, 330, 250, 125) };

/** Everything is sold out: every product shows it, and nothing can be added. */
export const SOLD_OUT = true;

const lockupChest: Placement = { print: 'lockup-chest', mode: 'ink', quad: rect(770, 352, 300, 90) };

export const PRODUCTS: Product[] = [
  {
    slug: 'platinum-dev-zip-hoodie',
    name: 'Platinum Dev Zip Hoodie',
    price: 128,
    kind: 'hoodie',
    colorway: 'Washed Black',
    sizes: APPAREL,
    views: [
      { id: 'back', label: 'Back', photo: { ...HOODIE_BACK, placements: [{ print: 'dev-zip-back', mode: 'ink', quad: rect(300, 548, 500, 560) }] } },
      { id: 'front', label: 'Front', photo: { ...HOODIE_ZIP, placements: [{ print: 'plain-chest', mode: 'ink', quad: rect(641, 593, 74, 74), solid: 0.8 }] } },
      { id: 'detail', label: 'Chest', detail: { of: 'front', cx: 0.58, cy: 0.44, zoom: 2.6 } },
      { id: 'print', label: 'Back print', flat: 'dev-zip-back', bg: '#1b1b1d' },
      { id: 'chest', label: 'Front print', flat: 'plain-chest', bg: '#1b1b1d' },
    ],
    blurb: 'The square on the chest. The whole grid on the back.',
    description: [
      'A full-zip in heavyweight washed fleece. One plain square on the left chest, nothing else on the front.',
      'Across the back, the Platinum Dev grid: the compute unit, the molecules, the quarks, a cube on the violet grain, and PLATINUM DEV in Unbounded, with pt init underneath.',
    ],
    specs: [
      ['Body', '450 gsm brushed-back fleece, 100% cotton'],
      ['Wash', 'Garment-dyed, stone-washed black'],
      ['Closure', 'Full-length metal zip, split kangaroo pockets'],
      ['Back', 'Direct-to-garment, full colour, 12 × 13.4 in'],
      ['Front', 'Plain square, 3.5 in, screen printed'],
      ['Fit', 'Boxy, dropped shoulder'],
    ],
    printFile: { key: 'dev-zip-back', scale: 3.6, label: 'Back print, PNG 3600 × 4032' },
    extraFiles: [{ key: 'plain-chest', scale: 3, label: 'Front print, PNG 1200 × 1200' }],
    credit: 'Original grid by the Platinum team, redrawn for print',
  },
  {
    slug: 'ai-agent-cloud-tee',
    name: 'The AI Agent Cloud Tee',
    price: 54,
    kind: 'tee',
    colorway: 'Faded Black',
    sizes: APPAREL,
    views: [
      { id: 'back', label: 'Back', photo: { ...TEE_BACK, placements: [backPrint('cloud-back', 1.25)] } },
      { id: 'front', label: 'Front', photo: { ...TEE_FRONT, placements: [lockupChest] } },
      { id: 'detail', label: 'Print detail', detail: { of: 'back', cx: 0.5, cy: 0.42, zoom: 2.2 } },
      { id: 'print', label: 'Print file', flat: 'cloud-back', bg: '#1b1b1d' },
    ],
    blurb: 'The homepage hero, on your back.',
    description: [
      'A field of agent cells receding to a violet horizon, every one its own computer, with THE AI AGENT CLOUD set above it in the logo’s own Syncopate.',
      'The lockup sits small on the chest.',
    ],
    specs: [
      ['Body', '260 gsm heavyweight jersey, 100% cotton'],
      ['Wash', 'Pigment-dyed, enzyme-washed'],
      ['Back', 'Water-based screen print, platinum white + one violet'],
      ['Front', 'Lockup, screen printed'],
      ['Fit', 'Oversized, dropped shoulder'],
    ],
    printFile: { key: 'cloud-back', scale: 3.6, label: 'Back print, PNG 3600 × 4500' },
    line: SANDBOXES,
  },
  {
    slug: 'reveal-hoodie',
    name: 'Reveal Hoodie',
    price: 120,
    kind: 'hoodie',
    colorway: 'Washed Black',
    sizes: APPAREL,
    views: [
      { id: 'back', label: 'Back', photo: { ...HOODIE_BACK, placements: [{ print: 'reveal-back', mode: 'ink', quad: rect(262, 590, 576, 323) }] } },
      { id: 'front', label: 'Front', photo: { ...HOODIE, placements: [{ print: 'lockup-chest', mode: 'ink', quad: rect(600, 600, 210, 63) }] } },
      { id: 'detail', label: 'Print detail', detail: { of: 'back', cx: 0.5, cy: 0.54, zoom: 2.2 } },
      { id: 'print', label: 'Print file', flat: 'reveal-back', bg: '#1b1b1d' },
    ],
    blurb: 'The bottom of the site, across your back.',
    description: [
      'PLATINUM in the logo’s Syncopate, edge to edge across the shoulders, with the violet grain rising behind it, the way the site ends.',
    ],
    specs: [
      ['Body', '450 gsm brushed-back fleece, 100% cotton'],
      ['Wash', 'Garment-dyed, stone-washed black'],
      ['Back', 'Water-based screen print, white + violet halftone'],
      ['Front', 'Lockup, screen printed'],
      ['Fit', 'Boxy, dropped shoulder'],
    ],
    printFile: { key: 'reveal-back', scale: 3.6, label: 'Back print, PNG 3600 × 2016' },
  },
  {
    slug: 'platinum-dev-tee',
    name: 'Platinum Dev Tee',
    price: 52,
    kind: 'tee',
    colorway: 'Faded Black',
    sizes: APPAREL,
    views: [
      { id: 'back', label: 'Back', photo: { ...TEE_BACK, placements: [backPrint('dev-back', 1.13)] } },
      { id: 'front', label: 'Front', photo: { ...TEE_FRONT, placements: [chestMark] } },
      { id: 'detail', label: 'Print detail', detail: { of: 'back', cx: 0.5, cy: 0.36, zoom: 2.3 } },
      { id: 'print', label: 'Print file', flat: 'dev-back', bg: '#1b1b1d' },
    ],
    blurb: 'The homepage, as a grid. pt init on the back.',
    description: [
      'Fourteen tiles from the scroll on platinum.dev: the compute unit, its orbit, the molecules, the atom, the quarks, the plume of the ion engine, a stone with Pt on it and a cube on the violet grain.',
      'PLATINUM DEV is lettered in the wordmark’s own construction. Printed full colour across the back; the drawn lockup sits small on the chest.',
    ],
    specs: [
      ['Body', '260 gsm heavyweight jersey, 100% cotton'],
      ['Wash', 'Pigment-dyed, enzyme-washed'],
      ['Back', 'Direct-to-garment, full colour, 12 × 13.5 in'],
      ['Front', 'Small chest lockup, screen printed'],
      ['Fit', 'Oversized, dropped shoulder'],
    ],
    printFile: { key: 'dev-back', scale: 3.6, label: 'Back print, PNG 3600 × 4068' },
    credit: 'Original design by the Platinum team, redrawn for print',
  },
  {
    slug: 'platinum-dev-hoodie',
    name: 'Platinum Dev Hoodie',
    price: 118,
    kind: 'hoodie',
    colorway: 'Washed Black',
    sizes: APPAREL,
    views: [
      { id: 'back', label: 'Back', photo: { ...HOODIE_BACK, placements: [{ print: 'dev-back', mode: 'ink', quad: rect(300, 555, 500, 565) }] } },
      { id: 'front', label: 'Front', photo: { ...HOODIE, placements: [{ print: 'chest-mark', mode: 'ink', quad: rect(612, 600, 170, 85) }] } },
      { id: 'detail', label: 'Print detail', detail: { of: 'back', cx: 0.5, cy: 0.52, zoom: 2.2 } },
      { id: 'print', label: 'Print file', flat: 'dev-back', bg: '#1b1b1d' },
    ],
    blurb: 'The same grid, across the whole back.',
    description: [
      'The full Platinum Dev grid across the back of a heavyweight washed fleece: the compute unit, the molecules, the quarks and PLATINUM DEV, with pt init underneath. The drawn lockup sits small on the chest.',
    ],
    specs: [
      ['Body', '450 gsm brushed-back fleece, 100% cotton'],
      ['Wash', 'Garment-dyed, stone-washed black'],
      ['Back', 'Direct-to-garment, full colour, 12 × 13.5 in'],
      ['Front', 'Small chest lockup, screen printed'],
      ['Fit', 'Boxy, dropped shoulder'],
    ],
    printFile: { key: 'dev-back', scale: 3.6, label: 'Back print, PNG 3600 × 4068' },
    credit: 'Original design by the Platinum team, redrawn for print',
  },
  {
    slug: 'platinum-dev-poster',
    name: 'Platinum Dev Poster',
    price: 30,
    kind: 'poster',
    colorway: 'A2, matte',
    sizes: ONE,
    views: [
      { id: 'poster', label: 'Poster', flat: 'dev-poster', bg: STUDIO },
      { id: 'detail', label: 'Detail', detail: { of: 'poster', cx: 0.5, cy: 0.33, zoom: 2.2 } },
    ],
    blurb: 'Fourteen tiles for the office wall.',
    description: [
      'The Platinum Dev grid at A2 on heavy matte stock, with a quiet title block: platinum.dev, the sandbox cloud for AI agents.',
    ],
    specs: [
      ['Size', 'A2, 420 × 594 mm'],
      ['Paper', '230 gsm matte, giclée'],
      ['Ships', 'Rolled, in a tube'],
    ],
    printFile: { key: 'dev-poster', scale: 4.96, label: 'A2 at 300 dpi, PNG 4960 × 7014' },
    credit: 'Original design by the Platinum team, redrawn for print',
  },
  {
    slug: 'compute-unit-hoodie',
    name: 'Compute Unit Hoodie',
    price: 110,
    kind: 'hoodie',
    colorway: 'Washed Black',
    sizes: APPAREL,
    views: [
      { id: 'front', label: 'Front', photo: { ...HOODIE, placements: [{ print: 'pcu-blueprint', mode: 'ink', quad: rect(370, 520, 360, 450) }] } },
      { id: 'detail', label: 'Print detail', detail: { of: 'front', cx: 0.5, cy: 0.5, zoom: 2.4 } },
      { id: 'print', label: 'Print file', flat: 'pcu-blueprint', bg: '#26262a' },
    ],
    blurb: 'The machine every agent gets, drawn to scale.',
    description: [
      'A blueprint of the Platinum compute unit, plotted across the chest the way it would sit in a drawing set: isometric, dimensioned, with a title block that reads like the product does.',
      'Started on demand. Isolated by a microVM. Billed by the second. Solar wings optional.',
    ],
    specs: [
      ['Body', '450 gsm brushed-back fleece, 100% cotton'],
      ['Wash', 'Garment-dyed, stone-washed black'],
      ['Print', 'Chest: water-based screen print, platinum white + one violet spot'],
      ['Fit', 'Boxy, dropped shoulder'],
    ],
    printFile: { key: 'pcu-blueprint', scale: 3.6, label: 'Chest print, PNG 3600 × 4500' },
    line: SANDBOXES,
  },
  {
    slug: 'sandbox-program-tee',
    name: 'Sandbox Program Tee',
    price: 48,
    kind: 'tee',
    colorway: 'Faded Black',
    sizes: APPAREL,
    views: [
      { id: 'back', label: 'Back', photo: { ...TEE_BACK, placements: [backPrint('patch-back', 1.1)] } },
      { id: 'front', label: 'Front', photo: { ...TEE_FRONT, placements: [{ print: 'patch-chest', mode: 'embroidery', quad: rect(865, 318, 150, 150) }] } },
      { id: 'detail', label: 'Patch detail', detail: { of: 'front', cx: 0.627, cy: 0.264, zoom: 4.5 } },
      { id: 'print', label: 'Print file', flat: 'patch-back', bg: '#26262a' },
    ],
    blurb: 'A mission patch for everyone who ships agents.',
    description: [
      'Mission PT-01: the rocket on its tower, an orbit ring with one sandbox riding it, and the program name around the rim. Embroidered small on the chest, printed large across the back.',
      'Every agent gets its own computer. This is the patch for the crew that hands them out.',
    ],
    specs: [
      ['Body', '260 gsm heavyweight jersey, 100% cotton'],
      ['Wash', 'Pigment-dyed, enzyme-washed'],
      ['Front', 'Embroidered patch, 3 in, merrowed edge'],
      ['Back', 'Water-based screen print'],
      ['Fit', 'Oversized, dropped shoulder'],
    ],
    printFile: { key: 'patch-back', scale: 3.6, label: 'Back print, PNG 3600 × 3960' },
    line: SANDBOXES,
  },
  {
    slug: 'scale-tee',
    name: 'Scale Tee',
    price: 48,
    kind: 'tee',
    colorway: 'Faded Black',
    sizes: APPAREL,
    views: [
      { id: 'back', label: 'Back', photo: { ...TEE_BACK, placements: [backPrint('scale-back')] } },
      { id: 'front', label: 'Front', photo: { ...TEE_FRONT, placements: [chestMark] } },
      { id: 'detail', label: 'Print detail', detail: { of: 'back', cx: 0.5, cy: 0.42, zoom: 2.6 } },
      { id: 'print', label: 'Print file', flat: 'scale-back', bg: '#26262a' },
    ],
    blurb: 'From orbit to the Planck length. Isolated at every step.',
    description: [
      'The scroll on platinum.dev, printed. A readout ladder that starts at the compute unit, one metre across, and zooms through the platinum lattice, its face-centred unit cell, a nucleus of quarks, and down to Planck foam.',
      'Every station is a line drawing; every number is set in our readout face.',
    ],
    specs: [
      ['Body', '260 gsm heavyweight jersey, 100% cotton'],
      ['Wash', 'Pigment-dyed, enzyme-washed'],
      ['Print', 'Back: water-based screen. Front: small mark'],
      ['Fit', 'Oversized, dropped shoulder'],
    ],
    printFile: { key: 'scale-back', scale: 3.6, label: 'Back print, PNG 3600 × 4500' },
  },
  {
    slug: 'swarm-tee',
    name: 'Swarm Tee',
    price: 48,
    kind: 'tee',
    colorway: 'Faded Black',
    sizes: APPAREL,
    views: [
      { id: 'back', label: 'Back', photo: { ...TEE_BACK, placements: [backPrint('swarm-back')] } },
      { id: 'front', label: 'Front', photo: { ...TEE_FRONT, placements: [chestMark] } },
      { id: 'detail', label: 'Print detail', detail: { of: 'back', cx: 0.5, cy: 0.4, zoom: 2.4 } },
      { id: 'print', label: 'Print file', flat: 'swarm-back', bg: '#26262a' },
    ],
    blurb: 'A billion agents. A billion boxes. One filesystem.',
    description: [
      'An agent swarm in orbit: three shells of sandboxes around a planet, every one its own computer, none of them touching. A few run hot in violet.',
      'One agent, one box. That is the whole product, on a shirt.',
    ],
    specs: [
      ['Body', '260 gsm heavyweight jersey, 100% cotton'],
      ['Wash', 'Pigment-dyed, enzyme-washed'],
      ['Print', 'Back: water-based screen. Front: small mark'],
      ['Fit', 'Oversized, dropped shoulder'],
    ],
    printFile: { key: 'swarm-back', scale: 3.6, label: 'Back print, PNG 3600 × 4500' },
    line: SANDBOXES,
  },
  {
    slug: 'platinum-cap',
    name: 'PLATINUM Cap',
    price: 38,
    kind: 'cap',
    colorway: 'Black',
    sizes: ONE,
    views: [
      { id: 'front', label: 'Three-quarter', photo: { ...CAP, placements: [{ print: 'cap-front', mode: 'embroidery', quad: [[722, 500], [808, 489], [812, 584], [726, 597]], displace: 0.002 }] } },
      { id: 'detail', label: 'Embroidery', detail: { of: 'front', cx: 0.548, cy: 0.388, zoom: 4 } },
      { id: 'print', label: 'Embroidery file', flat: 'cap-front', bg: '#26262a' },
    ],
    blurb: 'One square, in thread.',
    description: [
      'Six-panel, unstructured, low crown. One embroidery, centred on the front panel: the face-centred square in platinum-grey thread. Nothing on the sides.',
    ],
    specs: [
      ['Body', 'Washed cotton twill'],
      ['Front', 'Flat embroidery, the mark, 1.6 in'],
      ['Back', 'Brass slide buckle'],
    ],
    printFile: { key: 'cap-front', scale: 3, label: 'Embroidery art, PNG 1200 × 1200' },
  },
  {
    slug: 'mission-stickers',
    name: 'Mission Stickers',
    price: 12,
    kind: 'stickers',
    colorway: 'Seven die-cut vinyl',
    sizes: ONE,
    views: [
      { id: 'laptop', label: 'On a lid', photo: { ...LAPTOP, placements: [{ print: 'laptop-stickers', mode: 'sticker', quad: [[470, 300], [1490, 292], [1610, 1225], [610, 1100]], displace: 0 }] } },
      { id: 'sheet', label: 'The set', flat: 'sticker-sheet', bg: STUDIO },
    ],
    blurb: 'The program, peeled and stuck.',
    description: [
      'Seven die-cut vinyl stickers: the mission patch, the mark, the rocket on its tower, the compute unit, On demand, `pt sandbox create`, and Isolation, by design.',
    ],
    specs: [
      ['Material', 'Matte vinyl, white die-cut border'],
      ['Sizes', '2 in to 4 in'],
    ],
    printFile: { key: 'sticker-sheet', scale: 3, label: 'Sheet, PNG 3000 × 3300' },
    tile: 'sheet',
  },
  // Drop 003 (drop-003-products.ts)
  ...DROP_003,
  // The Platinum Dev family and new concepts (drop-004-products.ts)
  ...DROP_004,
];

export function bySlug(slug: string) {
  return PRODUCTS.find((p) => p.slug === slug);
}

export const usd = (n: number) => `$${n.toFixed(2)}`;
