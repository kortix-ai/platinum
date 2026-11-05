'use client';

// The credit as an object: a struck bar of platinum, stamped with what it is worth.
// One pointer listener sets three CSS variables (claim.css); no canvas, no library,
// nothing to load on a phone at a booth. A finger dragged over it tilts it too.
// Reduced motion: the bar stays still.

import { useEffect, useRef } from 'react';

export default function ClaimBar({ usd, life, struck }: {
  usd: string; life: string | null; struck: boolean;
}) {
  const bar = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = bar.current;
    if (!el || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let raf = 0;
    const move = (e: PointerEvent) => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const r = el.getBoundingClientRect();
        const x = Math.min(1.6, Math.max(-0.6, (e.clientX - r.left) / r.width));
        const y = Math.min(1.6, Math.max(-0.6, (e.clientY - r.top) / r.height));
        el.style.setProperty('--mx', `${(x * 100).toFixed(1)}%`);
        el.style.setProperty('--my', `${(y * 100).toFixed(1)}%`);
        el.style.setProperty('--ry', `${((x - 0.5) * 11).toFixed(2)}deg`);
        el.style.setProperty('--rx', `${((0.5 - y) * 8).toFixed(2)}deg`);
      });
    };
    window.addEventListener('pointermove', move, { passive: true });
    return () => { window.removeEventListener('pointermove', move); cancelAnimationFrame(raf); };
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
