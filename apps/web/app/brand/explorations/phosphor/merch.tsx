'use client';

// Phosphor's merch mini-drop: four pieces, each a flat print plus a simple
// garment mockup, one phosphor per piece.

import { AsciiPlate } from './ascii';
import { CellWord, CursorMark } from './bits';
import { A, G, I } from './_data';

const COTTON = '#141715';

function Tee({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ position: 'relative', aspectRatio: '1 / 1', background: '#0d100e' }}>
      <svg viewBox="0 0 100 100" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }} aria-hidden>
        <defs><linearGradient id="ph-tee" x1="0" x2="1"><stop offset="0" stopColor="#0f1210" /><stop offset=".5" stopColor={COTTON} /><stop offset="1" stopColor="#0e110f" /></linearGradient></defs>
        <path d="M34 12 L44 9 Q50 13 56 9 L66 12 L86 24 L80 38 L71 34 L71 90 L29 90 L29 34 L20 38 L14 24 Z" fill="url(#ph-tee)" stroke="#1d2420" strokeWidth=".4" />
        <path d="M44 9 Q50 15 56 9" fill="none" stroke="#252d28" strokeWidth=".6" />
      </svg>
      <div style={{ position: 'absolute', left: '33%', top: '22%', width: '34%', height: '50%' }}>{children}</div>
    </div>
  );
}

function Hoodie({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ position: 'relative', aspectRatio: '1 / 1', background: '#0d100e' }}>
      <svg viewBox="0 0 100 100" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }} aria-hidden>
        <defs><linearGradient id="ph-hood" x1="0" x2="1"><stop offset="0" stopColor="#0f1210" /><stop offset=".5" stopColor={COTTON} /><stop offset="1" stopColor="#0e110f" /></linearGradient></defs>
        <path d="M38 18 Q50 2 62 18 L80 26 L90 78 L80 80 L73 44 L73 92 L27 92 L27 44 L20 80 L10 78 L20 26 Z" fill="url(#ph-hood)" stroke="#1d2420" strokeWidth=".4" />
        <path d="M38 18 Q50 26 62 18" fill="none" stroke="#252d28" strokeWidth=".6" />
        <path d="M27 86 H73" stroke="#1d2420" strokeWidth=".6" />
      </svg>
      <div style={{ position: 'absolute', left: '31%', top: '30%', width: '38%', height: '42%' }}>{children}</div>
    </div>
  );
}

function Cap({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ position: 'relative', aspectRatio: '1 / 1', background: '#0d100e' }}>
      <svg viewBox="0 0 100 100" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }} aria-hidden>
        <path d="M22 60 Q22 28 50 26 Q78 28 78 60 Z" fill={COTTON} stroke="#1d2420" strokeWidth=".4" />
        <path d="M14 62 Q50 52 86 62 Q50 74 14 62 Z" fill="#101311" stroke="#1d2420" strokeWidth=".4" />
        <path d="M50 26 V58" stroke="#1d2420" strokeWidth=".4" />
      </svg>
      <div style={{ position: 'absolute', left: '30%', top: '40%', width: '40%', display: 'grid', placeItems: 'center' }}>{children}</div>
    </div>
  );
}

function PcuPrint({ small }: { small?: boolean }) {
  return (
    <AsciiPlate gen="satellite" seed={78} color={I} cell={small ? 5 : 8} animate={false} style={{ width: '100%', height: '100%', background: COTTON }}>
      <div style={{ position: 'absolute', left: 0, right: 0, bottom: '6%', zIndex: 5, display: 'grid', justifyItems: 'center', gap: small ? 3 : 8 }}>
        <CellWord cell={small ? 1 : 2.4} color={I} />
        <span className="pix" style={{ color: I, fontSize: small ? 5 : 10 }}>PCU-1 · own kernel · 400 ms</span>
      </div>
    </AsciiPlate>
  );
}

function BoardPrint({ small }: { small?: boolean }) {
  const rows = [['Cold start', '400 MS'], ['Billing', 'PER SEC'], ['Snapshot', 'READY'], ['Fork', 'ANY TIME'], ['Egress', 'FILTERED']];
  const fs = small ? 6 : 13;
  return (
    <div style={{ width: '100%', height: '100%', background: COTTON, padding: small ? 4 : 18, display: 'grid', alignContent: 'center', gap: small ? 3 : 8, color: A }}>
      <div className="pix" style={{ fontSize: small ? 5 : 10, color: A, display: 'flex', justifyContent: 'space-between' }}><span>Departures</span><span>P100</span></div>
      {rows.map(([k, v]) => (
        <div key={k} style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
          {[k.toUpperCase(), v].map((s, j) => (
            <span key={j} style={{ display: 'inline-flex', gap: 1 }}>
              {[...s].map((ch, i) => <span key={i} style={{ display: 'inline-grid', placeItems: 'center', width: fs * 0.95, height: fs * 1.35, background: '#0b0d0c', fontFamily: 'var(--display)', fontSize: fs * 0.8, color: A }}>{ch === ' ' ? ' ' : ch}</span>)}
            </span>
          ))}
        </div>
      ))}
      <div style={{ marginTop: small ? 2 : 8, display: 'flex', justifyContent: 'center' }}><CellWord cell={small ? 0.8 : 2} color={A} /></div>
    </div>
  );
}

function Stickers() {
  return (
    <div style={{ aspectRatio: '1 / 1', background: '#e7eee9', padding: '9%', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6%' }}>
      <div style={{ background: '#050706', display: 'grid', placeItems: 'center' }}><CursorMark size={44} color={G} /></div>
      <div style={{ background: '#050706', display: 'grid', placeItems: 'center', padding: 10 }}><span className="disp" style={{ color: A, fontSize: 18, textAlign: 'center' }}>400<br />MS</span></div>
      <div style={{ background: '#050706', display: 'grid', placeItems: 'center', padding: 10, gridColumn: 'span 2' }}><CellWord cell={3} color={I} /></div>
    </div>
  );
}

const ITEMS = [
  { name: 'PCU-1 Tee', c: I, note: 'Back print: the compute unit set in P4 ice glyphs. Water-based ink on washed black, 260 gsm.', mock: <Tee><PcuPrint small /></Tee>, flat: <div style={{ aspectRatio: '4 / 5' }}><PcuPrint /></div> },
  { name: 'Departures Hoodie', c: A, note: 'Back print: the split-flap board in P3 amber, every row a Platinum fact.', mock: <Hoodie><BoardPrint small /></Hoodie>, flat: <div style={{ aspectRatio: '4 / 4.2' }}><BoardPrint /></div> },
  { name: 'Cursor Cap', c: G, note: 'Embroidered cell wordmark, the cursor mark on the side. P1 green thread.', mock: <Cap><CellWord cell={1.6} color={G} /></Cap>, flat: <div style={{ aspectRatio: '4 / 2', background: COTTON, display: 'grid', placeItems: 'center', gap: 10 }}><CellWord cell={4} color={G} /><CursorMark size={24} color={G} /></div> },
  { name: 'P100 Stickers', c: G, note: 'Die-cut sheet: the cursor, 400 MS, the cell wordmark. One phosphor per sticker.', mock: <Stickers />, flat: null },
];

export function Merch() {
  return (
    <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))' }}>
      {ITEMS.map((it) => (
        <article key={it.name} style={{ display: 'grid', alignContent: 'start' }}>
          {it.mock}
          {it.flat && <div style={{ padding: 14, borderTop: '1px solid var(--grat-2)' }}><div className="pix" style={{ color: 'var(--dim)', marginBottom: 8 }}>Flat print</div>{it.flat}</div>}
          <div style={{ padding: '14px 16px 18px', borderTop: '1px solid var(--grat-2)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}><span style={{ color: 'var(--hot)', fontSize: 14 }}>{it.name}</span><span className="pix" style={{ color: it.c }}>Drop 00</span></div>
            <p style={{ margin: '8px 0 0', fontSize: 12, color: 'var(--dim)', lineHeight: 1.5 }}>{it.note}</p>
          </div>
        </article>
      ))}
    </div>
  );
}
