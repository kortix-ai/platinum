'use client';

// The PTXP mark and its field, as the CLI draws them (ptxp/DESIGN.md "The brand",
// ptxp-ui `brand::field`): the same half-block P T X P over the same procedural
// band, so the splash in a terminal and the hero here are one picture. A frame is
// a pure function of (frame, width) with integer maths; one tick is 80 ms. Drawn
// on a canvas so no font can shift a column.
// Reduced motion, a hidden tab or an off-screen band → a still frame, no timer.

import React, { useEffect, useMemo, useRef, useState } from 'react';

export const MARK = [
  '██▀▀▀▀▄  ▀▀▀██▀▀▀  ▀█▄  ▄█▀  ██▀▀▀▀▄',
  '██▄▄▄▄▀     ██       ▀██▀    ██▄▄▄▄▀',
  '██          ██       ▄██▄    ██     ',
  '██          ██     ▄█▀  ▀█▄  ██     ',
];
export const MARK_W = 36;
export const BAND_H = MARK.length + 2;
export const INDENT = 3;
const TICK = 80;

export type Tone = 'faint' | 'dim' | 'accent' | 'strong' | 'empty';
export type Cell = { ch: string; tone: Tone };

const div = (a: number, b: number) => Math.trunc(a / b);
const emod = (a: number, m: number) => ((a % m) + m) % m;

/** One frame: BAND_H rows of `width` cells, each the highest-priority layer on it. */
export function field(f: number, width: number): Cell[][] {
  const W = width, H = BAND_H;
  const rows: Cell[][] = [];
  const pri: number[][] = [];
  for (let y = 0; y < H; y++) { rows.push(Array.from({ length: W }, () => ({ ch: ' ', tone: 'empty' as Tone }))); pri.push(new Array(W).fill(0)); }
  const put = (x: number, y: number, ch: string, tone: Tone, p: number) => {
    if (x < 0 || x >= W || y < 0 || y >= H || p <= pri[y][x]) return;
    rows[y][x] = { ch, tone }; pri[y][x] = p;
  };
  const cx = div(W * 36, 100), cy = div(H * 54, 100), horizon = div(H * 58, 100), cMax = div(W * 82, 100);
  const inMark = (x: number, y: number) => x >= INDENT && x < INDENT + MARK_W && y >= 1 && y < 1 + MARK.length;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (emod(x * 37 + y * 53 + f * 11 + x * y * 3, 101) < 3) put(x, y, '·', 'faint', 1);
      const c = Math.abs(x - cx) + 4 * Math.abs(y - cy) + div(x, 6) - f;
      if (x < cMax && emod(c, 24) === 12) put(x, y, (x + y) % 5 === 0 ? '╌' : '·', 'faint', 2);
      if (y === horizon && x % 2 === 0 && emod(x + f, 13) < 2) put(x, y, '─', emod(x + f, 3) === 0 ? 'accent' : 'dim', 3);
      if (x >= INDENT && !inMark(x, y) && x % 4 === 0 && y > 0 && y < H - 1 && emod(y + 2 * div(x, 4) + div(f, 2), 6) < 2) {
        put(x, y, (div(x, 4) + y) % 4 === 0 ? '┃' : '▎', 'dim', 4);
      }
    }
  }
  const bases = [div(H * 30, 100), div(H * 49, 100), div(H * 72, 100)];
  bases.forEach((base, t) => {
    for (let x = 0; x < W; x++) {
      let w = emod(2 * x + f + 7 * t, 16);
      if (w > 7) w = 15 - w;
      const y = Math.max(0, base + div(w - 3, 2));
      if (emod(x + f + 13 * t, 41) === 0) put(x, y, '◆', 'strong', 6);
      else if (emod(x + f, 12) === 0) put(x, y, '•', 'accent', 6);
      else put(x, y, '·', 'accent', 3);
    }
  });
  MARK.forEach((row, i) => { [...row].forEach((ch, j) => { if (ch !== ' ') put(INDENT + j, 1 + i, ch, 'strong', 8); }); });
  return rows;
}

const TONE_VAR: Record<Tone, string> = { empty: '', faint: '--x-faint', dim: '--x-mut', accent: '--x-accent', strong: '--x-fg' };

/**
 * Draws a frame on a canvas, cell by cell, as shapes: font fallback never shifts a
 * column, and the half-block mark lands as solid pixels (a cell is 0.6 × 1 em, so
 * a half block is near square). Colours are the page's tokens, read per frame so a
 * theme switch repaints.
 */
function paint(cv: HTMLCanvasElement, rows: Cell[][], cw: number, chH: number) {
  const dpr = window.devicePixelRatio || 1;
  const W = Math.round((rows[0]?.length || 0) * cw), H = Math.round(rows.length * chH);
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
    cv.style.width = W + 'px'; cv.style.height = H + 'px';
  }
  const g = cv.getContext('2d');
  if (!g) return;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const css = getComputedStyle(cv);
  const col: Partial<Record<Tone, string>> = {};
  for (const t of ['faint', 'dim', 'accent', 'strong'] as Tone[]) col[t] = css.getPropertyValue(TONE_VAR[t]).trim() || '#888';
  const u = Math.max(1, Math.round(cw / 6)); // a stroke, about a sixth of a cell
  rows.forEach((r, y) => r.forEach((c, x) => {
    if (c.tone === 'empty') return;
    const x0 = x * cw, y0 = y * chH, mx = x0 + cw / 2, my = y0 + chH / 2;
    g.fillStyle = col[c.tone]!;
    switch (c.ch) {
      case '█': g.fillRect(x0, y0, cw + 0.5, chH + 0.5); break;
      case '▀': g.fillRect(x0, y0, cw + 0.5, chH / 2 + 0.5); break;
      case '▄': g.fillRect(x0, y0 + chH / 2, cw + 0.5, chH / 2 + 0.5); break;
      case '·': g.fillRect(mx - u / 2, my - u / 2, u, u); break;
      case '•': g.fillRect(mx - u, my - u, 2 * u, 2 * u); break;
      case '─': g.fillRect(x0, my - u / 2, cw + 0.5, u); break;
      case '╌': g.fillRect(x0, my - u / 2, cw * 0.4, u); g.fillRect(x0 + cw * 0.55, my - u / 2, cw * 0.4, u); break;
      case '┃': g.fillRect(mx - u, y0, 2 * u, chH + 0.5); break;
      case '▎': g.fillRect(x0, y0, Math.max(1, cw / 4), chH + 0.5); break;
      case '◆': g.beginPath(); g.moveTo(mx, my - cw * 0.45); g.lineTo(mx + cw * 0.45, my); g.lineTo(mx, my + cw * 0.45); g.lineTo(mx - cw * 0.45, my); g.closePath(); g.fill(); break;
      default: g.fillRect(mx - u / 2, my - u / 2, u, u);
    }
  }));
}

function useReducedMotion() {
  const [r, setR] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const f = () => setR(mq.matches); f();
    mq.addEventListener('change', f); return () => mq.removeEventListener('change', f);
  }, []);
  return r;
}

/**
 * The animated band, sized to its container in cells of `fontPx` (0.6 × 1 em).
 * `bleed` pulls it left by INDENT cells so the mark lines up with the text below.
 */
export function Band({ fontPx = 13, className, still, bleed }: { fontPx?: number; className?: string; still?: boolean; bleed?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  const [cols, setCols] = useState(0);
  const [f, setF] = useState(17);
  const [seen, setSeen] = useState(true);
  const reduced = useReducedMotion();
  const cw = fontPx * 0.6;

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const fit = () => setCols(Math.max(INDENT + MARK_W + 1, Math.floor(el.clientWidth / cw)));
    fit();
    const ro = new ResizeObserver(fit); ro.observe(el);
    const io = new IntersectionObserver(([e]) => setSeen(e.isIntersecting)); io.observe(el);
    return () => { ro.disconnect(); io.disconnect(); };
  }, [cw]);

  const animate = !still && !reduced && seen;
  useEffect(() => {
    if (!animate) return;
    let iv: ReturnType<typeof setInterval> | null = null;
    const start = () => { if (!iv) iv = setInterval(() => setF((n) => n + 1), TICK); };
    const stop = () => { if (iv) { clearInterval(iv); iv = null; } };
    const vis = () => (document.hidden ? stop() : start());
    document.addEventListener('visibilitychange', vis);
    if (!document.hidden) start();
    return () => { stop(); document.removeEventListener('visibilitychange', vis); };
  }, [animate]);

  const rows = useMemo(() => (cols ? field(f, cols) : []), [f, cols]);
  useEffect(() => { if (cv.current && rows.length) paint(cv.current, rows, cw, fontPx); });
  return (
    <div ref={box} aria-hidden className={'relative select-none overflow-hidden ' + (className || '')}
      style={{ height: fontPx * BAND_H, marginLeft: bleed ? -INDENT * cw : undefined, width: bleed ? `calc(100% + ${INDENT * cw}px)` : '100%' }}>
      <canvas ref={cv} className="block" />
    </div>
  );
}

/** The header logo: an accent square and PTXP, at PtLogo's metrics. */
export function PtxpLogo({ suffix }: { suffix?: string }) {
  return (
    <span className="inline-flex items-center gap-3">
      <span aria-hidden className="block h-3 w-3 shrink-0 bg-[var(--x-accent)]" />
      <span style={{ fontFamily: "var(--font-jetbrains), var(--font-mono), 'JetBrains Mono', ui-monospace, Menlo, monospace", fontSize: 12, letterSpacing: '0.22em', lineHeight: 1, whiteSpace: 'nowrap' }}>
        PTXP{suffix && <span className="text-[var(--x-mut)]"> {suffix}</span>}
      </span>
    </span>
  );
}
