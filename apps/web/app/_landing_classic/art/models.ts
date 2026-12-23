// The pieces: each is a handful of big plain blocks, standing on y = 0. Two light greys, a dark one and a near-black;
// `v` and `g` (unlit) are the violet accent, kept for the one thing in a picture that is live.

export type Tone = 'hi' | 'mid' | 'low' | 'ink' | 'v' | 'g' | 'w';
export type Block = {
  /** centre on the ground plane, and the bottom */
  x: number; y: number; z: number;
  w: number; h: number; d: number;
  c: Tone;
  /** a disc of this radius instead of a box */
  r?: number;
  /** grows along this axis as the piece is built, from `from` for `len` of the build (0..1) */
  grow?: 'x' | 'y'; from?: number; len?: number;
};

const box = (x: number, y: number, z: number, w: number, h: number, d: number, c: Tone): Block => ({ x, y, z, w, h, d, c });
const disc = (y: number, r: number, h: number, c: Tone): Block => ({ x: 0, y, z: 0, w: r * 2, h, d: r * 2, c, r });

export const cube = (size: number): Block[] => [box(0, -size / 2, 0, size, size, size, 'v')];

/** An agent's computer: a screen on a foot. */
export const computer = (): Block[] => [
  box(0, 0, -0.5, 10, 1.4, 8, 'mid'), box(0, 1.2, -1, 3, 4, 2.4, 'low'),
  box(0, 4.5, 0, 22, 16, 4.5, 'hi'), box(0, 6.3, 2, 18.6, 12.4, 0.7, 'ink'),
];
const CODE: [number, number][][] = [[[0, 8], [0, 13], [0, 6]], [[0, 8], [2, 10], [2, 6]], [[0, 8], [2, 7], [0, 12]], [[0, 8], [0, 5], [2, 11]]];
/** What is on its screen: three lines, typed one after the other; the last one is the live one. */
export const code = (n: number): Block[] => CODE[n].map(([a, len], i) => ({
  ...box(-7 + a + len / 2, 14.8 - i * 3.1, 2.35, len, 1.3, 0.2, i === 2 ? 'g' : 'w'), grow: 'x', from: i * 0.34, len: 0.3,
}));

/** An agent: a cube with a face. The eyes are their own piece so they can blink. */
export const agent = (): Block[] => [box(0, 0, 0, 10, 9.4, 9, 'hi'), box(0, 2.6, 4.3, 7.8, 5, 0.6, 'ink')];
export const eyes = (): Block[] => [box(-1.8, -1.1, 0, 1.2, 2.2, 0.2, 'w'), box(1.8, -1.1, 0, 1.2, 2.2, 0.2, 'w')];

/** The drive is three of these. */
export const DISK = 6.4;
export const disk = (): Block[] => [disc(0, 12, DISK, 'hi')];
export const slot = (): Block[] => [disc(0, 4.2, 0.3, 'ink')];

/** One job's sandbox, and the bar on its lid. */
export const crate = (): Block[] => [box(0, 0, 0, 19, 10, 12, 'hi'), box(0, 9.7, 0, 14.6, 0.6, 3.4, 'ink')];
export const bar = (): Block[] => [{ ...box(0, 10.25, 0, 13, 0.3, 1.8, 'g'), grow: 'x', from: 0, len: 1 }];

/** The gateway: two posts and a beam. */
export const posts = (): Block[] => [box(0, 0, -8.6, 8, 19, 5.4, 'hi'), box(0, 0, 8.6, 8, 19, 5.4, 'hi')];
export const beam = (): Block[] => [box(0, 0, 0, 8, 5.4, 22.6, 'hi')];
/** A model: a block with a dark top for its logo. */
export const MODEL = 8;
export const model = (): Block[] => [box(0, 0, 0, 15, MODEL, 15, 'hi')];
export const modelTop = (): Block[] => [box(0, MODEL - 0.3, 0, 12, 0.5, 12, 'ink')];

/** Three machines in a stack. */
export const machines = (): Block[] => [0, 1, 2].flatMap((i) => [box(0, i * 5.6, 0, 16, 5, 16, 'hi'), box(-4.5, i * 5.6 + 1.9, 8, 3, 1.2, 0.3, i === 2 ? 'g' : 'low')]);

/** The browser: a slab with a dark page. What is on the page are separate pieces. */
export const web = (w: number, h: number, d: number): Block[] => [
  box(0, 0, 0, w, h, d, 'hi'), box(0, 2.4, d / 2 - 0.2, w - 5, h - 10, 0.6, 'ink'),
  ...[0, 1, 2].map((i) => box(-w / 2 + 5 + i * 3.6, h - 5, d / 2, 2, 2, 0.4, i ? 'mid' : 'low')),
];
/** Something on the page: `w` × `h`, its bottom left at the piece's own origin. */
export const tile = (w: number, h: number, c: Tone, grow?: 'y'): Block[] => [{ ...box(w / 2, 0, 0, w, h, 1.4, c), grow, from: 0, len: 1 }];
