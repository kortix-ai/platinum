// Two ways to move the pointer.
//
// OsInput sends real X11 input events (XTEST, through xdotool) into the display Chromium draws on.
// Chromium sees them exactly as it sees a person's mouse: they come from the window system, so
// screenX/screenY, movementX/Y, the event timing and isTrusted are all the ones a real pointer
// produces, in every frame, cross-origin iframes included.
//
// CdpInput sends Input.dispatchMouseEvent over the DevTools protocol. It works headless and needs
// nothing in the guest, but its events are synthesized inside the browser: a page can tell them
// apart (screen coordinates inside out-of-process iframes have been reported wrong, and the
// pointer has no motion between dispatches unless the caller sends it).
import { spawn } from 'node:child_process';
import { movePath, dragPath, rng, type Point, type Rng, type Step } from './human.ts';

/** What OsInput reads the window geometry with: a Playwright page fits. */
export interface EvaluatePage { evaluate<R>(fn: () => R | Promise<R>): Promise<R> }

/** A pointer in *page viewport* CSS pixels. Implementations map to their own coordinate space. */
export interface Pointer {
  readonly kind: 'os' | 'cdp';
  /** Move along a human path to `to`. */
  moveTo(to: Point, opts?: { targetWidth?: number }): Promise<void>;
  /** Press and release at the current position, with a human hold time. */
  click(): Promise<void>;
  /** Press at the current position, drag `distance` px along x with a human profile, release. */
  drag(distance: number): Promise<void>;
  readonly position: Point;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Where the page's viewport origin sits on the X screen, in screen pixels, and the CSS->screen scale. */
export interface ViewportOrigin { x: number; y: number; scale: number }

/**
 * Reads where the viewport sits on screen from the page itself. A Chromium window on X11 with no
 * window manager has no frame, so the browser UI (tab strip + toolbar) is outerHeight - innerHeight
 * tall at the top and the side borders are (outerWidth - innerWidth) / 2. Pass `origin` to
 * OsInput yourself when the window has a frame or a different layout (app/kiosk mode).
 */
export async function viewportOrigin(page: EvaluatePage): Promise<ViewportOrigin> {
  // globalThis is the page's window; typed here so the module builds without the DOM lib (cdp.ts imports it)
  const g = await page.evaluate(() => {
    const w = globalThis as unknown as Record<'screenX' | 'screenY' | 'outerWidth' | 'outerHeight' | 'innerWidth' | 'innerHeight' | 'devicePixelRatio', number>;
    return { sx: w.screenX, sy: w.screenY, ow: w.outerWidth, oh: w.outerHeight, iw: w.innerWidth, ih: w.innerHeight, z: w.devicePixelRatio };
  });
  const side = Math.max(0, (g.ow - g.iw) / 2);
  return { x: g.sx + side, y: g.sy + Math.max(0, g.oh - g.ih - side), scale: g.z };
}

/** Runs one xdotool process with a chained command list. One process per gesture keeps timing tight. */
function xdotool(display: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn('xdotool', args, { env: { ...process.env, DISPLAY: display }, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`xdotool exited ${code}: ${err.trim()}`))));
  });
}

const sec = (ms: number) => (Math.max(0, ms) / 1000).toFixed(3);

export class OsInput implements Pointer {
  readonly kind = 'os' as const;
  position: Point;
  readonly display: string;
  readonly origin: ViewportOrigin;
  private r: Rng;
  constructor(display: string, origin: ViewportOrigin, opts: { seed?: number; start?: Point } = {}) {
    this.display = display;
    this.origin = origin;
    this.r = rng(opts.seed);
    // start somewhere plausible on the page rather than at (0,0)
    this.position = opts.start ?? { x: 300 + this.r() * 600, y: 300 + this.r() * 300 };
  }

  /** Builds an OsInput for `page` on `display`, reading the viewport origin from the page. */
  static async forPage(page: EvaluatePage, display: string, opts: { seed?: number; start?: Point } = {}): Promise<OsInput> {
    return new OsInput(display, await viewportOrigin(page), opts);
  }

  private screen(p: Point): [string, string] {
    return [String(Math.round(this.origin.x + p.x * this.origin.scale)), String(Math.round(this.origin.y + p.y * this.origin.scale))];
  }

  private stepsArgs(steps: Step[]): string[] {
    const a: string[] = [];
    for (const s of steps) a.push('mousemove', ...this.screen(s), 'sleep', sec(s.dt));
    return a;
  }

  /** Puts the pointer at its current position on screen with no motion (first use). */
  async warp(): Promise<void> {
    await xdotool(this.display, ['mousemove', ...this.screen(this.position)]);
  }

  async moveTo(to: Point, opts: { targetWidth?: number } = {}): Promise<void> {
    const steps = movePath(this.position, to, this.r, opts);
    await xdotool(this.display, this.stepsArgs(steps));
    this.position = to;
  }

  async click(): Promise<void> {
    const hold = 60 + this.r() * 70;
    await xdotool(this.display, ['mousedown', '1', 'sleep', sec(hold), 'mouseup', '1']);
  }

  async drag(distance: number): Promise<void> {
    const steps = dragPath(this.position, distance, this.r);
    await xdotool(this.display, ['mousedown', '1', 'sleep', sec(90 + this.r() * 120), ...this.stepsArgs(steps), 'mouseup', '1']);
    this.position = { x: this.position.x + distance, y: steps[steps.length - 1].y };
  }
}

/** The mouse CdpInput moves: a Playwright page's, or cdpMouse() (cdp.ts) on a raw CDP session. */
export interface MouseLike {
  move(x: number, y: number): Promise<void>;
  down(): Promise<void>;
  up(): Promise<void>;
}

export class CdpInput implements Pointer {
  readonly kind = 'cdp' as const;
  position: Point;
  readonly page: { mouse: MouseLike };
  private r: Rng;
  constructor(page: { mouse: MouseLike }, opts: { seed?: number; start?: Point } = {}) {
    this.page = page;
    this.r = rng(opts.seed);
    this.position = opts.start ?? { x: 300 + this.r() * 600, y: 300 + this.r() * 300 };
  }

  /** Follows the path on the plan's clock: each step is due at the sum of the dts before it, so CDP round trips don't stretch it. */
  private async follow(steps: Step[]) {
    const t0 = performance.now();
    let due = 0;
    for (const s of steps) {
      await this.page.mouse.move(s.x, s.y);
      due += s.dt;
      const wait = due - (performance.now() - t0);
      if (wait > 0) await sleep(wait);
    }
  }

  async moveTo(to: Point, opts: { targetWidth?: number } = {}): Promise<void> {
    await this.follow(movePath(this.position, to, this.r, opts));
    this.position = to;
  }

  async click(): Promise<void> {
    await this.page.mouse.down();
    await sleep(60 + this.r() * 70);
    await this.page.mouse.up();
  }

  async drag(distance: number): Promise<void> {
    const steps = dragPath(this.position, distance, this.r);
    await this.page.mouse.down();
    await sleep(90 + this.r() * 120);
    await this.follow(steps);
    await this.page.mouse.up();
    this.position = { x: this.position.x + distance, y: steps[steps.length - 1].y };
  }
}

/** OS input when an X display is given, CDP input otherwise. */
export async function pointerFor(page: EvaluatePage & { mouse: MouseLike }, display?: string, opts: { seed?: number } = {}): Promise<Pointer> {
  if (display) { const p = await OsInput.forPage(page, display, opts); await p.warp(); return p; }
  return new CdpInput(page, opts);
}
