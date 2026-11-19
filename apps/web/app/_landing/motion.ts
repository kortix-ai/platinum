// prefers-reduced-motion for the landing's two WebGL layers. Before this, journey-canvas.tsx read the setting
// and then ignored it (`reduced ? getProgress() : getProgress()`): with "Reduce motion" on, the 3D scene kept
// spinning, drifting and following the mouse, and the violet grain behind it never stopped, while the right
// pane (no smooth scroll), the console preview and every dialog in globals.css already honoured it.
//
// Reduced, the scene holds still: its clock stops at STILL_T (a settled pose: every spawn old enough to bond,
// each idle rotation at rest), there is no mouse parallax and no click burst, and it draws only to follow the
// reader's own scroll, SETTLE_FRAMES frames after each move so the per-frame easing (the thruster's ignition,
// the parallax returning to centre) lands where it would. The grain becomes its still (GROUNDS.field).

export const STILL_T = 2;
export const SETTLE_FRAMES = 45;

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

/** The time the scenes see: seconds since mount and the frame delta, or the stopped clock when reduced. */
export function sceneClock(reduced: boolean, start: number, last: number, now: number): { t: number; dt: number } {
  if (reduced) return { t: STILL_T, dt: 0 };
  return { t: (now - start) / 1000, dt: Math.min(0.05, (now - last) / 1000) };
}

type Clock = { raf: (cb: () => void) => number; caf: (id: number) => void; now: () => number };
const browserClock: Clock = {
  raf: (cb) => requestAnimationFrame(cb),
  caf: (id) => cancelAnimationFrame(id),
  now: () => performance.now(),
};

/**
 * The scene's frame loop. Moving: a frame every refresh while on screen. Reduced: a frame only for
 * SETTLE_FRAMES after the start, a wake() (a scroll, a resize: setSize clears the canvas) or a return on
 * screen, each drawn on the stopped clock.
 */
export function frameLoop(reduced: boolean, draw: (t: number, dt: number) => void, clock: Clock = browserClock) {
  let id = 0;
  let settle = SETTLE_FRAMES;
  let visible = true;
  let stopped = false;
  const start = clock.now();
  let last = start;
  const tick = () => {
    id = 0;
    const now = clock.now();
    const { t, dt } = sceneClock(reduced, start, last, now);
    last = now;
    draw(t, dt);
    if (visible && !stopped && (!reduced || --settle > 0)) id = clock.raf(tick);
  };
  const wake = () => {
    settle = SETTLE_FRAMES;
    if (!id && visible && !stopped) id = clock.raf(tick);
  };
  id = clock.raf(tick);
  return {
    wake,
    setVisible(v: boolean) {
      const was = visible;
      visible = v;
      if (v && !was) wake();
    },
    stop() {
      stopped = true;
      clock.caf(id);
      id = 0;
    },
  };
}
