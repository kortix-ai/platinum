// The voxel pieces. A piece is a list of filled boxes on an integer grid, standing on y = 0 and centred on x/z.
// `g` cells glow in the violet accent (engine.ts draws them unlit); `v` is
// the same violet as a solid, lit surface; everything else is lit platinum in one of the tones.

export type Tone = 'hi' | 'mid' | 'low' | 'ink' | 'v' | 'g' | 'w';
/** `o` (0..1) gives a cell its own turn when the piece is built: it pops up in place instead of dropping in. */
export type Voxel = { x: number; y: number; z: number; c: Tone; o?: number };

class Grid {
  private m = new Map<string, Voxel>();
  /** fill [x0, x1) × [y0, y1) × [z0, z1) */
  box(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, c: Tone) {
    for (let x = x0; x < x1; x++) for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) this.set(x, y, z, c);
    return this;
  }
  set(x: number, y: number, z: number, c: Tone) { this.m.set(`${x},${y},${z}`, { x, y, z, c }); return this; }
  cut(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number) {
    for (let x = x0; x < x1; x++) for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) this.m.delete(`${x},${y},${z}`);
    return this;
  }
  /** a disc of radius r, y0..y1; `inner` leaves a hole */
  disc(r: number, y0: number, y1: number, c: Tone, inner = 0) {
    const n = Math.ceil(r);
    for (let x = -n; x <= n; x++) for (let z = -n; z <= n; z++) {
      const d = Math.hypot(x, z);
      if (d <= r && d >= inner) for (let y = y0; y < y1; y++) this.set(x, y, z, c);
    }
    return this;
  }
  /** centred, and without the cells no camera angle here can see */
  done(): Voxel[] {
    const v = [...this.m.values()];
    const mid = (k: 'x' | 'z') => (Math.min(...v.map((c) => c[k])) + Math.max(...v.map((c) => c[k]))) / 2;
    const mx = mid('x'), mz = mid('z');
    const has = (x: number, y: number, z: number) => this.m.has(`${x},${y},${z}`);
    return v
      .filter((c) => !(has(c.x + 1, c.y, c.z) && has(c.x, c.y + 1, c.z) && has(c.x, c.y, c.z + 1)))
      .map((c) => ({ ...c, x: c.x - mx, y: c.y + 0.5, z: c.z - mz }));
  }
}

/** An agent's computer: a monitor on a foot, with a keyboard in front. */
export function computer(lines = true): Voxel[] {
  const g = new Grid();
  g.box(0, 0, 5, 13, 1, 10, 'mid');                                        // keyboard
  for (let x = 1; x < 12; x++) for (let z = 6; z < 9; z++) g.set(x, 1, z, (x + z) % 2 ? 'hi' : 'mid');
  g.box(4, 1, 7, 9, 2, 9, 'hi');
  g.box(3, 0, 0, 10, 1, 4, 'low').box(5, 1, 1, 8, 3, 3, 'low');            // foot
  g.box(0, 3, 0, 13, 13, 4, 'hi').box(2, 4, -2, 11, 11, 0, 'mid');         // shell and its back
  g.box(1, 5, 3, 12, 12, 4, 'ink');                                        // screen
  g.set(11, 3, 3, 'g');                                                    // power light
  const v = g.done();
  return lines ? [...v, ...code(0)] : v;
}
// what each computer writes: per row, runs of [from, to, tone]
const CODE: [number, number, Tone][][][] = [
  [[[2, 6, 'g'], [7, 9, 'w']], [[2, 9, 'w']], [[2, 4, 'g'], [5, 10, 'w']]],
  [[[2, 6, 'g'], [7, 9, 'w']], [[3, 6, 'w'], [7, 11, 'g']], [[3, 8, 'w']]],
  [[[2, 6, 'g'], [7, 9, 'w']], [[2, 5, 'g']], [[2, 11, 'w']]],
  [[[2, 6, 'g'], [7, 9, 'w']], [[4, 11, 'w']], [[4, 7, 'g'], [8, 10, 'w']]],
];
/** The glowing lines on a computer's screen, in typing order. */
export function code(n: number): Voxel[] {
  const v = CODE[n].flatMap((row, r) => row.flatMap(([a, b, c]) => Array.from({ length: b - a }, (_, i) => ({ x: a + i - 6, y: 10.5 - r * 2, z: -0.38, c }))));
  return v.map((c, i) => ({ ...c, o: i / v.length }));
}

export const DISKS = 4;
/** One platter of the shared drive. */
export const platter = (): Voxel[] =>
  new Grid().disc(7.3, 0, 3, 'hi').disc(7.3, 0, 1, 'mid').done();
/** The seam under a platter: lit when a write lands. */
export const seam = (): Voxel[] => new Grid().disc(6.9, 0, 1, 'g', 5.4).done();
export const driveCap = (): Voxel[] => new Grid().disc(5, 0, 1, 'mid', 3.6).disc(1.5, 0, 1, 'g').done();
export const driveFoot = (): Voxel[] => new Grid().disc(8.3, 0, 1, 'low').done();

/** The agent itself, for the browser it drives. Its eyes are a separate piece so they can blink. */
export function robot(): Voxel[] {
  const g = new Grid();
  g.box(1, 0, 1, 3, 2, 4, 'low').box(5, 0, 1, 7, 2, 4, 'low');             // feet
  g.box(1, 2, 1, 7, 7, 4, 'mid').box(3, 4, 3, 5, 5, 4, 'g');               // body, chest light
  g.box(-1, 3, 1, 0, 6, 3, 'low').box(8, 3, 1, 9, 6, 3, 'low');            // arms
  g.box(-1, 7, -1, 9, 14, 5, 'hi').box(0, 8, 4, 8, 13, 5, 'ink');          // head and face
  g.box(9, 9, 1, 10, 12, 3, 'mid').box(-2, 9, 1, -1, 12, 3, 'mid');        // ears
  g.box(4, 14, 2, 5, 16, 3, 'low').box(4, 16, 2, 5, 17, 3, 'g');           // antenna
  return g.done();
}
export const eyes = (): Voxel[] => new Grid().box(0, 0, 0, 1, 2, 1, 'g').box(4, 0, 0, 5, 2, 1, 'g').done();

/** A runner's sandbox: a ribbed container, built and removed cell by cell. */
export function container(): Voxel[] {
  const g = new Grid();
  g.box(0, 0, 0, 12, 7, 7, 'mid');
  for (let x = 0; x < 12; x += 2) g.box(x, 1, 6, x + 1, 6, 7, 'hi');
  g.box(0, 6, 0, 12, 7, 7, 'hi').box(0, 0, 0, 12, 1, 7, 'low');
  g.box(11, 1, 1, 12, 6, 6, 'low').box(11, 2, 3, 12, 5, 4, 'hi');
  g.box(1, 6, 2, 11, 7, 5, 'ink');                                         // roof display
  return g.done();
}
/** The job's progress, filling up on the container's roof. */
export const progress = (): Voxel[] => Array.from({ length: 8 }, (_, i) => ({ x: i - 3.5, y: 6.65, z: 0, c: 'g' as const, o: i / 8 }));
/** The slot a container stands in. */
export function pad(): Voxel[] {
  return new Grid().box(0, 0, 0, 16, 1, 11, 'low').cut(1, 0, 1, 15, 1, 10).box(1, 0, 1, 15, 1, 10, 'ink').done();
}

/** The gateway: one portal every request passes. */
export function gate(): Voxel[] {
  const g = new Grid();
  g.box(-1, 0, -1, 7, 1, 16, 'low');
  g.box(0, 1, 0, 6, 17, 4, 'hi').box(0, 1, 11, 6, 17, 15, 'hi').box(0, 14, 0, 6, 18, 15, 'hi');
  g.box(5, 2, 1, 6, 13, 2, 'mid').box(5, 2, 13, 6, 13, 14, 'mid');
  g.box(1, 18, 2, 5, 19, 13, 'mid');
  for (let z = 4; z < 11; z += 2) g.set(5, 16, z, 'g');
  g.box(2, 3, 15, 4, 12, 15, 'low');
  return g.done();
}
export const veil = (): Voxel[] => new Grid().box(0, 0, 0, 1, 13, 7, 'g').done();

/** A model server: three blades, the light on the front says who is answering. */
export function blades(): Voxel[] {
  const g = new Grid();
  for (let i = 0; i < 3; i++) {
    g.box(0, i * 3, 0, 9, i * 3 + 2, 9, 'hi').box(0, i * 3 + 2, 0, 9, i * 3 + 3, 9, 'low');
    for (let x = 1; x < 6; x += 2) g.set(x, i * 3, 8, 'ink');
  }
  g.box(1, 9, 1, 8, 10, 8, 'mid');
  return g.done();
}
export const bladeLights = (): Voxel[] =>
  new Grid().box(0, 0, 0, 2, 1, 1, 'g').box(0, 3, 0, 2, 4, 1, 'g').box(0, 6, 0, 2, 7, 1, 'g').done();

/** The browser: a slab with a title bar and a dark page. Everything on the page is a separate piece. */
export function web(w: number, h: number, d: number): Voxel[] {
  const g = new Grid();
  g.box(0, 0, 0, w, h, d, 'mid').box(0, h - 3, 0, w, h, d, 'hi').box(1, 1, d - 1, w - 1, h - 3, d, 'ink');
  g.box(9, h - 2, d - 1, w - 2, h - 1, d, 'ink');
  g.set(2, h - 2, d - 1, 'g').set(4, h - 2, d - 1, 'low').set(6, h - 2, d - 1, 'low');
  return g.done();
}
/** A flat w × h block of cells standing upright; `along` counts them up or across as it is built. */
export function slab(w: number, h: number, c: Tone, along?: 'x' | 'y'): Voxel[] {
  const v: Voxel[] = [];
  for (let x = 0; x < w; x++) for (let y = 0; y < h; y++) v.push({ x: x + 0.5, y: y + 0.5, z: 0, c, ...(along && { o: along === 'x' ? x / w : y / h }) });
  return v;
}

/** A model: a block with a dark top for its logo and a light all round. */
export const block = (): Voxel[] => new Grid().box(0, 0, 0, 11, 7, 11, 'hi').box(0, 0, 0, 11, 2, 11, 'mid').box(1, 6, 1, 10, 7, 10, 'ink').done();
export const blockLight = (): Voxel[] => new Grid().box(0, 0, 0, 11, 1, 11, 'g').done();
