// /v3 illustrations: one composition per core product, drawn with the landing's own voxel engine
// (app/_landing_classic/feature-art.tsx: true cubes, the filled underlay, the --vox-* tones that brighten on hover). Each
// scene shows the mechanism it names: sandboxes standing apart on a host, sandboxes mounting one volume, one endpoint
// fanning out to models. Static, no text.

import type { ReactNode } from 'react';
import { bounds, ghostOutline, proj, VoxelGroup, H2, type Cell } from '../_landing_classic/feature-art';

type P = [number, number, number];
type Line = { a: P; b: P; dash?: boolean };
type Scene = {
  layers: Cell[][];        // painted in order: later layers sit on top
  ghosts?: Cell[][];       // dashed silhouettes: something that is gone, or holds nothing
  lines?: Line[];          // in voxel space, under the cubes
  floor?: [P, P];          // a dashed rectangle on the ground: the host
};

// a box of cells, back corner at (x, y, l)
const box = (x: number, y: number, w: number, d: number, h = 1, l = 0, p = false): Cell[] => {
  const out: Cell[] = [];
  for (let i = 0; i < w; i++) for (let j = 0; j < d; j++) for (let k = 0; k < h; k++) out.push({ x: x + i, y: y + j, l: l + k, p });
  return out;
};
// the centre of the cube whose back corner is (x, y, l)
const mid = (x: number, y: number, l: number): P => [x + 0.5, y + 0.5, l + 0.5];
// the middle of a cube's top or bottom face
const top = (x: number, y: number, l: number): P => [x + 0.5, y + 0.5, l + 1];
const bottom = (x: number, y: number, l: number): P => [x + 0.5, y + 0.5, l];

export const SCENES = {
  // many machines, each standing alone on one host; one is running
  sandboxes: {
    floor: [[-0.7, -0.7, 0], [4.1, 4.1, 0]],
    layers: [[...box(0, 0, 1, 1, 1), ...box(2.4, 0, 1, 1, 2, 0, true), ...box(0, 2.4, 1, 1, 2), ...box(2.4, 2.4, 1, 1, 1)]],
  },
  // one volume under three sandboxes; each mounts it
  volumes: {
    lines: [0, 2, 4].map((x) => ({ a: bottom(x, 1, 2.6), b: top(x, 1, 0), dash: true })),
    layers: [box(0, 0, 5, 3, 1), [...box(0, 1, 1, 1, 1, 2.6), ...box(2, 1, 1, 1, 1, 2.6, true), ...box(4, 1, 1, 1, 1, 2.6)]],
  },
  // an agent, one endpoint, three models
  gateway: {
    lines: [
      { a: mid(0, 2, 0), b: mid(3, 2, 0.5) },
      ...[0, 2, 4].map((y) => ({ a: mid(3, 2, 0.5), b: mid(6, y, 0) })),
    ],
    layers: [[...box(0, 2, 1, 1, 1), ...box(3, 2, 1, 1, 2, 0, true), ...box(6, 0, 1, 1, 1), ...box(6, 2, 1, 1, 1), ...box(6, 4, 1, 1, 1)]],
  },

} satisfies Record<string, Scene>;

export type ArtKind = keyof typeof SCENES;

const pt = ([x, y, l]: P) => proj(x, y, l);

function ghost(cells: Cell[], k: string): ReactNode {
  return (
    <polygon key={k} points={ghostOutline(cells)} fill="none" stroke="var(--vox-edge)" strokeWidth={1} strokeDasharray="3 3" strokeOpacity={0.6} strokeLinejoin="round" />
  );
}

/** One scene, fitted and centred in the landing's 160 × 112 art box. */
export default function Art({ kind }: { kind: ArtKind }) {
  const scene: Scene = SCENES[kind];
  const all = [...scene.layers.flat(), ...(scene.ghosts ?? []).flat()];
  const b = bounds(all);
  if (scene.floor) {
    const [[x0, y0], [x1, y1]] = scene.floor;
    for (const [x, y] of [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]) {
      const [sx, sy] = proj(x, y, 0);
      b.minX = Math.min(b.minX, sx); b.maxX = Math.max(b.maxX, sx); b.maxY = Math.max(b.maxY, sy + 2 * H2);
    }
  }
  const s = Math.min(1.6, 128 / (b.maxX - b.minX), 86 / (b.maxY - b.minY));
  const tx = 80 - ((b.minX + b.maxX) / 2) * s;
  const ty = 56 - ((b.minY + b.maxY) / 2) * s;
  const floor = scene.floor && (() => {
    const [[x0, y0], [x1, y1]] = scene.floor!;
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => proj(x, y, 0).join(',')).join(' ');
  })();
  return (
    <svg viewBox="0 0 160 112" fill="none" aria-hidden>
      <ellipse cx={80} cy={ty + b.maxY * s + 3} rx={Math.min(48, ((b.maxX - b.minX) * s) / 2.6)} ry={4} fill="var(--vox-shadow)" />
      <g transform={`translate(${tx.toFixed(1)} ${ty.toFixed(1)}) scale(${s.toFixed(3)})`}>
        {floor && <polygon points={floor} fill="none" stroke="var(--vox-edge)" strokeWidth={1} strokeDasharray="2 3" strokeOpacity={0.45} />}
        {scene.ghosts?.map((g, i) => ghost(g, 'g' + i))}
        <g stroke="var(--vox-edge)" strokeWidth={1}>
          {scene.lines?.map((l, i) => {
            const [x1, y1] = pt(l.a), [x2, y2] = pt(l.b);
            return <line key={i} x1={x1} y1={y1} x2={x2} y2={y2} strokeDasharray={l.dash ? '2 2.5' : undefined} strokeOpacity={l.dash ? 0.7 : 0.85} />;
          })}
        </g>
        {scene.layers.map((cells, i) => <VoxelGroup key={i} cells={cells} />)}
      </g>
    </svg>
  );
}
