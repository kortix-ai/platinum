'use client';

// Every print file in the drop, flat, on its garment colour, with a
// production-resolution download. The page production works from.

import { useEffect, useState } from 'react';
import { PRINTS, downloadPrint, printUrl, type PrintKey } from '../prints';

const LIGHT: PrintKey[] = ['sticker-sheet', 'laptop-stickers'];

function File({ k }: { k: PrintKey }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => { printUrl(k).then(setUrl); }, [k]);
  const p = PRINTS[k];
  const scale = Math.round((3600 / Math.max(p.w, p.h)) * 10) / 10 || 3;
  return (
    <figure className="pf-card">
      <div className="pf-tile" style={{ background: LIGHT.includes(k) ? '#e6e6e3' : '#141417' }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {url && <img src={url} alt={`${k} print file`} />}
      </div>
      <figcaption className="pf-cap">
        <span>{k}.png</span>
        <button onClick={() => downloadPrint(k, scale, `platinum-${k}.png`)}>
          {Math.round(p.w * scale)} × {Math.round(p.h * scale)} ↓
        </button>
      </figcaption>
    </figure>
  );
}

export default function PrintFiles() {
  return (
    <main className="pf">
      <p className="pf-kicker">Print files</p>
      <h1 className="pf-title">Production art, flat.</h1>
      <p className="pf-lede">Every print in the drop at production resolution, on its garment colour.</p>
      <div className="pf-grid">
        {(Object.keys(PRINTS) as PrintKey[]).map((k) => <File key={k} k={k} />)}
      </div>
      <style>{`
        .bb .pf { max-width: 1440px; margin: 0 auto; padding: 12px clamp(16px, 4vw, 56px) 0; }
        .bb .pf-kicker { margin: 72px 0 0; text-align: center; font: 400 11px var(--mono); letter-spacing: .14em; text-transform: uppercase; color: var(--mute); }
        .bb .pf-title { margin: 14px 0 0; text-align: center; font: 400 clamp(26px, 3vw, 38px)/1.1 var(--display); letter-spacing: -0.03em; color: var(--paper); }
        .bb .pf-lede { margin: 12px auto 56px; text-align: center; font: 400 15px var(--sans); color: var(--dim); }
        .bb .pf-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 280px), 1fr)); gap: 40px 28px; }
        .bb .pf-card { margin: 0; }
        .bb .pf-tile { aspect-ratio: 4 / 5; display: flex; align-items: center; justify-content: center; padding: 9%; }
        .bb .pf-tile img { max-width: 100%; max-height: 100%; }
        .bb .pf-cap { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding-top: 14px; font: 400 12px var(--mono); color: var(--fg); }
        .bb .pf-cap button { height: 30px; padding: 0 10px; background: transparent; border: 1px solid var(--hair-2); font: 400 11px var(--mono); color: var(--fg); cursor: pointer; white-space: nowrap; }
        .bb .pf-cap button:hover { border-color: var(--paper); color: var(--paper); }
      `}</style>
    </main>
  );
}
