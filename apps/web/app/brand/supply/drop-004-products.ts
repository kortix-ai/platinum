// PLATINUM Supply: the Platinum Dev grid family and five new concepts — the
// products. Same shape as products.ts; the print keys are registered by
// drop-004.ts (imported here). Light colourways use the `-ink` prints on the
// recoloured bone and heather blanks (see blanks/LICENSES.md). All sold out.

import './drop-003';
import './drop-004';
import { FIGS } from './drop-004';
import type { Blank, Placement } from './mockup-engine';
import type { PrintKey } from './prints';
import type { Product } from './products';

const k = (s: string) => s as PrintKey;
const B = '/brand/supply/blanks';
const APPAREL = ['XS', 'S', 'M', 'L', 'XL', 'XXL'];
const ONE = ['One size'];
const STUDIO = '#e4e4e1';
const DARKBG = '#1b1b1d';
const BONEBG = '#e2dbcb';

type Garment = { back: Omit<Blank, 'placements'>; front: Omit<Blank, 'placements'>; ink: '' | '-ink'; colorway: string };
const TEE: Record<'black' | 'bone' | 'heather', Garment> = {
  black: { back: { src: `${B}/tee-back-studio.jpg`, w: 1500, h: 1488 }, front: { src: `${B}/tee-front-studio.jpg`, w: 1500, h: 1488 }, ink: '', colorway: 'Faded Black' },
  bone: { back: { src: `${B}/tee-back-bone-studio.jpg`, w: 1500, h: 1488 }, front: { src: `${B}/tee-front-bone-studio.jpg`, w: 1500, h: 1488 }, ink: '-ink', colorway: 'Bone' },
  heather: { back: { src: `${B}/tee-back-heather-studio.jpg`, w: 1500, h: 1488 }, front: { src: `${B}/tee-front-heather-studio.jpg`, w: 1500, h: 1488 }, ink: '-ink', colorway: 'Heather Grey' },
};
const HOODIE_BACK = { src: `${B}/hoodie-back-studio.jpg`, w: 1100, h: 1467 };
const HOODIE_FRONT = { src: `${B}/hoodie-front-studio.jpg`, w: 1100, h: 1467 };
const HOODIE_ZIP = { src: `${B}/hoodie-zip-front-studio.jpg`, w: 1100, h: 1467 };
const CAP = { src: `${B}/cap.jpg`, w: 1400, h: 1400 };
const LAPTOP = { src: `${B}/laptop.jpg`, w: 2000, h: 1333 };

const rect = (x: number, y: number, w: number, h: number): Placement['quad'] => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
const ink = (print: string, quad: Placement['quad']): Placement => ({ print: k(print), mode: 'ink', quad });
const teeBack = (print: string, ratio: number) => ink(print, rect(472, 262, 540, 540 * ratio));
const teeSquare = (g: Garment) => ink(`d3-square${g.ink}`, rect(900, 362, 54, 54));
const teeDev = (g: Garment) => ink(`d4-chest-dev${g.ink}`, rect(820, 360, 210, 42));
const hoodieBack = (print: string, ratio: number) => ink(print, rect(300, 556, 500, 500 * ratio));
const hoodieSquare = ink('d3-square', rect(644, 594, 56, 56));
const zipSquare: Placement = { print: k('plain-chest'), mode: 'ink', quad: rect(641, 593, 74, 74), solid: 0.8 };

const TEE_SPECS = (back: string, front: string): [string, string][] => [
  ['Body', '240 gsm heavyweight jersey, 100% cotton'], ['Wash', 'Garment-dyed, enzyme-washed'],
  ['Back', back], ['Front', front], ['Fit', 'Boxy, dropped shoulder'],
];
const HOODIE_SPECS = (back: string, front: string): [string, string][] => [
  ['Body', '450 gsm brushed-back fleece, 100% cotton'], ['Wash', 'Garment-dyed, stone-washed black'],
  ['Back', back], ['Front', front], ['Fit', 'Boxy, dropped shoulder'],
];

const DEV = { name: 'Platinum Dev', light: '#8b7bff' };
const FIGS16 = { name: 'Platinum Dev · Collect 16', light: '#8b7bff' };
const CHANGELOG = { name: 'Changelog', light: '#8b7bff' };
const STATUS = { name: 'Status Page', light: '#4dff9a' };
const MODEL = { name: 'Model Card', light: '#4dff9a' };
const BILL = { name: 'The Bill', light: '#3d6bff' };
const PANIC = { name: 'Kernel Panic', light: '#ff5b35' };
const CREDIT = 'After the Platinum team’s original Platinum Dev tee, redrawn for print.';

function tee(o: {
  slug: string; name: string; price?: number; g: Garment; back: string; ratio: number; front: Placement; line: Product['line'];
  blurb: string; description: string[]; backSpec: string; frontSpec: string; credit?: string;
}): Product {
  const backKey = `${o.back}${o.g.ink}`;
  return {
    slug: o.slug, name: o.name, price: o.price ?? 54, kind: 'tee', colorway: o.g.colorway, sizes: APPAREL, line: o.line, credit: o.credit,
    views: [
      { id: 'back', label: 'Back', photo: { ...o.g.back, placements: [teeBack(backKey, o.ratio)] } },
      { id: 'front', label: 'Front', photo: { ...o.g.front, placements: [o.front] } },
      { id: 'detail', label: 'Detail', detail: { of: 'back', cx: 0.5, cy: 0.42, zoom: 2.1 } },
      { id: 'print', label: 'Back print', flat: k(backKey), bg: o.g.ink ? BONEBG : DARKBG },
    ],
    blurb: o.blurb, description: o.description,
    specs: TEE_SPECS(o.backSpec, o.frontSpec),
    printFile: { key: k(backKey), scale: 3.6, label: 'Back print, PNG 3600 px wide' },
  };
}

function hoodie(o: {
  slug: string; name: string; price?: number; back: Placement[]; flat: string; front?: Placement; zip?: boolean; line: Product['line'];
  blurb: string; description: string[]; backSpec: string; frontSpec: string; extra?: Product['extraFiles']; credit?: string;
}): Product {
  return {
    slug: o.slug, name: o.name, price: o.price ?? (o.zip ? 128 : 118), kind: 'hoodie', colorway: 'Washed Black', sizes: APPAREL, line: o.line, credit: o.credit,
    views: [
      { id: 'back', label: 'Back', photo: { ...HOODIE_BACK, placements: o.back } },
      { id: 'front', label: 'Front', photo: { ...(o.zip ? HOODIE_ZIP : HOODIE_FRONT), placements: [o.front ?? (o.zip ? zipSquare : hoodieSquare)] } },
      { id: 'print', label: 'Back print', flat: k(o.flat), bg: DARKBG },
    ],
    blurb: o.blurb, description: o.description,
    specs: [...HOODIE_SPECS(o.backSpec, o.frontSpec), ...(o.zip ? [['Closure', 'Full-length metal zip, split kangaroo pockets'] as [string, string]] : [])],
    printFile: { key: k(o.flat), scale: 3.6, label: 'Back print, PNG 3600 px wide' },
    extraFiles: o.extra,
  };
}

function poster(slug: string, name: string, key: string, line: Product['line'], blurb: string, description: string[], credit?: string): Product {
  return {
    slug, name, price: 30, kind: 'poster', colorway: 'A2, matte', sizes: ONE, line, credit,
    views: [
      { id: 'poster', label: 'Poster', flat: k(key), bg: STUDIO },
      { id: 'detail', label: 'Detail', detail: { of: 'poster', cx: 0.5, cy: 0.4, zoom: 2.2 } },
    ],
    blurb, description,
    specs: [['Size', 'A2, 420 × 594 mm'], ['Paper', '200 gsm matte'], ['Print', 'Giclée, full colour']],
    printFile: { key: k(key), scale: 4.96, label: 'Poster, PNG 4960 × 7014' },
  };
}

const MACRO_COPY = ['Four tiles of the team’s Platinum Dev grid, blown up to fill the back: the compute unit, the atom, the engine’s plume and the cube on the grain. PLATINUM DEV and the prompt beneath.'];
const NEG_COPY = ['The whole Platinum Dev grid as a negative in one dark ink: what was light prints, what was dark drops out to the cotton.'];
const HALF_COPY = ['The Platinum Dev grid as a single-colour halftone, one hundred and twenty dots a side, each sized by the light under it.'];

export const DROP_004: Product[] = [
  // ── the Platinum Dev grid family ────────────────────────────────────────
  tee({ slug: 'platinum-dev-macro-tee', name: 'Platinum Dev Macro Tee', g: TEE.black, back: 'd4-macro-back', ratio: 1.11, front: teeSquare(TEE.black), line: DEV, credit: CREDIT,
    blurb: 'Four tiles, enormous.', description: MACRO_COPY, backSpec: 'Direct-to-garment, full colour, 12 × 13.3 in', frontSpec: 'Plain square, 1.5 in' }),
  tee({ slug: 'platinum-dev-macro-tee-bone', name: 'Platinum Dev Macro Tee', g: TEE.bone, back: 'd4-macro-back', ratio: 1.11, front: teeDev(TEE.bone), line: DEV, credit: CREDIT,
    blurb: 'The macro crop, on bone.', description: MACRO_COPY, backSpec: 'Direct-to-garment, full colour, 12 × 13.3 in', frontSpec: 'Small PLATINUM DEV, screen printed' }),
  hoodie({ slug: 'platinum-dev-macro-zip-hoodie', name: 'Platinum Dev Macro Zip Hoodie', zip: true, line: DEV, credit: CREDIT,
    back: [hoodieBack('d4-macro-back', 1.11)], flat: 'd4-macro-back',
    blurb: 'The square on the chest, four tiles on the back.', description: MACRO_COPY, backSpec: 'Direct-to-garment, full colour, 12 × 13.3 in', frontSpec: 'Plain square, 3.5 in' }),
  hoodie({ slug: 'platinum-dev-micro-hoodie', name: 'Platinum Dev 64 Hoodie', line: DEV, credit: CREDIT,
    back: [hoodieBack('d4-micro-back', 1.06)], flat: 'd4-micro-back',
    blurb: 'The grid at sixty-four tiles.',
    description: ['The Platinum Dev grid taken to eight by eight: the team’s tiles between our plates, hardware drawings and images, PLATINUM DEV across the middle.'],
    backSpec: 'Direct-to-garment, full colour, 12 × 12.7 in', frontSpec: 'Plain square, 2.5 in' }),
  {
    slug: 'platinum-dev-strip-tee', name: 'Platinum Dev Film Strip Tee', price: 48, kind: 'tee', colorway: 'Faded Black', sizes: APPAREL, line: DEV, credit: CREDIT,
    views: [
      { id: 'front', label: 'Front', photo: { ...TEE.black.front, placements: [ink('d4-strip-chest', rect(522, 384, 440, 73))] } },
      { id: 'detail', label: 'Detail', detail: { of: 'front', cx: 0.49, cy: 0.28, zoom: 2.4 } },
      { id: 'back', label: 'Back', photo: { ...TEE.black.back, placements: [ink('d3-square', rect(726, 300, 32, 32))] } },
      { id: 'print', label: 'Chest print', flat: k('d4-strip-chest'), bg: DARKBG },
    ],
    blurb: 'Six tiles across the chest, like a contact sheet.',
    description: ['One row of the Platinum Dev grid across the chest: compute unit, load field, molecules, atom, plume, cube. A small square under the collar on the back.'],
    specs: TEE_SPECS('Plain square under the collar, 0.9 in', 'Direct-to-garment, six tiles, 12 × 2 in'),
    printFile: { key: k('d4-strip-chest'), scale: 3.6, label: 'Chest print, PNG 3600 × 601' },
  },
  hoodie({ slug: 'platinum-dev-spine-hoodie', name: 'Platinum Dev Spine Hoodie', line: DEV, credit: CREDIT,
    back: [ink('d4-spine', rect(522, 560, 56, 400)), ink('d4-sleeve', [[846, 664], [900, 672], [883, 915], [829, 907]])], flat: 'd4-spine',
    blurb: 'The grid, down the spine and the sleeve.',
    description: ['Seven tiles run down the spine, four more and the prompt down the left sleeve. Quiet from the front: one square.'],
    backSpec: 'Spine strip, direct-to-garment, 2 × 14 in', frontSpec: 'Plain square, 2.5 in',
    extra: [{ key: k('d4-sleeve'), scale: 5, label: 'Sleeve strip, PNG' }] }),
  tee({ slug: 'platinum-dev-negative-tee', name: 'Platinum Dev Negative Tee', g: TEE.bone, back: 'd4-negative-back', ratio: 1.11, front: teeSquare(TEE.bone), line: DEV, credit: CREDIT,
    blurb: 'The grid as a negative, one ink on bone.', description: NEG_COPY, backSpec: 'Screen printed, one colour, 12 × 13.3 in', frontSpec: 'Plain square, 1.5 in' }),
  tee({ slug: 'platinum-dev-negative-tee-black', name: 'Platinum Dev Negative Tee', g: TEE.black, back: 'd4-negative-back', ratio: 1.11, front: teeDev(TEE.black), line: DEV, credit: CREDIT,
    blurb: 'The negative in light ink on black.', description: NEG_COPY, backSpec: 'Screen printed, one colour, 12 × 13.3 in', frontSpec: 'Small PLATINUM DEV, screen printed' }),
  tee({ slug: 'platinum-dev-halftone-tee', name: 'Platinum Dev Halftone Tee', g: TEE.black, back: 'd4-halftone-back', ratio: 1.11, front: teeSquare(TEE.black), line: DEV, credit: CREDIT,
    blurb: 'The grid in dots, one colour.', description: HALF_COPY, backSpec: 'Screen printed, one colour, 12 × 13.3 in', frontSpec: 'Plain square, 1.5 in' }),
  tee({ slug: 'platinum-dev-halftone-tee-heather', name: 'Platinum Dev Halftone Tee', g: TEE.heather, back: 'd4-halftone-back', ratio: 1.11, front: teeSquare(TEE.heather), line: DEV, credit: CREDIT,
    blurb: 'The halftone, dark on heather.', description: HALF_COPY, backSpec: 'Screen printed, one colour, 12 × 13.3 in', frontSpec: 'Plain square, 1.5 in' }),
  poster('platinum-dev-index-poster', 'Platinum Dev Index Poster', 'd4-index-poster', DEV,
    'All sixteen figures, numbered.', ['The fourteen tiles of the team’s grid and two of ours, each with its figure number and name, at A2.'], CREDIT),
  poster('platinum-dev-macro-poster', 'Platinum Dev Macro Poster', 'd4-macro-poster', DEV, 'Four tiles, on the wall.', MACRO_COPY, CREDIT),
  poster('platinum-dev-64-poster', 'Platinum Dev 64 Poster', 'd4-micro-poster', DEV, 'Sixty-four tiles, on the wall.', ['The eight-by-eight Platinum Dev grid at A2 on matte stock.'], CREDIT),
  {
    slug: 'platinum-dev-stickers', name: 'Platinum Dev Stickers', price: 14, kind: 'stickers', colorway: 'Sixteen die-cut vinyl', sizes: ONE, line: DEV, credit: CREDIT,
    views: [
      { id: 'laptop', label: 'On a lid', photo: { ...LAPTOP, placements: [{ print: k('d4-laptop'), mode: 'sticker', quad: [[470, 300], [1490, 292], [1610, 1225], [610, 1100]], displace: 0 }] } },
      { id: 'sheet', label: 'The set', flat: k('d4-sticker-sheet'), bg: STUDIO },
    ],
    blurb: 'Every figure, as a sticker.',
    description: ['Sixteen square die-cut stickers, one per figure of the Platinum Dev index, each with a white border.'],
    specs: [['Material', 'Matte vinyl, white die-cut border'], ['Size', '2.5 in square']],
    printFile: { key: k('d4-sticker-sheet'), scale: 3, label: 'Sheet, PNG 3000 × 3300' },
    tile: 'sheet',
  },
  {
    slug: 'platinum-square-cap', name: 'Platinum Square Cap', price: 38, kind: 'cap', colorway: 'Black', sizes: ONE, line: DEV,
    views: [
      { id: 'front', label: 'Three-quarter', photo: { ...CAP, placements: [{ print: k('d4-cap-square'), mode: 'embroidery', quad: [[740, 512], [790, 506], [793, 562], [742, 569]], displace: 0.002 }] } },
      { id: 'detail', label: 'Embroidery', detail: { of: 'front', cx: 0.548, cy: 0.385, zoom: 4 } },
      { id: 'print', label: 'Embroidery file', flat: k('d4-cap-square'), bg: '#26262a' },
    ],
    blurb: 'Just the square.',
    description: ['Six-panel, unstructured, low crown. One small filled square embroidered in white on the front panel. Nothing else.'],
    specs: [['Body', 'Washed cotton twill'], ['Front', 'Flat embroidery, the square, 1 in'], ['Back', 'Brass slide buckle']],
    printFile: { key: k('d4-cap-square'), scale: 3, label: 'Embroidery art, PNG 1200 × 1200' },
  },

  // ── collect all 16: one figure per tee ──────────────────────────────────
  ...FIGS.map((f, i): Product => {
    const n = String(i + 1).padStart(2, '0');
    return tee({
      slug: `platinum-dev-fig-${n}`, name: `FIG. ${n} — ${f.name}`, price: 44, g: TEE.black, back: `d4-fig-${n}`, ratio: 1.17, front: teeSquare(TEE.black), line: FIGS16,
      credit: i < 14 ? CREDIT : undefined,
      blurb: f.note,
      description: [`Figure ${i + 1} of sixteen: one tile of the Platinum Dev index, big across the back, with its number and name. Collect all sixteen.`],
      backSpec: 'Direct-to-garment, full colour, 12 × 14 in', frontSpec: 'Plain square, 1.5 in',
    });
  }),

  // ── new concepts ────────────────────────────────────────────────────────
  tee({ slug: 'changelog-tee', name: 'Changelog Tee', g: TEE.black, back: 'd4-changelog-back', ratio: 1.3, front: teeSquare(TEE.black), line: CHANGELOG,
    blurb: 'What shipped, in order.',
    description: ['Twenty-eight real changes from Platinum’s history, dated and tagged, set like a changelog: inference turned on for every org, a breaker that opens on a failure rate, the day the warm pool was deleted.'],
    backSpec: 'Screen printed, two colours, 12 × 15.6 in', frontSpec: 'Plain square, 1.5 in' }),
  tee({ slug: 'changelog-tee-bone', name: 'Changelog Tee', g: TEE.bone, back: 'd4-changelog-back', ratio: 1.3, front: teeSquare(TEE.bone), line: CHANGELOG,
    blurb: 'The changelog, dark on bone.', description: ['The Changelog back in dark ink on bone.'],
    backSpec: 'Screen printed, two colours, 12 × 15.6 in', frontSpec: 'Plain square, 1.5 in' }),
  tee({ slug: 'status-page-tee', name: 'Status Page Tee', g: TEE.black, back: 'd4-status-back', ratio: 1.15, front: teeSquare(TEE.black), line: STATUS,
    blurb: 'All systems operational.',
    description: ['A status page as a back print: ten components, ninety days of bars each, mostly green. The bars are illustrative; the real status lives at api.platinum.dev/status.json.'],
    backSpec: 'Direct-to-garment, full colour, 12 × 13.8 in', frontSpec: 'Plain square, 1.5 in' }),
  tee({ slug: 'model-card-tee', name: 'Model Card Tee', g: TEE.black, back: 'd4-model-back', ratio: 1.25, front: teeSquare(TEE.black), line: MODEL,
    blurb: 'Two models, every number.',
    description: ['The two models Platinum Inference serves, as a spec sheet: DeepSeek V4.1 Flash and GLM 5.3 Flash, with context, output, vision, reasoning, price per million tokens and zero retention.'],
    backSpec: 'Screen printed, two colours, 12 × 15 in', frontSpec: 'Plain square, 1.5 in' }),
  tee({ slug: 'model-card-tee-bone', name: 'Model Card Tee', g: TEE.bone, back: 'd4-model-back', ratio: 1.25, front: teeSquare(TEE.bone), line: MODEL,
    blurb: 'The model card, on bone.', description: ['The Model Card back in dark ink on bone.'],
    backSpec: 'Screen printed, two colours, 12 × 15 in', frontSpec: 'Plain square, 1.5 in' }),
  tee({ slug: 'the-bill-tee', name: 'The Bill Tee', g: TEE.black, back: 'd4-bill-back', ratio: 1.5, front: teeSquare(TEE.black), line: BILL,
    blurb: 'One agent, two hours, sixty-nine cents.',
    description: ['A receipt for one agent’s afternoon at Platinum’s published rates: vCPU-seconds, GiB-seconds, disk hours and DeepSeek tokens, itemised to the fraction of a cent, printed on a paper-white slip.'],
    backSpec: 'Direct-to-garment, full colour, 12 × 18 in', frontSpec: 'Plain square, 1.5 in' }),
  hoodie({ slug: 'kernel-panic-hoodie', name: 'Kernel Panic Hoodie', line: PANIC,
    back: [hoodieBack('d4-panic-back', 1.3)], flat: 'd4-panic-back',
    blurb: 'Booted fine. Then it wanted more.',
    description: ['A sandbox’s console as a back print: Cloud Hypervisor boots it, the agent forks itself a thousand times, hits its spend limit, asks for one more GPU and panics. Then one command stops it, state kept.'],
    backSpec: 'Screen printed, three colours, 12 × 15.6 in', frontSpec: 'Plain square, 2.5 in' }),
  tee({ slug: 'kernel-panic-tee', name: 'Kernel Panic Tee', g: TEE.black, back: 'd4-panic-back', ratio: 1.3, front: teeSquare(TEE.black), line: PANIC,
    blurb: 'The console, on a tee.', description: ['The Kernel Panic console back on a heavyweight black tee.'],
    backSpec: 'Screen printed, three colours, 12 × 15.6 in', frontSpec: 'Plain square, 1.5 in' }),
];
