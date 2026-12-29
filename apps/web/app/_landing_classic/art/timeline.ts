// The product pictures' clock and geometry, shared by the 3D pieces and the browser's cursors on top, so they
// never drift apart. Each picture is a loop: `at` lists when every step starts, `total` is
// the loop length and `still` the moment shown under prefers-reduced-motion and before the picture enters the screen.

export type Beats = { at: number[]; total: number; still: number };

export const BEATS = {
  // type · fork: the copies slide out · each writes something else · they go back in
  sandboxes: { at: [0, 2.6, 3.9, 8.2], total: 9.6, still: 7.4 },
  // one round per agent: it throws a file in, the others get it
  volumes: { at: [0, 2.6, 5.2, 7.8], total: 10.4, still: 2.05 },
  // agent: to the menu · press · to the card · press | you: to the button · press · leave
  browsers: { at: [0, 1.1, 2.2, 3.4, 4.5, 5.6, 6.9, 8.3], total: 10.4, still: 6.6 },
  // every beat the jobs move up one place
  runners: { at: [0, 2, 4], total: 6, still: 1.7 },
  // one request per model, in turn
  'ai-gateway': { at: [0, 1.6, 3.2], total: 4.8, still: 1.9 },
} satisfies Record<string, Beats>;

export type ArtId = keyof typeof BEATS;

export const stepAt = (b: Beats, t: number) => {
  let s = 0;
  for (let i = 0; i < b.at.length; i++) if (t >= b.at[i]) s = i;
  return s;
};

// ── projection ───────────────────────────────────────────────────────────
// True isometric. A picture is laid out in units of a 720-wide canvas; one world unit is VOX of them. The world's origin sits
// at the picture's `origin`, and the camera in engine.ts uses the same numbers as `project`.
export const VOX = 6;
export const ELEV = Math.atan(1 / Math.SQRT2);
const R = Math.SQRT1_2;

export const STAGES: Record<ArtId, { size: [number, number]; origin: [number, number] }> = {
  sandboxes: { size: [720, 400], origin: [360, 246] },
  volumes: { size: [720, 400], origin: [360, 262] },
  browsers: { size: [720, 440], origin: [352, 318] },
  runners: { size: [720, 400], origin: [360, 226] },
  'ai-gateway': { size: [720, 420], origin: [340, 246] },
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
/** The browser's size, and how far it turns towards the viewer. */
export const WEB = { w: 76, h: 44, d: 5, turn: 0.36 };
/** The picture point over (u, v) of the browser's front, counted from its bottom left. */
export function onScreen(u: number, v: number) {
  const x = u - WEB.w / 2, z = WEB.d / 2, c = Math.cos(WEB.turn), s = Math.sin(WEB.turn);
  return project('browsers', x * c + z * s, v, z * c - x * s);
}

// ── the gateway ──────────────────────────────────────────────────────────
/** The three models behind it, and where each stands. */
export const MODELS = [{ x: 32, z: 21, logo: 'deepseek' }, { x: 32, z: 0, logo: 'zai' }, { x: 32, z: -21, logo: 'amazon-bedrock' }];
