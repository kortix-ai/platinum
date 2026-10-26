'use client';

// A plate seen through the HUD: corner ticks, a tag top-left, and a SCALE
// readout in Doto on the bottom baseline — the same instrument the journey
// pane wears, so the imagery on the right reads as the left pane, zoomed.
// The readout defaults to the generator's own scale.

import Plate from '../../brand/_kit/plate';
import { GENERATORS, type GenId } from '../../brand/_kit/gen';

export const VIOLET = '#8b7bff';

/** Use a generator if the kit has it, else the lattice (the kit is evolving). */
export function gen(id: string): GenId {
  return (id in GENERATORS ? id : 'lattice') as GenId;
}

export default function Viewfinder({ g, seed = 78, accent = VIOLET, tag, label, scale, animate = true, style, className }: {
  g: string; seed?: number; accent?: string; tag?: React.ReactNode; label?: string; scale?: string;
  animate?: boolean; style?: React.CSSProperties; className?: string;
}) {
  const id = gen(g);
  const readout = scale ?? GENERATORS[id].scale;
  return (
    <div className={`pt-vf ${className ?? ''}`} style={style}>
      <Plate gen={id} seed={seed} accent={accent} animate={animate} />
      <i /><i /><i /><i />
      {tag && <div className="pt-vf-tag">{tag}</div>}
      <div className="pt-vf-hud">
        <span>{label ?? GENERATORS[id].name}</span>
        <span className="doto"><small style={{ marginLeft: 0, marginRight: 8, fontFamily: 'var(--font-mono)', fontWeight: 400, letterSpacing: '0.16em', fontSize: 9 }}>SCALE</small>{readout}</span>
      </div>
    </div>
  );
}
