'use client';

// The credit as an object: a struck bar of platinum, stamped with what it is worth.
// One pointer listener sets three CSS variables (claim.css); no canvas, no library,
// nothing to load on a phone at a booth. A finger dragged over it tilts it too, and
// on a phone the light follows the phone itself (deviceorientation): Android gives
// it freely, iOS asks once, on the first tap on the bar. Reduced motion: it stays still.

import { useEffect, useRef } from 'react';

export default function ClaimBar({ usd, life, struck }: {
  usd: string; life: string | null; struck: boolean;
}) {
  const bar = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = bar.current;
    if (!el || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let raf = 0;
    // x, y: where the light sits on the bar, 0..1, may overshoot its edges.
    const light = (x: number, y: number) => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        el.style.setProperty('--mx', `${(x * 100).toFixed(1)}%`);
        el.style.setProperty('--my', `${(y * 100).toFixed(1)}%`);
        el.style.setProperty('--ry', `${((x - 0.5) * 11).toFixed(2)}deg`);
        el.style.setProperty('--rx', `${((0.5 - y) * 8).toFixed(2)}deg`);
      });
    };
    const clamp = (v: number) => Math.min(1.6, Math.max(-0.6, v));
    const move = (e: PointerEvent) => {
      const r = el.getBoundingClientRect();
      light(clamp((e.clientX - r.left) / r.width), clamp((e.clientY - r.top) / r.height));
    };
    // A phone held to read tips back ~45deg; that pose is the bar at rest.
    const tilt = (e: DeviceOrientationEvent) => {
      if (e.gamma == null || e.beta == null) return;
      light(clamp(0.5 + e.gamma / 50), clamp(0.5 + (e.beta - 45) / 60));
    };
    const needsAsk = typeof (DeviceOrientationEvent as any)?.requestPermission === 'function';
    const ask = () => {
      (DeviceOrientationEvent as any).requestPermission()
        .then((s: string) => { if (s === 'granted') window.addEventListener('deviceorientation', tilt, { passive: true }); })
        .catch(() => { /* no sensor: the sheen still runs */ });
    };
    window.addEventListener('pointermove', move, { passive: true });
    if (needsAsk) el.addEventListener('click', ask, { once: true });
    else window.addEventListener('deviceorientation', tilt, { passive: true });
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('deviceorientation', tilt);
      el.removeEventListener('click', ask);
      cancelAnimationFrame(raf);
    };
  }, []);

  return (
    <div className="pt-bar-wrap">
      <div ref={bar} className={`pt-bar${struck ? ' is-struck' : ''}`} role="img"
        aria-label={`A bar of platinum stamped ${usd} of compute`}>
        <div className="pt-bar-face">
          <span className="pt-bar-brand"><i />PLATINUM</span>
          <span className="pt-bar-value tabular-nums">{usd}</span>
          <span className="pt-bar-kind">Compute{life ? ` · ${life}` : ''}</span>
          <div className="pt-bar-element">
            <span>78</span>
            <span>Pt</span>
            <span>195.08</span>
          </div>
        </div>
        {struck ? <span className="pt-bar-stamp">Claimed</span> : null}
      </div>
    </div>
  );
}
