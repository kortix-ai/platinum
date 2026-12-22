'use client';

import { useEffect, useRef } from 'react';
import { mountStage, type Build } from './engine';
import * as M from './models';

/** Each figure: its canvas in picture units (smaller = closer) and what stands on it. */
const FIGURES = {
  sandboxes: { size: [104, 104], build: (s) => { s.piece(M.computer(), [50, 76], 0.88); return () => {}; } },
  volumes: {
    size: [104, 104],
    build: (s) => {
      for (let n = 0; n < 3; n++) { s.piece(M.seam(), [52, 74], 0.86).position.y = n * 3.5; s.piece(M.platter(), [52, 74], 0.86).position.y = n * 3.5 + 0.86; }
      return () => {};
    },
  },
  browsers: {
    size: [104, 104],
    build: (s) => {
      s.piece(M.robot(), [52, 86], 0.86);
      const e = s.piece(M.eyes(), [52, 86], 0.86);
      e.position.y = 9.5 * 0.86; e.position.z += 2.75 * 0.86;
      return () => {};
    },
  },
  runners: { size: [104, 104], build: (s) => { s.piece(M.container(), [52, 66]); return () => {}; } },
  'ai-gateway': { size: [116, 116], build: (s) => { s.piece(M.gate(), [58, 84], 0.82); s.piece(M.veil(), [58, 84], 0.82).light = 0.55; return () => {}; } },
  // Vision: your machines or ours, one kernel each, one door for every client
  machines: {
    size: [250, 150],
    build: (s) => {
      ([[62, 82], [125, 118], [188, 82]] as const).forEach((p, i) => {
        s.piece(M.blades(), p, 1.05);
        const l = s.piece(M.bladeLights(), p, 1.05);
        l.position.x += 2.9; l.position.z += 4.8; l.light = i === 1 ? 1 : 0.55;
      });
      return () => {};
    },
  },
  isolated: {
    size: [180, 108],
    build: (s) => {
      ([[36, 66], [90, 66], [144, 66]] as const).forEach((p) => { s.piece(M.pad(), p, 0.62); s.piece(M.terminal(), p, 0.66).position.y = 0.6; });
      return () => {};
    },
  },
  surfaces: {
    size: [250, 150],
    build: (s) => {
      s.track([34, 80], [125, 100], 'x').light = 0.6;
      s.track([125, 100], [216, 80], 'z').light = 0.6;
      s.piece(M.phone(), [36, 86], 0.85); s.piece(M.gate(), [125, 100], 0.72); s.piece(M.veil(), [125, 100], 0.72).light = 0.6; s.piece(M.terminal(), [214, 84], 0.95);
      return () => {};
    },
  },
} satisfies Record<string, { size: [number, number]; build: Build }>;

export type FigureId = keyof typeof FIGURES;

export default function FigureCanvas({ id }: { id: FigureId }) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const el = ref.current!;
    // built, drawn and let go on every size change: a still needs no scene kept in memory
    const ro = new ResizeObserver(() => {
      const f = FIGURES[id];
      const stage = mountStage(el, f.size, f.build);
      stage.draw(0, 0);
      stage.dispose();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [id]);
  return <canvas ref={ref} className="art-canvas" />;
}
