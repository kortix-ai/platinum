'use client';

// The canvas behind a product picture's windows. Loaded on demand by stage.tsx, inside WebGLOnly.

import { useEffect, useRef } from 'react';
import { mountStage } from './engine';
import { SCENES } from './scenes';
import { SPOTS, type ArtId } from './timeline';

export type Draw = (t: number, now: number) => void;

export default function Pieces({ id, onReady }: { id: ArtId; onReady: (draw: Draw | null) => void }) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const stage = mountStage(ref.current!, SPOTS[id].size, SCENES[id]);
    onReady(stage.draw);
    return () => { onReady(null); stage.dispose(); };
  }, [id, onReady]);
  return <canvas ref={ref} className="art-canvas" />;
}
