// The product pictures' clock and geometry, shared by the DOM windows and the 3D pieces so they never drift apart.
// Each picture is a loop: `at` lists when every step starts, `total` is the loop length and `still` the moment shown
// under prefers-reduced-motion, without JS and before the picture first enters the screen.

export type Beats = { at: number[]; total: number; still: number };

export const BEATS = {
  // type three commands · fork leaves · three copies boot one by one · hold
  sandboxes: { at: [0, 1.0, 2.2, 3.4, 4.6, 5.6, 6.6, 7.7, 8.4, 9.1], total: 15, still: 12 },
  // each agent writes in turn: the packet leaves at one beat and its commit lands at the next
  volumes: { at: [0, 1.6, 3.8, 5.4, 7.6, 9.2], total: 12, still: 11 },
  // agent opens Invoices · picks a row · downloads · you take over · approve · hand back
  browsers: { at: [0, 1.4, 2.6, 4.2, 5.2, 7.0, 8.2, 9.8, 10.8, 12.6], total: 14.5, still: 5 },
  // the two running jobs finish, one after the other, and a fresh job takes the freed sandbox
  runners: { at: [0, 3.2, 4.2, 7.4, 8.4], total: 12, still: 2 },
  // one request per model, in turn
  'ai-gateway': { at: [0, 1.3, 2.7, 4, 5.3, 6.7, 8, 9.3, 10.7], total: 12, still: 2.2 },
} satisfies Record<string, Beats>;

export type ArtId = keyof typeof BEATS;

export const stepAt = (b: Beats, t: number) => {
  let s = 0;
  for (let i = 0; i < b.at.length; i++) if (t >= b.at[i]) s = i;
  return s;
};

// ── projection ───────────────────────────────────────────────────────────
// True isometric. A picture is laid out in units of a 720-wide canvas; one voxel is VOX units. The camera in
// engine.ts uses the same numbers, so a DOM label placed at a picture coordinate sits exactly on its 3D piece.
export const VOX = 6;
export const ELEV = Math.atan(1 / Math.SQRT2);
const R = Math.SQRT1_2;

/** The ground point (world x, z) under a picture coordinate, measured from the canvas centre `c`. */
export function ground(px: number, py: number, c: readonly [number, number]): [number, number] {
  const a = (px - c[0]) / (VOX * R);
  const b = (py - c[1]) / (VOX * R * Math.sin(ELEV));
  return [(a + b) / 2, (b - a) / 2];
}

/** Where each piece stands, in picture units. The windows' own boxes are in art.css. */
export const SPOTS = {
  sandboxes: { size: [720, 420], parent: [428, 312], copies: [[540, 110], [648, 192], [590, 340]] },
  volumes: { size: [720, 400], drive: [222, 262], agents: [[72, 158], [72, 316], [356, 116]], bucket: [470, 344] },
  browsers: { size: [720, 430], robot: [618, 398] },
  runners: { size: [720, 450], pods: [[96, 352], [228, 352], [360, 352], [492, 352], [624, 352]] },
  'ai-gateway': { size: [720, 400], callers: [[92, 142], [92, 292]], gate: [298, 232], models: [[494, 92], [494, 222], [494, 352]] },
} as const;
