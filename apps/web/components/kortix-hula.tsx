'use client';

import { useEffect, useRef, type CSSProperties } from 'react';

// Kortix Hula's mark, animated: the 16×16 Kortix symbol falls like sand into a
// slightly tilted, four-colour hoop that is already spinning as the grains land;
// the hoop spins, then pours back into the symbol. ~5.6 s a loop.
//
// Rebuilt from kortix-pixel-hoop.html (2026-11-18) and the owner's "cleanrim"
// variant, whose file was lost: grains are the symbol's ink while they fall and
// take their rim colour only once they land, so the rim's four colours stay
// clean; the hoop is 2 cells thick with no stray pixels; while the sand pours
// in, a faint copy of the rim is already spinning where the grains will land.
//
// One canvas per mark, one shared animation frame loop for every mark on the
// page (they stay in step), nothing drawn while a mark is off screen, and with
// prefers-reduced-motion a single still frame: the finished hoop.

// The official mark thresholded to 16×14, one row of breathing room above and below.
const MARK = `
................
##.....##.....##
###....##....###
###....##....###
.##....##....##.
.###...##...###.
..####.##.####..
...##########...
...##########...
..####.##.####..
.###...##...###.
.##....##....##.
###....##....###
###....##....###
##.....##.....##
................`;

// The hoop, leaning toward the top right; point-symmetric about the centre.
const HOOP = `
................
......######....
....##########..
...###......###.
..###........##.
.###.........##.
.##...........##
.##...........##
##...........##.
##...........##.
.##.........###.
.##........###..
.###......###...
..##########....
....######......
................`;

/** Red, blue, green, yellow: the hoop's four quarters. */
export const HULA_PALETTE = ['#ff3439', '#3265ff', '#24cf52', '#ffda24'] as const;
export const HULA_TICK_MS = 22;
export const HULA_LOOP_TICKS = 256;
const MARK_HOLD = 27;        // ticks 0-26: the symbol
const POUR_IN_END = 99;      // 27-98: the symbol crumbles, the hoop fills from its footing
const HOOP_HOLD_END = 179;   // 99-178: the hoop spins; 179-255: it pours back into the symbol
const TICKS_PER_TURN = 64;   // one full turn of the colours every 1.4 s
const GHOST_ALPHA = 0.3;
/** A tick while the hoop holds, on a whole turn: the still frame for reduced motion. */
export const HULA_STILL_TICK = 128;

type Cell = { x: number; y: number };
/** ink: -1 is the symbol's ink (the element's text colour), 0-3 a HULA_PALETTE colour. */
export type Grain = { x: number; y: number; ink: number; alpha?: number };

const cells = (mask: string): Cell[] =>
  mask.trim().split('\n').flatMap((row, y) => [...row].flatMap((c, x) => (c === '#' ? [{ x, y }] : [])));
export const MARK_CELLS: readonly Cell[] = cells(MARK);
export const HOOP_CELLS: readonly Cell[] = cells(HOOP);

/** The quarter of the spinning hoop a cell sits in at this turn. */
export function rimInk(x: number, y: number, turn: number): number {
  const a = Math.atan2(y - 7.5, x - 7.5) / (2 * Math.PI) - turn;
  return Math.floor((a - Math.floor(a)) * 4) % 4;
}

// A bottom-up fracture empties each column; grains fall with gravity.
function pourOut(out: readonly Cell[], f: number, colored: boolean, turn: number, into: Grain[]) {
  for (const p of out) {
    const release = (15 - p.y) * 1.35 + Math.abs(p.x - 7) * 0.85 + ((p.x * 7) % 5);
    const age = Math.max(0, f - release);
    const y = p.y + Math.floor(0.12 * age * age);
    if (y < 16) into.push({ x: p.x, y, ink: colored ? rimInk(p.x, p.y, turn) : -1 });
  }
}

// Grains feed in from above, lowest destination first, so each column builds
// from its footing. A grain is ink in the air and takes its colour on landing.
function pourIn(cellsIn: readonly Cell[], f: number, colored: boolean, turn: number, into: Grain[]) {
  for (const p of cellsIn) {
    const arrival = 28 + (15 - p.y) * 1.8 + Math.abs(p.x - 7.5) * 1.2 + ((p.x * 3) % 4);
    const flight = Math.sqrt((p.y + 1) / 0.14);
    const age = f - arrival + flight;
    if (age < 0) continue;
    const fall = Math.floor(-1 + 0.14 * age * age);
    if (fall < 0) continue;
    into.push({ x: p.x, y: Math.min(p.y, fall), ink: colored && fall >= p.y ? rimInk(p.x, p.y, turn) : -1 });
  }
}

/** Every grain drawn at this tick (any integer; the loop repeats every HULA_LOOP_TICKS). */
export function hulaFrame(tick: number): Grain[] {
  const t = Math.floor(tick);
  const f = ((t % HULA_LOOP_TICKS) + HULA_LOOP_TICKS) % HULA_LOOP_TICKS;
  const turn = t / TICKS_PER_TURN;
  const out: Grain[] = [];
  if (f < MARK_HOLD) {
    for (const p of MARK_CELLS) out.push({ x: p.x, y: p.y, ink: -1 });
  } else if (f < POUR_IN_END) {
    const g = f - MARK_HOLD;
    // The hoop is already there and spinning, faint, until each grain lands on its cell.
    const ghost = GHOST_ALPHA * Math.min(1, g / 20);
    const landed = new Set<string>();
    const falling: Grain[] = [];
    pourIn(HOOP_CELLS, g, true, turn, falling);
    for (const q of falling) if (q.ink >= 0) landed.add(q.x + ',' + q.y);
    if (ghost > 0) for (const p of HOOP_CELLS) if (!landed.has(p.x + ',' + p.y)) out.push({ x: p.x, y: p.y, ink: rimInk(p.x, p.y, turn), alpha: ghost });
    pourOut(MARK_CELLS, g, false, turn, out);
    out.push(...falling);
  } else if (f < HOOP_HOLD_END) {
    for (const p of HOOP_CELLS) out.push({ x: p.x, y: p.y, ink: rimInk(p.x, p.y, turn) });
  } else {
    const g = f - HOOP_HOLD_END;
    pourOut(HOOP_CELLS, g, true, turn, out);
    pourIn(MARK_CELLS, g, false, turn, out);
  }
  return out;
}

/** Paint grains on a W×H canvas: cell edges snap to whole device pixels, so the mark stays crisp at any size. */
function paint(ctx: CanvasRenderingContext2D, grains: Grain[], w: number, h: number, ink: string) {
  ctx.clearRect(0, 0, w, h);
  const ex = (i: number) => Math.round((i * w) / 16);
  const ey = (i: number) => Math.round((i * h) / 16);
  for (const g of grains) {
    ctx.globalAlpha = g.alpha ?? 1;
    ctx.fillStyle = g.ink < 0 ? ink : HULA_PALETTE[g.ink];
    ctx.fillRect(ex(g.x), ey(g.y), ex(g.x + 1) - ex(g.x), ey(g.y + 1) - ey(g.y));
  }
  ctx.globalAlpha = 1;
}

// One animation frame loop for every mark on the page, on one clock.
const live = new Set<(tick: number) => void>();
let raf = 0;
let epoch = -1;
function frame(now: number) {
  if (epoch < 0) epoch = now;
  const tick = Math.floor((now - epoch) / HULA_TICK_MS);
  for (const draw of live) draw(tick);
  raf = live.size ? requestAnimationFrame(frame) : 0;
}
function join(draw: (tick: number) => void): () => void {
  live.add(draw);
  if (!raf) raf = requestAnimationFrame(frame);
  return () => { live.delete(draw); };
}

type Props = {
  /** CSS pixels, square. */
  size?: number;
  className?: string;
  style?: CSSProperties;
  title?: string;
  'aria-hidden'?: boolean;
  [data: `data-${string}`]: string | undefined;
};

export function KortixHula({ size = 20, className = '', style, title, ...rest }: Props) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    const ctx = c?.getContext('2d');
    if (!c || !ctx) return;
    const px = Math.max(16, Math.round(size * Math.min(3, window.devicePixelRatio || 1)));
    c.width = px;
    c.height = px;
    let ink = '';
    let last = NaN;
    const draw = (tick: number) => {
      if (tick === last) return;
      if (!ink || tick % 16 === 0) ink = getComputedStyle(c).color || '#f5f4ef';   // follows a theme switch
      last = tick;
      paint(ctx, hulaFrame(tick), px, px, ink);
    };
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    let visible = true;
    let leave: (() => void) | null = null;
    const sync = () => {
      leave?.();
      leave = null;
      if (reduce?.matches) { ink = ''; last = NaN; draw(HULA_STILL_TICK); }
      else if (visible) leave = join(draw);
    };
    const io = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver(([e]) => { visible = e.isIntersecting; sync(); })
      : null;
    io?.observe(c);
    reduce?.addEventListener?.('change', sync);
    sync();
    return () => {
      leave?.();
      io?.disconnect();
      reduce?.removeEventListener?.('change', sync);
    };
  }, [size]);
  return (
    <canvas ref={ref} width={16} height={16} title={title} {...rest}
      className={className}
      style={{ width: size, height: size, display: 'inline-block', flexShrink: 0, ...style }} />
  );
}
