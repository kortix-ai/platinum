// The journey's six bands as data: the scale each one reads, its line, and the scenes that draw it. One source
// for the landing (scale-hud.tsx, journey-quote.tsx) and for /design-system's 3D section, so the page can only
// state what the landing shows. No three.js here and no 'use client': the server page imports it as data.
//
// p is the master scroll progress, 0..1 over the whole journey; band i covers [i/6, (i+1)/6).

/** log10(metres) at each band edge: 7 points, 6 bands, ~1 m down to the Planck length. */
export const ANCHORS = [0, -1, -9, -10.1, -18, -34.79, -34.79];

/** One line per band; the last band has two (foam, then the cube resolve at f ≈ 0.55). */
export const LINES = [
  'Isolation, by design.',            // 1 · orbital platform
  'Spawned in milliseconds.',         // 2 · ion drive (acceleration)
  'Platinum, the catalyst.',          // 3 · catalyst lattice
  'Atomicity, guaranteed.',           // 4 · atomic lattice (CS term)
  'Contained at the boundary.',       // 5 · quark confinement (KVM = boundary)
  'Nothing left to divide.',          // 6a · Planck foam
  'Element 78. Doesn\u2019t react.',   // 6b · the Planck square becomes the Pt tile (end)
];

function band(p: number) {
  const seg = Math.min(p, 0.999999) * 6;
  const i = Math.min(5, Math.floor(seg));
  return { i, f: seg - i };
}

const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** The violet field's opacity at p: it clears over the atomic band, so the atoms sit on black. */
export function fieldOpacity(p: number): number {
  return 1 - smoothstep(0.45, 0.52, p) * (1 - smoothstep(0.64, 0.71, p));
}

/** Which of LINES the landing shows at p. */
export function lineAt(p: number): number {
  const { i, f } = band(p);
  return i < 5 ? i : f < 0.55 ? 5 : 6;
}

/** The scale readout at p: piecewise log interpolation between the band anchors, as mantissa × 10^exp metres. */
export function scaleAt(p: number): { mant: string; exp: number } {
  const { i, f } = band(p);
  const metres = Math.pow(10, ANCHORS[i] + (ANCHORS[i + 1] - ANCHORS[i]) * f);
  const exp = Math.floor(Math.log10(metres));
  return { mant: (metres / Math.pow(10, exp)).toFixed(1), exp };
}

/** The five scene classes. The satellite is one scene drawn across the first two bands (platform, ion drive). */
export type SceneKey = 'satellite' | 'molecular' | 'atomic' | 'quark' | 'planck';

export const SCENES: { key: SceneKey; name: string; bands: [number, number] }[] = [
  { key: 'satellite', name: 'Satellite', bands: [0, 1] },
  { key: 'molecular', name: 'Catalyst lattice', bands: [2, 2] },
  { key: 'atomic', name: 'Atomic lattice', bands: [3, 3] },
  { key: 'quark', name: 'Quark confinement', bands: [4, 4] },
  { key: 'planck', name: 'Planck foam', bands: [5, 5] },
];

/** Master progress for a point s (0..1) through one scene's own bands. */
export function sceneProgress(key: SceneKey, s: number): number {
  const [a, b] = SCENES.find((x) => x.key === key)!.bands;
  return (a + Math.min(1, Math.max(0, s)) * (b - a + 1)) / 6;
}

/**
 * The 3D stills /design-system shows and offers (scripts/build-brand-3d.mjs renders them through the same code
 * as the live viewer): one per line of the journey, each at the point s of its scene where the landing reads
 * that line, and the sign-in launch tower (its s is the engine throttle, 0 idle to 1 full).
 */
export const STILLS: { id: string; scene: SceneKey | 'launch'; s: number; name: string }[] = [
  { id: 'platform', scene: 'satellite', s: 0.45, name: 'Orbital platform' },
  { id: 'ion-drive', scene: 'satellite', s: 0.72, name: 'Ion drive' },
  { id: 'lattice', scene: 'molecular', s: 0.5, name: 'Catalyst lattice' },
  { id: 'atom', scene: 'atomic', s: 0.5, name: 'Atomic lattice' },
  { id: 'quark', scene: 'quark', s: 0.5, name: 'Quark confinement' },
  { id: 'foam', scene: 'planck', s: 0.3, name: 'Planck foam' },
  { id: 'cube', scene: 'planck', s: 0.92, name: 'Planck cube' },
  { id: 'launch', scene: 'launch', s: 0.35, name: 'Launch tower' },
];
