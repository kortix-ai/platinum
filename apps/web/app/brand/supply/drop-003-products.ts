// PLATINUM Supply, drop 003 "Sixteen Futures": the products. Same shape as
// products.ts; the print keys are registered by drop-003.ts (imported here),
// so every view, mockup and print-file download works through prints.ts.
// Light colourways (bone, heather) use the `-ink` prints and the recoloured
// blanks *-bone-studio / *-heather-studio (derived from the CC0 black blanks,
// see blanks/LICENSES.md). All sold out, like drop 002.

import './drop-003';
import type { Blank, Placement } from './mockup-engine';
import type { PrintKey } from './prints';
import type { Product } from './products';

const k = (s: string) => s as PrintKey;
const B = '/brand/supply/blanks';
const APPAREL = ['XS', 'S', 'M', 'L', 'XL', 'XXL'];
const ONE = ['One size'];
const STUDIO = '#e4e4e1';
const DARKBG = '#1b1b1d';

type Garment = { back: Omit<Blank, 'placements'>; front: Omit<Blank, 'placements'>; ink: '' | '-ink'; colorway: string };
const TEE: Record<'black' | 'bone' | 'heather', Garment> = {
  black: { back: { src: `${B}/tee-back-studio.jpg`, w: 1500, h: 1488 }, front: { src: `${B}/tee-front-studio.jpg`, w: 1500, h: 1488 }, ink: '', colorway: 'Faded Black' },
  bone: { back: { src: `${B}/tee-back-bone-studio.jpg`, w: 1500, h: 1488 }, front: { src: `${B}/tee-front-bone-studio.jpg`, w: 1500, h: 1488 }, ink: '-ink', colorway: 'Bone' },
  heather: { back: { src: `${B}/tee-back-heather-studio.jpg`, w: 1500, h: 1488 }, front: { src: `${B}/tee-front-heather-studio.jpg`, w: 1500, h: 1488 }, ink: '-ink', colorway: 'Heather Grey' },
};
const HOODIE_BACK = { src: `${B}/hoodie-back-studio.jpg`, w: 1100, h: 1467 };
const HOODIE_FRONT = { src: `${B}/hoodie-front-studio.jpg`, w: 1100, h: 1467 };

const rect = (x: number, y: number, w: number, h: number): Placement['quad'] => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
const ink = (print: string, quad: Placement['quad']): Placement => ({ print: k(print), mode: 'ink', quad });
/** A tee back print, 540 wide, at the print's aspect ratio. */
const teeBack = (print: string, ratio: number) => ink(print, rect(472, 262, 540, 540 * ratio));
const teeSquare = (g: Garment) => ink(`d3-square${g.ink}`, rect(900, 362, 54, 54));
const teeCaption = (cap: string, g: Garment) => ink(`d3-cap-${cap}${g.ink}`, rect(820, 360, 210, 42));
const hoodieBack = (print: string, ratio: number) => ink(print, rect(300, 556, 500, 500 * ratio));
const hoodieSquare = ink('d3-square', rect(644, 594, 56, 56));

const TEE_SPECS = (back: string): [string, string][] => [
  ['Body', '240 gsm heavyweight jersey, 100% cotton'],
  ['Wash', 'Garment-dyed, enzyme-washed'],
  ['Back', back],
  ['Fit', 'Boxy, dropped shoulder'],
];
const HOODIE_SPECS = (back: string): [string, string][] => [
  ['Body', '450 gsm brushed-back fleece, 100% cotton'],
  ['Wash', 'Garment-dyed, stone-washed black'],
  ['Back', back],
  ['Fit', 'Boxy, dropped shoulder'],
];
const DROP = { name: 'Sixteen Futures', light: '#8b7bff' };

function tee(o: {
  slug: string; name: string; price?: number; g: Garment; back: string; ratio: number; front: Placement;
  blurb: string; description: string[]; backSpec: string; frontSpec: string;
}): Product {
  const backKey = `${o.back}${o.g.ink}`;
  return {
    slug: o.slug, name: o.name, price: o.price ?? 54, kind: 'tee', colorway: o.g.colorway, sizes: APPAREL, line: DROP,
    views: [
      { id: 'back', label: 'Back', photo: { ...o.g.back, placements: [teeBack(backKey, o.ratio)] } },
      { id: 'front', label: 'Front', photo: { ...o.g.front, placements: [o.front] } },
      { id: 'detail', label: 'Detail', detail: { of: 'back', cx: 0.5, cy: 0.42, zoom: 2.1 } },
      { id: 'print', label: 'Back print', flat: k(backKey), bg: o.g.ink ? '#e2dbcb' : DARKBG },
    ],
    blurb: o.blurb, description: o.description,
    specs: [...TEE_SPECS(o.backSpec), ['Front', o.frontSpec]],
    printFile: { key: k(backKey), scale: 3.6, label: 'Back print, PNG 3600 px wide' },
  };
}

const SIXTEEN_COPY = [
  'Sixteen futures of the AI agent cloud on a four-by-four chart: up is more agents, right is more state. Every tile is a picture and a museum label for a datacenter.',
  'Pictures from our own plates, the team’s homepage renders and NASA photographs of the planet. One plain square on the chest.',
];

const RAW: Product[] = [
  tee({ slug: 'sixteen-futures-tee', name: 'Sixteen Futures Tee', g: TEE.black, back: 'd3-sixteen-back', ratio: 1.04, front: teeSquare(TEE.black),
    blurb: 'Sixteen futures of compute, captioned.', description: SIXTEEN_COPY, backSpec: 'Direct-to-garment, full colour, 12 × 12.5 in', frontSpec: 'Plain square, 1.5 in' }),
  tee({ slug: 'sixteen-futures-tee-bone', name: 'Sixteen Futures Tee', g: TEE.bone, back: 'd3-sixteen-back', ratio: 1.04, front: teeCaption('sixteen', TEE.bone),
    blurb: 'The chart, on bone.', description: SIXTEEN_COPY, backSpec: 'Direct-to-garment, full colour, 12 × 12.5 in', frontSpec: 'Small caption, screen printed' }),
  {
    slug: 'sixteen-futures-hoodie', name: 'Sixteen Futures Hoodie', price: 118, kind: 'hoodie', colorway: 'Washed Black', sizes: APPAREL, line: DROP,
    views: [
      { id: 'back', label: 'Back', photo: { ...HOODIE_BACK, placements: [hoodieBack('d3-sixteen-back', 1.04)] } },
      { id: 'front', label: 'Front', photo: { ...HOODIE_FRONT, placements: [hoodieSquare] } },
      { id: 'print', label: 'Back print', flat: k('d3-sixteen-back'), bg: DARKBG },
    ],
    blurb: 'The sixteen-tile chart across a heavyweight back.', description: SIXTEEN_COPY,
    specs: [...HOODIE_SPECS('Direct-to-garment, full colour, 12 × 12.5 in'), ['Front', 'Plain square, 2.5 in']],
    printFile: { key: k('d3-sixteen-back'), scale: 3.6, label: 'Back print, PNG 3600 px wide' },
  },
  {
    slug: 'agent-lab-hoodie', name: 'Agent Lab Hoodie', price: 138, kind: 'hoodie', colorway: 'Washed Black', sizes: APPAREL, line: DROP,
    views: [
      { id: 'back', label: 'Back', photo: { ...HOODIE_BACK, placements: [
        hoodieBack('d3-lab-back', 1.25),
        ink('d3-lab-hood', [[488, 150], [538, 150], [538, 540], [488, 540]]),
        { print: k('d3-lab-patch'), mode: 'ink', quad: rect(566, 196, 74, 89) },
        ink('d3-lab-sleeve', [[846, 664], [900, 672], [866, 1056], [812, 1048]]),
      ] } },
      { id: 'front', label: 'Front', photo: { ...HOODIE_FRONT, placements: [hoodieSquare] } },
      { id: 'detail', label: 'Hood', detail: { of: 'back', cx: 0.5, cy: 0.22, zoom: 2.2 } },
      { id: 'print', label: 'Back print', flat: k('d3-lab-back'), bg: DARKBG },
    ],
    blurb: 'A research notebook, worn on the back.',
    description: [
      'The back is a lab notebook for agents: the planet at night, agents in a hierarchy, a swarm of sandboxes on one volume, the attention formula, a strip of the compute underneath and short notes on snapshot, fork and shared state.',
      'Amdahl’s law runs up the hood, a phosphor patch carries the platinum unit cell, and three plates run down one sleeve. One plain square on the chest.',
    ],
    specs: [...HOODIE_SPECS('Direct-to-garment, full colour, 12 × 15 in'), ['Hood', 'Amdahl’s law and a phosphor patch, screen printed'], ['Sleeve', 'Three plates, direct-to-garment'], ['Front', 'Plain square, 2.5 in']],
    printFile: { key: k('d3-lab-back'), scale: 3.6, label: 'Back print, PNG 3600 × 4500' },
    extraFiles: [
      { key: k('d3-lab-hood'), scale: 5, label: 'Hood formula, PNG' },
      { key: k('d3-lab-patch'), scale: 6, label: 'Hood patch, PNG' },
      { key: k('d3-lab-sleeve'), scale: 5, label: 'Sleeve strip, PNG' },
    ],
  },
  tee({ slug: 'fork-bomb-tee', name: 'Fork Bomb Tee', g: TEE.black, back: 'd3-fork-back', ratio: 1.5, front: teeCaption('fork', TEE.black),
    blurb: 'One snapshot, 1,024 sandboxes, one planet.',
    description: [
      'A snapshot at the top forks down six levels into 1,024 sandboxes; together their thumbnails make up a photograph of the planet. A few lineages light up in violet.',
      'The two commands that do it are printed underneath.',
    ],
    backSpec: 'Direct-to-garment, full colour, 12 × 18 in', frontSpec: 'fork() caption, screen printed' }),
  tee({ slug: 'fork-bomb-tee-heather', name: 'Fork Bomb Tee', g: TEE.heather, back: 'd3-fork-back', ratio: 1.5, front: teeSquare(TEE.heather),
    blurb: 'The fork tree, on heather grey.',
    description: ['The Fork Bomb back in dark ink on heather grey, the planet mosaic in full colour.'],
    backSpec: 'Direct-to-garment, full colour, 12 × 18 in', frontSpec: 'Plain square, 1.5 in' }),
  {
    slug: 'specimen-sheet-hoodie', name: 'Specimen Sheet Hoodie', price: 128, kind: 'hoodie', colorway: 'Washed Black', sizes: APPAREL, line: DROP,
    views: [
      { id: 'back', label: 'Back', photo: { ...HOODIE_BACK, placements: [
        hoodieBack('d3-specimen-back', 1.25),
        ink('d3-specimen-sleeve', [[850, 650], [894, 658], [862, 1090], [818, 1082]]),
      ] } },
      { id: 'front', label: 'Front', photo: { ...HOODIE_FRONT, placements: [hoodieSquare] } },
      { id: 'print', label: 'Back print', flat: k('d3-specimen-back'), bg: DARKBG },
    ],
    blurb: 'From the datacenter down to one atom.',
    description: [
      'Six rungs of scale on the back, each a plate, a number and a line: datacenter, node, package, die, transistor, and one platinum atom. The six scales run down the left sleeve.',
    ],
    specs: [...HOODIE_SPECS('Direct-to-garment, full colour, 12 × 15 in'), ['Sleeve', 'Scale readouts, screen printed'], ['Front', 'Plain square, 2.5 in']],
    printFile: { key: k('d3-specimen-back'), scale: 3.6, label: 'Back print, PNG 3600 × 4500' },
    extraFiles: [{ key: k('d3-specimen-sleeve'), scale: 5, label: 'Sleeve print, PNG' }],
  },
  tee({ slug: 'specimen-sheet-tee-bone', name: 'Specimen Sheet Tee', g: TEE.bone, back: 'd3-specimen-back', ratio: 1.25, front: teeSquare(TEE.bone),
    blurb: 'The scale ladder, on bone.',
    description: ['The Specimen Sheet back in dark ink on bone: six rungs from the datacenter to one platinum atom.'],
    backSpec: 'Direct-to-garment, full colour, 12 × 15 in', frontSpec: 'Plain square, 1.5 in' }),
  tee({ slug: 'zero-retention-tee', name: 'Zero Retention Tee', g: TEE.black, back: 'd3-zero-back', ratio: 1.2, front: teeCaption('zero', TEE.black),
    blurb: 'A log, redacted. What survives is the promise.',
    description: [
      'Thirteen lines of prompts and outputs, struck through line by line. The words the bars leave read top to bottom: nothing you send is stored and nothing it says is ever trained on.',
      'Platinum Inference serves DeepSeek and GLM with zero data retention.',
    ],
    backSpec: 'Screen printed, two colours, 12 × 14.4 in', frontSpec: 'Caption, screen printed' }),
  tee({ slug: 'zero-retention-tee-bone', name: 'Zero Retention Tee', g: TEE.bone, back: 'd3-zero-back', ratio: 1.2, front: teeSquare(TEE.bone),
    blurb: 'The redacted log, black bars on bone.',
    description: ['The Zero Retention back in black on bone: the redaction bars as a marker would leave them.'],
    backSpec: 'Screen printed, two colours, 12 × 14.4 in', frontSpec: 'Plain square, 1.5 in' }),
  tee({ slug: 'lifecycle-tour-tee', name: 'Lifecycle World Tour Tee', g: TEE.black, back: 'd3-tour-back', ratio: 1.25, front: teeCaption('tour', TEE.black),
    blurb: 'A bootleg tour tee for one sandbox.',
    description: [
      'Every date is a stage of a sandbox’s life: create, run, pause, resume, snapshot, fork, commit, pull, stop and the farewell show. The planet, half-toned, in a violet ring.',
    ],
    backSpec: 'Screen printed, three colours, 12 × 15 in', frontSpec: 'World Tour caption, screen printed' }),
  tee({ slug: 'lifecycle-tour-tee-heather', name: 'Lifecycle World Tour Tee', g: TEE.heather, back: 'd3-tour-back', ratio: 1.25, front: teeSquare(TEE.heather),
    blurb: 'The tour tee, on heather grey.',
    description: ['The Lifecycle World Tour back in dark ink on heather grey.'],
    backSpec: 'Screen printed, three colours, 12 × 15 in', frontSpec: 'Plain square, 1.5 in' }),
  {
    slug: 'sixteen-futures-poster', name: 'Sixteen Futures Poster', price: 30, kind: 'poster', colorway: 'A2, matte', sizes: ONE, line: DROP,
    views: [
      { id: 'poster', label: 'Poster', flat: k('d3-sixteen-poster'), bg: STUDIO },
      { id: 'detail', label: 'Detail', detail: { of: 'poster', cx: 0.5, cy: 0.4, zoom: 2.2 } },
    ],
    blurb: 'The chart, for the wall.',
    description: ['The sixteen futures at A2 on heavy matte stock, with a short title block.'],
    specs: [['Size', 'A2, 420 × 594 mm'], ['Paper', '200 gsm matte'], ['Print', 'Giclée, full colour']],
    printFile: { key: k('d3-sixteen-poster'), scale: 4.96, label: 'Poster, PNG 4960 × 7014' },
  },
];

// Each piece belongs to its concept, not to a drop.
const CONCEPT: [string, string, string][] = [
  ['sixteen-futures', 'Sixteen Futures', '#8b7bff'], ['agent-lab', 'Agent Lab', '#4dff9a'], ['fork-bomb', 'Fork Bomb', '#8b7bff'],
  ['specimen-sheet', 'Specimen Sheet', '#3d6bff'], ['zero-retention', 'Zero Retention', '#ff5b35'], ['lifecycle-tour', 'Lifecycle World Tour', '#8b7bff'],
];
export const DROP_003: Product[] = RAW.map((p) => {
  const c = CONCEPT.find(([pre]) => p.slug.startsWith(pre));
  return c ? { ...p, line: { name: c[1], light: c[2] } } : p;
});
