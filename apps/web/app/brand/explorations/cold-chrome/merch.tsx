'use client';

// The Cold Chrome mini-drop: simple garment mockups (SVG silhouettes with
// fabric shading; the print canvas screened onto the cloth) and the flat
// print files beside them.

import MetalCanvas, { type Render } from './metal-canvas';
import { Letters, PtMark } from '../../_kit/mark';

type Kind = 'tee' | 'hoodie';

// silhouettes on a 400 × 460 box; print boxes in the same units
const SIL: Record<Kind, { d: string; print: [number, number, number, number]; extra?: string }> = {
  tee: {
    d: 'M128 34 L164 20 Q200 44 236 20 L272 34 L360 86 L330 160 L292 140 L292 436 L108 436 L108 140 L70 160 L40 86 Z',
    print: [134, 96, 132, 166],
  },
  hoodie: {
    d: 'M126 70 L160 52 Q200 80 240 52 L274 70 L356 126 L384 404 L340 414 L312 186 L302 186 L302 446 L98 446 L98 186 L88 186 L60 414 L16 404 L44 126 Z',
    print: [130, 128, 140, 168],
    extra: 'M152 56 Q148 -4 200 -8 Q252 -4 248 56 Q200 84 152 56 Z',
  },
};

export function Garment({ kind, print, color = '#141518' }: { kind: Kind; print: Render; color?: string }) {
  const s = SIL[kind];
  const [x, y, w, h] = s.print;
  const id = `g-${kind}`;
  return (
    <div style={{ position: 'relative', aspectRatio: '400 / 470', background: 'radial-gradient(120% 90% at 50% 40%, #eceded 0%, #d6d7d8 70%, #c9cacb 100%)' }}>
      <svg viewBox="0 -20 400 470" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }} aria-hidden>
        <defs>
          <linearGradient id={`${id}-fold`} x1="0" y1="0" x2="1" y2="0">
            <stop offset="0" stopColor="#000" stopOpacity=".35" /><stop offset=".22" stopColor="#fff" stopOpacity=".05" />
            <stop offset=".5" stopColor="#000" stopOpacity=".08" /><stop offset=".78" stopColor="#fff" stopOpacity=".04" /><stop offset="1" stopColor="#000" stopOpacity=".38" />
          </linearGradient>
          <filter id={`${id}-cot`}><feTurbulence type="fractalNoise" baseFrequency="1.4" numOctaves="2" seed="3" /><feColorMatrix values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  0 0 0 .07 0" /><feComposite in2="SourceGraphic" operator="in" /></filter>
          <filter id={`${id}-sh`} x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="10" stdDeviation="12" floodOpacity=".28" /></filter>
        </defs>
        <g filter={`url(#${id}-sh)`}>
          {s.extra && <path d={s.extra} fill={color} />}
          <path d={s.d} fill={color} />
        </g>
        {s.extra && <path d={s.extra} fill={`url(#${id}-fold)`} />}
        <path d={s.d} fill={`url(#${id}-fold)`} />
        <path d={s.d} fill="#fff" filter={`url(#${id}-cot)`} />
        <path d={kind === 'tee' ? 'M164 20 Q200 44 236 20' : 'M160 52 Q200 80 240 52'} fill="none" stroke="#000" strokeOpacity=".5" strokeWidth="3" />
      </svg>
      <div style={{ position: 'absolute', left: `${(x / 400) * 100}%`, top: `${((y + 20) / 470) * 100}%`, width: `${(w / 400) * 100}%`, height: `${(h / 470) * 100}%`, mixBlendMode: 'screen', opacity: 0.92 }}>
        <MetalCanvas render={print} />
      </div>
    </div>
  );
}

export function Cap() {
  return (
    <div style={{ position: 'relative', aspectRatio: '400 / 470', background: 'radial-gradient(120% 90% at 50% 40%, #eceded 0%, #d6d7d8 70%, #c9cacb 100%)', display: 'grid', placeItems: 'center' }}>
      <svg viewBox="0 0 400 300" style={{ width: '82%' }} aria-hidden>
        <defs>
          <radialGradient id="cap-dome" cx=".45" cy=".35" r=".8"><stop offset="0" stopColor="#2a2b2f" /><stop offset=".7" stopColor="#141518" /><stop offset="1" stopColor="#0b0c0e" /></radialGradient>
          <filter id="cap-sh"><feDropShadow dx="0" dy="12" stdDeviation="10" floodOpacity=".3" /></filter>
        </defs>
        <g filter="url(#cap-sh)">
          <path d="M60 196 Q60 70 200 62 Q340 70 340 196 Z" fill="url(#cap-dome)" />
          <path d="M40 200 Q200 170 360 200 Q330 250 200 252 Q70 250 40 200 Z" fill="#101114" />
        </g>
        <path d="M200 62 L200 196" stroke="#000" strokeOpacity=".45" strokeWidth="1.5" />
        <circle cx="200" cy="64" r="5" fill="#1d1e22" />
      </svg>
      <div style={{ position: 'absolute', top: '41%', left: 0, right: 0, display: 'flex', justifyContent: 'center', color: '#c8cacf', filter: 'drop-shadow(0 1px 0 rgba(0,0,0,.6))' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><PtMark size={16} /><Letters size={11} stroke={9} /></span>
      </div>
    </div>
  );
}

export function FlatPrint({ render, ratio }: { render: Render; ratio: string }) {
  return (
    <div style={{ position: 'relative', background: '#121316', padding: '8%' }}>
      <div style={{ position: 'relative', aspectRatio: ratio, outline: '1px dashed rgba(255,255,255,.18)', outlineOffset: 6 }}><MetalCanvas render={render} /></div>
    </div>
  );
}
