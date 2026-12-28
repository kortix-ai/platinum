'use client';

// The ground every product picture stands on: the violet grain, the 3D pieces, and the few DOM parts over them.
// One clock per picture (timeline.ts) drives both the 3D and the DOM's `step`; it runs only while the picture is on
// screen. prefers-reduced-motion holds the picture at its `still` moment, and a browser without WebGL shows an image of it.

import dynamic from 'next/dynamic';
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { prefersReducedMotion } from '../motion';
import WebGLOnly from '../webgl-only';
import type { Draw } from './pieces';
import { BEATS, STAGES, stepAt, type ArtId } from './timeline';
import './art.css';

const Pieces = dynamic(() => import('./pieces'), { ssr: false });

// Half a screen ahead, not WebGLOnly's one and a half: on a phone the first picture is within that of the top of the page, so
// three.js would download for a reader who has not scrolled.
const NEAR = '50% 0px';

export default function Stage({ id, label, children }: { id: ArtId; label: string; children?: (step: number) => ReactNode }) {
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

  return (
    <div className="art" role="img" aria-label={label} data-art={id} ref={root}>
      <div className="art-in" aria-hidden style={{ '--H': STAGES[id].size[1] } as CSSProperties}>
        <div className="art-world">
          <WebGLOnly near={NEAR} fallback={<Still id={id}>{children?.(stepAt(beats, beats.still))}</Still>}>
            <Pieces id={id} onReady={onReady} />{children?.(step)}
          </WebGLOnly>
        </div>
      </div>
    </div>
  );
}

/** The picture without WebGL: its `still` moment as an image (scripts/build-landing-art.mjs). */
function Still({ id, children }: { id: ArtId; children?: ReactNode }) {
  // eslint-disable-next-line @next/next/no-img-element -- a transparent file at the size it is shown at
  return <><img src={`/landing/art/still-${id}.webp`} alt="" loading="lazy" decoding="async" className="art-canvas" />{children}</>;
}

/**
 * A named pointer, moved to a picture point. Across and down run on different curves, which bends the path the way a
 * hand moves; while parked it drifts.
 */
export function Cursor({ to: [x, y], name, tone, click, away = false }: {
  to: readonly [number, number]; name: string; tone: 'agent' | 'you'; click?: boolean; away?: boolean;
}) {
  return (
    <div className="art-cur" data-tone={tone} data-away={away || undefined} style={{ '--x': x, '--y': y } as CSSProperties}>
      <div className="art-cur-y">
        <div className="art-cur-drift">
          {click && <i className="art-cur-ring" />}
          <svg viewBox="0 0 20 20" className="art-cur-arrow" data-click={click || undefined}><path d="M2 1.5 L17 8 L10.4 10.4 L8 17 Z" /></svg>
          <span>{name}</span>
        </div>
      </div>
    </div>
  );
}
