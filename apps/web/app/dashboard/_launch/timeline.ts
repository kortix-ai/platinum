// Liftoff choreography for the sign-in → dashboard transition, as a pure
// function of seconds since the sign-in succeeded. The scene, the HUD and the
// tests all read this one curve.
//
//   0.00  the form fades, the pane opens to full screen (CSS, 0.9 s) and the
//         camera pans the stack to centre in step with it; the engines
//         throttle up, the catch arms swing open, the QD arm swings back
//   0.55  hold-down release: the stack climbs, accelerating; the camera
//         tracks the engines and zooms in
//   1.95  dive into the exhaust; its light floods the frame
//   2.45  out of the brightest moment a hole burns through from the jet and
//         irises out over the dashboard that has been mounting underneath
//         since 0.00, its edge breaking into grain
//   3.00  done

export const LIFTOFF = 0.55;
export const DISSOLVE_AT = 2.45;
export const DISSOLVE_FOR = 0.5;

export interface Flight {
  alt: number; // vehicle altitude above the pad, metres
  arms: number; // catch arms 0 closed → 1 open
  qd: number; // QD arm 0 attached → 1 swung back
  throttle: number; // engine level (1 = the static fire)
  anchorX: number; // screen x (0..1) of the camera target
  anchorY: number; // screen y (0..1, up) of the camera target
  targetY: number; // world y the camera looks at
  viewH: number; // metres of world visible top → bottom
  flash: number; // exhaust bloom over the frame, 0..1
  dissolve: number; // grain dissolve into the dashboard, 0..1
  done: boolean;
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (a: number, b: number, x: number) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const inOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

// metres climbed t seconds after release: 1 g of push plus a growing jerk,
// so the first second reads heavy and the stack is flying by the dive
export const altitude = (t: number) => (t <= 0 ? 0 : 5 * t * t + (22 / 6) * t * t * t);

export function flight(L: number, anchorX0: number, dissolveAt = DISSOLVE_AT, dissolveFor = DISSOLVE_FOR): Flight {
  const alt = altitude(L - LIFTOFF);
  const engineY = 24 + alt;
  const pan = inOut(clamp01(L / 0.9));
  const track = smooth(LIFTOFF, LIFTOFF + 1.3, L);
  const zoom = smooth(LIFTOFF + 0.1, 2.25, L);
  const dive = Math.pow(clamp01((L - 1.95) / 0.7), 3);
  const dissolve = Math.pow(clamp01((L - dissolveAt) / dissolveFor), 1.6);
  return {
    alt,
    arms: smooth(0.02, 0.6, L),
    qd: smooth(0.05, 0.5, L),
    throttle: 1 + 0.9 * smooth(0, 0.45, L),
    anchorX: lerp(anchorX0, 0.5, pan),
    anchorY: lerp(lerp(0.22, 0.4, track), 0.5, dive),
    targetY: lerp(lerp(0, engineY - 4, track), engineY - 12, dive),
    viewH: lerp(lerp(236, 118, zoom), 30, dive),
    flash: smooth(2.0, 2.6, L),
    dissolve,
    done: L >= dissolveAt + dissolveFor + 0.05,
  };
}
