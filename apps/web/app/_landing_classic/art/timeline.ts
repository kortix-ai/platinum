// The product pictures' clock and geometry, shared by the 3D pieces and the few DOM parts on top (the browser's cursors,
// the gateway's logos) so they never drift apart. Each picture is a loop: `at` lists when every step starts, `total` is
// the loop length and `still` the moment shown under prefers-reduced-motion and before the picture enters the screen.

export type Beats = { at: number[]; total: number; still: number };

export const BEATS = {
  // type · fork: the copies slide out · each writes something else · they go
  sandboxes: { at: [0, 3.6, 5, 11], total: 12, still: 9 },
  // one round per agent: it throws a file in, the others get it
  volumes: { at: [0, 3.2, 6.4, 9.6], total: 12.8, still: 2.25 },
  // agent: to the menu · press · to the card · press | you: to the button · press · leave
  browsers: { at: [0, 1.3, 2.5, 3.9, 5.1, 6.3, 7.7, 9.3], total: 12, still: 7.4 },
  runners: { at: [0], total: 12, still: 5 },
  // one request per model, in turn
  'ai-gateway': { at: [0, 2.4, 4.8], total: 7.2, still: 1.1 },
} satisfies Record<string, Beats>;

export type ArtId = keyof typeof BEATS;

export const stepAt = (b: Beats, t: number) => {
  let s = 0;
  for (let i = 0; i < b.at.length; i++) if (t >= b.at[i]) s = i;
  return s;
};

// ── projection ───────────────────────────────────────────────────────────
// True isometric. A picture is laid out in units of a 720-wide canvas; one voxel is VOX units. The world's origin sits
// at the picture's `origin`, and the camera in engine.ts uses the same numbers as `project`.
export const VOX = 6;
export const ELEV = Math.atan(1 / Math.SQRT2);
const R = Math.SQRT1_2;

export const STAGES: Record<ArtId, { size: [number, number]; origin: [number, number] }> = {
  sandboxes: { size: [720, 400], origin: [360, 246] },
  volumes: { size: [720, 400], origin: [360, 262] },
  browsers: { size: [720, 440], origin: [352, 318] },
  runners: { size: [720, 400], origin: [360, 222] },
  'ai-gateway': { size: [720, 420], origin: [352, 244] },
};

/** The ground point (world x, z) under a picture coordinate, measured from the origin `c`. */
export function ground(px: number, py: number, c: readonly [number, number]): [number, number] {
  const a = (px - c[0]) / (VOX * R);
  const b = (py - c[1]) / (VOX * R * Math.sin(ELEV));
  return [(a + b) / 2, (b - a) / 2];
}

/** Where a world point lands in the picture. */
export function project(id: ArtId, x: number, y: number, z: number): [number, number] {
  const [ox, oy] = STAGES[id].origin;
  return [ox + (x - z) * VOX * R, oy + (x + z) * VOX * R * Math.sin(ELEV) - y * VOX * Math.cos(ELEV)];
}

// ── the browser ──────────────────────────────────────────────────────────
/** The voxel browser: its cells, how large one is, and how far it turns towards the viewer. */
export const WEB = { w: 34, h: 19, d: 3, scale: 2.3, turn: 0.36 };
/** The picture point over cell (u, v) of the browser's front, counted from its bottom left. */
export function onScreen(u: number, v: number) {
  const x = (u - WEB.w / 2) * WEB.scale, z = (WEB.d / 2) * WEB.scale;
  const c = Math.cos(WEB.turn), s = Math.sin(WEB.turn);
  return project('browsers', x * c + z * s, v * WEB.scale, z * c - x * s);
}

// ── the gateway ──────────────────────────────────────────────────────────
/** The three model blocks, and how tall and wide each is, in world units. */
export const MODELS: { x: number; z: number }[] = [{ x: 32, z: 20 }, { x: 32, z: 0 }, { x: 32, z: -20 }];
export const MODEL_TOP = 9;
