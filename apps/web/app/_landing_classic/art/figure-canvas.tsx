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
  machines: { size: [190, 114], build: (s) => { s.piece(M.blades(), [92, 80], 1.05); const l = s.piece(M.bladeLights(), [92, 80], 1.05); l.position.x += 2.9; l.position.z += 4.8; return () => {}; } },
  isolated: { size: [200, 120], build: (s) => { s.piece(M.computer(), [94, 90], 0.84); return () => {}; } },
  surfaces: { size: [235, 141], build: (s) => { s.piece(M.gate(), [116, 106], 0.84); s.piece(M.veil(), [116, 106], 0.84).light = 0.6; return () => {}; } },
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
