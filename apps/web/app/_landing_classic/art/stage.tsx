'use client';

// The ground every product picture stands on: the violet grain, the 3D pieces, their labels, and the windows on top.
// One clock per picture (timeline.ts) drives both the 3D and the windows' `step`; it runs only while the picture is
// on screen. prefers-reduced-motion holds the picture at its `still` moment.

import dynamic from 'next/dynamic';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { prefersReducedMotion } from '../motion';
import WebGLOnly from '../webgl-only';
import type { Draw } from './pieces';
import { BEATS, SPOTS, stepAt, type ArtId } from './timeline';
import './art.css';

const Pieces = dynamic(() => import('./pieces'), { ssr: false });

export const at = (x: number, y: number, w?: number, h?: number) =>
  ({ '--x': x, '--y': y, ...(w ? { '--w': w } : null), ...(h ? { '--h': h } : null) }) as CSSProperties;

export default function Stage({ id, label, tags, children }: {
  id: ArtId;
  label: string;
  /** labels pinned to the 3D pieces, in picture units */
  tags?: (step: number) => ReactNode;
  children?: (step: number, stage: RefObject<HTMLDivElement | null>) => ReactNode;
}) {
  const beats = BEATS[id];
  const root = useRef<HTMLDivElement | null>(null);
  const draw = useRef<Draw | null>(null);
  const [step, setStep] = useState(() => stepAt(beats, beats.still));

  const onReady = useCallback((d: Draw | null) => {
    draw.current = d;
    d?.(prefersReducedMotion() ? beats.still : 0, 0);
  }, [beats]);

  useEffect(() => {
    const el = root.current!;
    if (prefersReducedMotion()) {
      const ro = new ResizeObserver(() => draw.current?.(beats.still, 0));
      ro.observe(el);
      return () => ro.disconnect();
    }
    let raf = 0, last = 0, t = 0, now = 0;
    setStep(0);
    const tick = (ms: number) => {
      const dt = last ? Math.min(0.05, (ms - last) / 1000) : 0;
      last = ms; now += dt; t = (t + dt) % beats.total;
      setStep(stepAt(beats, t));
      draw.current?.(t, now);
      raf = requestAnimationFrame(tick);
    };
    const io = new IntersectionObserver(([e]) => {
      cancelAnimationFrame(raf);
      last = 0;
      el.toggleAttribute('data-live', e.isIntersecting);
      if (e.isIntersecting) raf = requestAnimationFrame(tick);
    }, { threshold: 0.15 });
    io.observe(el);
    return () => { cancelAnimationFrame(raf); io.disconnect(); };
  }, [beats]);

  const [w, h] = SPOTS[id].size;
  return (
    <div className="art" role="img" aria-label={label} data-art={id} ref={root}>
      <div className="art-in" aria-hidden style={{ '--W': w, '--H': h } as CSSProperties}>
        <div className="art-clip">
          <div className="art-world">
            <WebGLOnly><Pieces id={id} onReady={onReady} /></WebGLOnly>
            {tags?.(step)}
          </div>
        </div>
        {children?.(step, root)}
      </div>
    </div>
  );
}

export function Tag({ x, y, name, note, on = true, mono = false }: { x: number; y: number; name: string; note?: string; on?: boolean; mono?: boolean }) {
  return (
    <div className="art-tag" style={at(x, y)} data-on={on || undefined}>
      <b>{name}</b>{note && <span className={mono ? 'art-mono' : undefined}>{note}</span>}
    </div>
  );
}

/**
 * A named pointer. It goes to whatever carries data-spot={to}, measured on the page, so it always lands on the real
 * control. Across and down run on different curves, which bends the path the way a hand moves; while parked it drifts.
 */
export function Cursor({ stage, to, name, tone, click, away = false }: {
  stage: RefObject<HTMLDivElement | null>; to: string; name: string; tone: 'agent' | 'you'; click?: boolean; away?: boolean;
}) {
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  useLayoutEffect(() => {
    const el = stage.current;
    if (!el) return;
    const aim = () => {
      const spot = el.querySelector(`[data-spot="${to}"]`)?.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      if (spot && box.width) setPos({ x: spot.left - box.left + spot.width * 0.55, y: spot.top - box.top + spot.height * 0.55 });
    };
    aim();
    const ro = new ResizeObserver(aim);
    ro.observe(el);
    return () => ro.disconnect();
  }, [stage, to]);
  if (!pos) return null;
  return (
    <div className="art-cur" data-tone={tone} data-away={away || undefined} style={{ transform: `translateX(${pos.x}px)` }}>
      <div className="art-cur-y" style={{ transform: `translateY(${pos.y}px)` }}>
        <div className="art-cur-drift">
          {click && <i className="art-cur-ring" />}
          <svg viewBox="0 0 20 20" className="art-cur-arrow" data-click={click || undefined}><path d="M2 1.5 L17 8 L10.4 10.4 L8 17 Z" /></svg>
          <span>{name}</span>
        </div>
      </div>
    </div>
  );
}
