'use client';

// Element 78 building blocks shared by the board, the site and the log:
// a plate canvas, the Unbounded 200 wordmark, the lockup, the periodic tile
// and the hallmark cartouche.

import Canvas78 from '../canvas78';
import { drawCover78, resolve, type Draw78, type PlateId } from '../gen78';
import { PtMark } from '../../../_kit/mark';

export const EMBER = '#ff4f2e', COBALT = '#3157ff', CHART = '#c6f432', METAL = '#d4d4da';

export function Plate({ draw, accent, seed = 78, h }: { draw: Draw78 | PlateId; accent: string; seed?: number; h: number | string }) {
  const fn = resolve(draw);
  return (
    <div className="cv" style={{ height: h }}>
      <Canvas78 draw={(ctx, w, hh) => fn(ctx, w, hh, accent, seed)} deps={[typeof draw === 'string' ? draw : draw.name, accent, seed]} />
    </div>
  );
}

export function Cover({ draw, accent, seed, title, cat, tag, date }: { draw: Draw78 | PlateId; accent: string; seed: number; title: string; cat: string; tag: string; date: string }) {
  return (
    <div className="cv" style={{ aspectRatio: '16 / 9' }}>
      <Canvas78 draw={(ctx, w, h) => drawCover78(ctx, w, h, { plate: resolve(draw), accent, seed, title, cat, tag, date })} deps={[title, accent, seed, cat]} />
    </div>
  );
}

/** PLATINUM in Unbounded 200: the light, wide wordmark. */
export function Word({ size = 18, color }: { size?: number; color?: string }) {
  return <span className="wide" style={{ fontSize: size, letterSpacing: '0.14em', color, whiteSpace: 'nowrap', lineHeight: 1 }}>PLATINUM</span>;
}

export function Lockup({ size = 18 }: { size?: number }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: size * 0.8 }}>
      <PtMark size={Math.max(16, Math.round(size * 1.15))} />
      <Word size={size} />
    </span>
  );
}

/** The periodic tile: number, symbol, name, mass; the mark takes the group-marker corner. */
export function Tile({ size = 200, stock, accent = EMBER }: { size?: number; stock?: boolean; accent?: string }) {
  const u = size / 200;
  const fg = stock ? 'var(--stock-ink)' : '#fff';
  return (
    <div style={{ width: size, height: size, border: `${Math.max(1, 1.5 * u)}px solid ${fg}`, background: stock ? 'var(--stock)' : 'transparent', color: fg, padding: 14 * u, display: 'flex', flexDirection: 'column', position: 'relative', flexShrink: 0 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
        <span className="wide" style={{ fontSize: 22 * u }}>78</span>
        <span style={{ color: fg }}><PtMark size={Math.max(16, 22 * u)} /></span>
      </div>
      <div className="wide" style={{ fontSize: 84 * u, lineHeight: 1, marginTop: 'auto', letterSpacing: '-0.02em' }}>Pt</div>
      <div className="mono" style={{ fontSize: 11 * u, marginTop: 10 * u, letterSpacing: '0.14em', textTransform: 'uppercase' }}>Platinum</div>
      <div className="mono" style={{ fontSize: 10 * u, marginTop: 3 * u, opacity: 0.65 }}>195.084 · FCC</div>
      <span style={{ position: 'absolute', left: 0, bottom: 0, width: '100%', height: Math.max(2, 3 * u), background: accent }} />
    </div>
  );
}

export function Hallmark({ size = 22, color = '#fff' }: { size?: number; color?: string }) {
  return (
    <span className="hm" style={{ fontSize: size, color }}>
      <span><PtMark size={Math.max(16, Math.round(size * 0.9))} /></span>
      <span>Pt</span>
      <span>78</span>
    </span>
  );
}
