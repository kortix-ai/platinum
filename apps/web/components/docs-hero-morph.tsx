'use client';
// The /docs hero's small art: one set of pixel squares on a 25 × 25 grid that keeps re-forming into the steps of a
// sandbox's life (a launch, the sandbox, its template, a volume, a fork, the Platinum mark), with the step named under
// it. Each shape holds for HOLD seconds, then every square travels to its next cell over MORPH seconds on a small arc,
// drawn as an outline while it moves. Greys from the text colour, the running sandbox and the launch flame in the
// accent. Canvas 2D at ~30 fps; it runs only in view with the tab visible, and reduced motion shows the sandbox still.
import { useEffect, useRef } from 'react';

const G = 25;
const HOLD = 1.7;
const MORPH = 1.1;
const STEP = HOLD + MORPH;

/** A cell: x, y on the grid, its tone (1 = brightest grey, 0.34 = darkest), and whether it takes the accent. */
type Cell = { x: number; y: number; l: number; a: boolean };
type Pt = readonly [number, number];

class Shape {
  private cells = new Map<string, Cell>();
  /** Paint every cell whose centre falls inside the polygon (crossing count). Later paint wins. */
  poly(pts: Pt[], l: number, a = false) {
    for (let y = 0; y < G; y++)
      for (let x = 0; x < G; x++) {
        const px = x + 0.5;
        const py = y + 0.5;
        let inside = false;
        for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
          const [xi, yi] = pts[i];
          const [xj, yj] = pts[j];
          if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
        }
        if (inside) this.cells.set(`${x},${y}`, { x, y, l, a });
      }
    return this;
  }
  rect(x0: number, y0: number, x1: number, y1: number, l: number, a = false) {
    return this.poly([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], l, a);
  }
  ellipse(cx: number, cy: number, rx: number, ry: number, l: number, a = false) {
    const pts: Pt[] = Array.from({ length: 28 }, (_, i) => [cx + rx * Math.cos((i / 28) * Math.PI * 2), cy + ry * Math.sin((i / 28) * Math.PI * 2)]);
    return this.poly(pts, l, a);
  }
  /** An isometric box: top rhombus centred at (cx, top), half-width w, height h; the Platinum mark on its lid. */
  box(cx: number, top: number, w: number, h: number, lit: boolean) {
    const hh = w / 2;
    this.poly([[cx - w, top + hh], [cx, top + 2 * hh], [cx, top + 2 * hh + h], [cx - w, top + hh + h]], 0.62);
    this.poly([[cx, top + 2 * hh], [cx + w, top + hh], [cx + w, top + hh + h], [cx, top + 2 * hh + h]], 0.34);
    this.poly([[cx, top], [cx + w, top + hh], [cx, top + 2 * hh], [cx - w, top + hh]], 1);
    const m = w / 2.6;
    this.poly([[cx, top + hh - m / 2], [cx + m, top + hh], [cx, top + hh + m / 2], [cx - m, top + hh]], lit ? 1 : 0.34, lit);
    return this;
  }
  list() {
    return [...this.cells.values()];
  }
}

const SHAPES: { name: string; cells: Cell[] }[] = [
  {
    name: 'launch',
    cells: new Shape()
      .poly([[12.5, 1], [16, 7.5], [9, 7.5]], 1)
      .rect(9, 7, 16, 18, 0.62)
      .ellipse(12.5, 11.5, 1.8, 1.8, 1)
      .poly([[9, 13], [5.5, 19.5], [9, 19.5]], 0.34)
      .poly([[16, 13], [19.5, 19.5], [16, 19.5]], 0.34)
      .poly([[10, 18], [15, 18], [12.5, 24.5]], 1, true)
      .list(),
  },
  { name: 'sandbox', cells: new Shape().box(12.5, 2.5, 9, 10, true).list() },
  {
    name: 'template',
    cells: (() => {
      const s = new Shape();
      for (const c of [17, 11.5, 6]) {
        s.poly([[4, c], [12.5, c + 4.25], [21, c], [21, c + 2], [12.5, c + 6.25], [4, c + 2]], 0.34);
        s.poly([[12.5, c - 4.25], [21, c], [12.5, c + 4.25], [4, c]], c === 6 ? 1 : 0.62);
      }
      return s.list();
    })(),
  },
  {
    name: 'volume',
    cells: new Shape()
      .rect(5, 7, 20, 19, 0.62)
      .ellipse(12.5, 19, 7.5, 3, 0.62)
      .rect(5, 12, 20, 13, 0.34)
      .rect(5, 16, 20, 17, 0.34)
      .ellipse(12.5, 7, 7.5, 3, 1)
      .list(),
  },
  {
    name: 'fork',
    cells: new Shape()
      .rect(12, 11, 13, 14, 0.34)
      .rect(6, 14, 19, 15, 0.34)
      .rect(6, 14, 7, 16, 0.34)
      .rect(18, 14, 19, 16, 0.34)
      .box(12.5, 0.5, 6, 5, true)
      .box(6.5, 13.5, 5, 5, true)
      .box(18.5, 13.5, 5, 5, true)
      .list(),
  },
  { name: 'platinum', cells: new Shape().rect(6.5, 6.5, 18.5, 18.5, 1).list() },
];

const easeIO = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
const clamp = (x: number) => Math.min(1, Math.max(0, x));

export function DocsHeroMorph() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const labelRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const label = labelRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || !label) return;

    const n = Math.max(...SHAPES.map((s) => s.cells.length));
    // a fixed seed per square: its start delay and how far its path bows
    let seed = 7;
    const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const del = Array.from({ length: n }, rand);
    const arc = Array.from({ length: n }, () => rand() * 2 - 1);

    let ink = '#e8e8ec';
    let accent = '#a78bfa';
    const readTones = () => {
      const cs = getComputedStyle(canvas);
      ink = cs.color || ink;
      accent = cs.getPropertyValue('--pt-accent').trim() || accent;
    };

    let cell = 0;
    const size = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = canvas.clientWidth;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(w * dpr);
      cell = (w * dpr) / G;
    };

    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let clock = reduce ? STEP + HOLD / 2 : 0;
    let shown = -1;

    const paint = () => {
      const step = Math.floor(clock / STEP);
      const into = clock - step * STEP;
      const from = SHAPES[step % SHAPES.length];
      const to = SHAPES[(step + 1) % SHAPES.length];
      const m = into <= HOLD ? 0 : (into - HOLD) / MORPH;
      const named = m < 0.5 ? step % SHAPES.length : (step + 1) % SHAPES.length;
      if (named !== shown) {
        shown = named;
        label.textContent = SHAPES[named].name;
        readTones();
      }
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      for (let p = 0; p < n; p++) {
        const a = from.cells[Math.floor((p * from.cells.length) / n)];
        const b = to.cells[Math.floor((p * to.cells.length) / n)];
        const k = easeIO(clamp((m - del[p] * 0.4) / 0.6));
        const lift = Math.sin(Math.PI * k) * arc[p] * 5;
        const x = Math.round(a.x + (b.x - a.x) * k - lift * 0.5);
        const y = Math.round(a.y + (b.y - a.y) * k + lift);
        const c = k < 0.5 ? a : b;
        const moving = k > 0.02 && k < 0.98;
        ctx.globalAlpha = (moving ? 0.7 : 1) * (c.a ? 1 : c.l * 0.9);
        const s = cell * (moving ? 0.58 : 0.82);
        const o = (cell - s) / 2;
        if (moving) {
          ctx.strokeStyle = c.a ? accent : ink;
          ctx.lineWidth = 1;
          ctx.strokeRect(x * cell + o + 0.5, y * cell + o + 0.5, s - 1, s - 1);
        } else {
          ctx.fillStyle = c.a ? accent : ink;
          ctx.fillRect(x * cell + o, y * cell + o, s, s);
        }
      }
      ctx.globalAlpha = 1;
    };

    let raf = 0;
    let last = 0;
    let inView = true;
    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      if (now - last < 32) return;
      const dt = last ? Math.min((now - last) / 1000, 0.1) : 0;
      last = now;
      clock += dt;
      paint();
    };
    const sync = () => {
      cancelAnimationFrame(raf);
      last = 0;
      if (!reduce && inView && document.visibilityState === 'visible') raf = requestAnimationFrame(frame);
    };

    size();
    readTones();
    paint();
    const io = new IntersectionObserver(([e]) => {
      inView = e.isIntersecting;
      sync();
    });
    io.observe(canvas);
    const ro = new ResizeObserver(() => {
      size();
      paint();
    });
    ro.observe(canvas);
    // the docs theme switch flips html.dark: repaint in the new tones
    const mo = new MutationObserver(() => {
      readTones();
      paint();
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-pt-theme'] });
    document.addEventListener('visibilitychange', sync);
    sync();
    return () => {
      cancelAnimationFrame(raf);
      io.disconnect();
      ro.disconnect();
      mo.disconnect();
      document.removeEventListener('visibilitychange', sync);
    };
  }, []);

  return (
    <figure className="pt-index-morph" aria-hidden>
      <canvas ref={canvasRef} />
      <figcaption>
        <i>{'//'}</i> <span ref={labelRef}>sandbox</span>
      </figcaption>
    </figure>
  );
}
