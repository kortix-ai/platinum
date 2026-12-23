'use client';

import { useEffect, useRef } from 'react';
import { mountStage, type Build } from './engine';
import * as M from './models';

/** Each figure: its canvas in picture units (smaller = closer) and what stands on it. */
const FIGURES = {
  sandboxes: { size: [160, 160], build: (s) => { s.piece(M.computer(), [78, 122]); s.piece(M.code(0), [78, 122]); return () => {}; } },
  volumes: { size: [150, 150], build: (s) => { for (let n = 0; n < 3; n++) s.piece(M.disk(), [75, 110], 0.8).position.y = n * 6; return () => {}; } },
  browsers: {
    size: [116, 116],
    build: (s) => { s.piece(M.agent(), [58, 78]); const e = s.piece(M.eyes(), [58, 78]); e.position.y = 5.1; e.position.z += 4.7; return () => {}; },
  },
  runners: { size: [150, 150], build: (s) => { s.piece(M.crate(), [75, 96]); s.piece(M.bar(), [75, 96]); return () => {}; } },
  'ai-gateway': { size: [196, 196], build: (s) => { s.piece(M.posts(), [98, 158]); s.piece(M.beam(), [98, 158]).position.y = 19; return () => {}; } },
  // Vision: your machines or ours, one kernel each, one door for every client
  machines: { size: [250, 150], build: (s) => { s.piece(M.machines(), [120, 108]); return () => {}; } },
  isolated: { size: [265, 159], build: (s) => { s.piece(M.computer(), [126, 122]); s.piece(M.code(0), [126, 122]); return () => {}; } },
  surfaces: { size: [310, 186], build: (s) => { s.piece(M.posts(), [150, 152]); s.piece(M.beam(), [150, 152]).position.y = 19; return () => {}; } },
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
