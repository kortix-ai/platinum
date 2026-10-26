'use client';

// Orbital Lab mini-drop: four products, each as a flat print and a simple
// garment mockup (flat silhouette + the print placed on it). Prints are DOM
// over live plates, so they stay sharp at any size.

import { useEffect, useRef, useState } from 'react';
import Plate from '../../_kit/plate';
import { Letters, PtMark } from '../../_kit/mark';
import LabCover from './lab-cover';
import { ACC, LINES, POSTS } from './system';

const COTTON = '#1a1a1d';

/** Lay a print out at its design width, then scale it to whatever slot it lands in. */
function Fit({ w, children }: { w: number; children: React.ReactNode }) {
  const outer = useRef<HTMLDivElement>(null), inner = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ k: 1, h: 0 });
  useEffect(() => {
    const o = outer.current, i = inner.current;
    if (!o || !i) return;
    const fit = () => { const k = o.clientWidth / w; setBox({ k, h: i.offsetHeight * k }); };
    const ro = new ResizeObserver(fit);
    ro.observe(o); ro.observe(i);
    return () => ro.disconnect();
  }, [w]);
  return (
    <div ref={outer} style={{ width: '100%', height: box.h || undefined, overflow: 'hidden' }}>
      <div ref={inner} style={{ width: w, transform: `scale(${box.k})`, transformOrigin: 'top left' }}>{children}</div>
    </div>
  );
}

function LitMark({ size, accent }: { size: number; accent: string }) {
  const k = size / 6, c = (size - k) / 2;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden style={{ display: 'block' }}>
      <rect width={size} height={size} fill="#f4f4f7" /><rect x={c} y={c} width={k} height={k} fill={accent} />
    </svg>
  );
}

/** FIG. 01 tee back: the compute unit plate with a spec block. */
function Fig01Print() {
  return (
    <div style={{ padding: '6%', background: COTTON }}>
      <div className="mono" style={{ fontSize: 9, letterSpacing: '0.16em', color: '#e8e8ec', textAlign: 'center' }}>FIG. 01 — THE PLATINUM COMPUTE UNIT</div>
      <div className="plate" style={{ aspectRatio: '1.2 / 1', marginTop: 10 }}><Plate gen="satellite" seed={78} accent={ACC.phos} animate={false} /></div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '3px 12px', marginTop: 10 }}>
        {[['Boot', '400 ms'], ['Kernel', 'its own'], ['Billing', 'per second'], ['Line', 'Sandboxes 01']].map(([k, v]) => (
          <div key={k} style={{ display: 'flex', justifyContent: 'space-between', borderBottom: '1px solid #2c2c32', padding: '2px 0' }}>
            <span className="mono" style={{ fontSize: 7, color: '#6e6e76', textTransform: 'uppercase' }}>{k}</span><span className="mono" style={{ fontSize: 7, color: '#e8e8ec' }}>{v}</span>
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', justifyContent: 'center', marginTop: 12, color: '#f4f4f7' }}><Letters size={8} /></div>
    </div>
  );
}

/** Signal hoodie back: the four product lines as a figure index. */
function SignalPrint() {
  return (
    <div style={{ padding: '6%', background: COTTON }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', color: '#f4f4f7' }}>
        <span className="mono" style={{ fontSize: 8, letterSpacing: '0.16em' }}>ORBITAL LAB · INDEX</span><PtMark size={14} />
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, marginTop: 10 }}>
        {[POSTS[4], POSTS[2], POSTS[1], POSTS[3]].map((p) => (
          <div key={p.title} className="plate" style={{ aspectRatio: '16 / 10' }}><LabCover spec={{ ...p, sub: undefined }} /></div>
        ))}
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 10 }}>
        {LINES.map((l, i) => <span key={l.k} className="mono" style={{ fontSize: 7, color: l.a, letterSpacing: '0.08em' }}>{l.k.toUpperCase()} 0{i + 1}</span>)}
      </div>
    </div>
  );
}

/** Launch cap front: the lit atom in ember and the drawn letters. */
function CapPrint() {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, color: '#e8e8ec', padding: 12, background: COTTON, justifyContent: 'center' }}>
      <LitMark size={18} accent={ACC.emb} /><Letters size={12} />
    </div>
  );
}

/** Sticker sheet: lit atoms, the orbital badge, tabs and a readout. */
function StickerPrint() {
  return (
    <div style={{ background: '#e9e9e6', padding: 14, display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 10, alignItems: 'center', justifyItems: 'center' }}>
      {LINES.map((l) => <div key={l.k} style={{ padding: 4, background: '#0b0b0d' }}><LitMark size={38} accent={l.a} /></div>)}
      <div style={{ background: '#0b0b0d', padding: '6px 8px', color: '#f4f4f7' }}><Letters size={7} /></div>
      <div style={{ background: '#0b0b0d', padding: '4px 8px' }}><span className="doto" style={{ color: ACC.phos, fontSize: 18 }}>400 ms</span></div>
      {LINES.slice(0, 3).map((l, i) => (
        <span key={l.k} className="itab" style={{ ['--a' as string]: l.a, height: 20, fontSize: 8, gap: 10, padding: '0 6px' }}><span>{l.k}</span><span className="ix">0{i + 1}</span></span>
      ))}
    </div>
  );
}

function Tee({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ position: 'relative', aspectRatio: '1 / 1', background: '#e9e9e6' }}>
      <svg viewBox="0 0 400 400" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }} aria-hidden>
        <path d="M140 52 Q200 76 260 52 L340 84 L376 156 L326 178 L308 150 L308 360 L92 360 L92 150 L74 178 L24 156 L60 84 Z" fill={COTTON} />
        <path d="M140 52 Q200 76 260 52" fill="none" stroke="#2a2a2e" strokeWidth="5" />
      </svg>
      <div style={{ position: 'absolute', left: '33%', right: '33%', top: '26%' }}>{children}</div>
    </div>
  );
}

function Hoodie({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ position: 'relative', aspectRatio: '1 / 1', background: '#e9e9e6' }}>
      <svg viewBox="0 0 400 400" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }} aria-hidden>
        <path d="M150 70 Q200 20 250 70 L330 100 L372 300 L332 312 L310 190 L310 370 L90 370 L90 190 L68 312 L28 300 L70 100 Z" fill={COTTON} />
        <path d="M150 70 Q200 20 250 70 Q230 110 200 112 Q170 110 150 70Z" fill="#141416" />
      </svg>
      <div style={{ position: 'absolute', left: '30%', right: '30%', top: '33%' }}>{children}</div>
    </div>
  );
}

function Cap({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ position: 'relative', aspectRatio: '1 / 1', background: '#e9e9e6' }}>
      <svg viewBox="0 0 400 400" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }} aria-hidden>
        <path d="M90 250 Q90 120 200 112 Q310 120 310 250 Z" fill={COTTON} />
        <path d="M70 252 Q200 222 330 252 Q340 280 300 286 Q200 268 100 286 Q60 280 70 252Z" fill="#111113" />
      </svg>
      <div style={{ position: 'absolute', left: '28%', right: '28%', top: '45%' }}>{children}</div>
    </div>
  );
}

const DROP = [
  { name: 'FIG. 01 Tee', price: '$48', note: 'Heavyweight washed black. Back: the compute unit as figure one, phosphor.', Mock: Tee, Print: Fig01Print },
  { name: 'Signal Hoodie', price: '$110', note: 'Back: the four product lines as a figure index, one signal light each.', Mock: Hoodie, Print: SignalPrint },
  { name: 'Launch Cap', price: '$36', note: 'Embroidered drawn letters and an ember lit atom.', Mock: Cap, Print: CapPrint },
  { name: 'Lit Atom Stickers', price: '$12', note: 'Die-cut lit atoms, product tabs and a 400 ms readout.', Mock: null, Print: StickerPrint },
];

export default function MiniDrop() {
  return (
    <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))' }}>
      {DROP.map(({ name, price, note, Mock, Print }) => (
        <div key={name} style={{ display: 'flex', flexDirection: 'column' }}>
          {Mock ? <Mock><Fit w={300}><Print /></Fit></Mock> : (
            <div style={{ aspectRatio: '1 / 1', background: '#d9d9d5', display: 'grid', placeItems: 'center', padding: '17%' }}>
              <div style={{ width: '100%', transform: 'rotate(-4deg)', boxShadow: '0 18px 30px rgba(0,0,0,.25)' }}><Fit w={300}><Print /></Fit></div>
            </div>
          )}
          <div style={{ padding: 14, borderTop: '1px solid var(--hair)' }}>
            <div className="label" style={{ marginBottom: 8 }}>Print, flat</div>
            <div style={{ border: '1px solid var(--hair)' }}><Fit w={300}><Print /></Fit></div>
          </div>
          <div style={{ padding: '4px 14px 18px', marginTop: 'auto' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}><span className="tt" style={{ fontSize: 17 }}>{name}</span><span className="mono" style={{ fontSize: 13, color: 'var(--dim)' }}>{price}</span></div>
            <p style={{ margin: '6px 0 0', fontSize: 13, color: 'var(--dim)', lineHeight: 1.5 }}>{note}</p>
          </div>
        </div>
      ))}
    </div>
  );
}
