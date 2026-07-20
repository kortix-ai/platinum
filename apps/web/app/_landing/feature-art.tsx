// Feature art — isometric voxel illustrations for the FEATURES grid.
// Faithful JSX port of the dashboard's empty-state voxel renderer
// (app/dashboard/page.tsx `eaVoxelSvg`): the silhouette underlay is drawn
// FILLED + fat-stroked so the shaded faces painted on top erase every
// internal edge — only the outer 1px contour survives. Three solid face
// tints (left/right/top) give the pieces real volume; an accent set
// (`p`-flagged cells) lifts focal cubes one step brighter. All tones are
// --vox-* CSS vars declared in landing.css so hover can brighten the whole
// piece. Static — no motion, no text.

export type FeatureArtKind = 'isolate' | 'pause' | 'fork' | 'migrate' | 'scale';

type Cell = { x: number; y: number; l?: number; p?: boolean };
// Z = √(W² + H2²): the vertical edge matches the horizontal edge lengths, so
// a voxel is a TRUE cube on screen. The dashboard's 13/7/13 reads subtly
// squashed at landing sizes — don't copy it back.
const W = 13, H2 = 7, Z = 14.8;
const proj = (x: number, y: number, l = 0): [number, number] => [(x - y) * W, (x + y) * H2 - l * Z];

function faces(c: Cell) {
  const [cx, cy] = proj(c.x, c.y, c.l ?? 0);
  return {
    top:   `${cx},${cy - Z} ${cx + W},${cy + H2 - Z} ${cx},${cy + 2 * H2 - Z} ${cx - W},${cy + H2 - Z}`,
    left:  `${cx - W},${cy + H2 - Z} ${cx},${cy + 2 * H2 - Z} ${cx},${cy + 2 * H2} ${cx - W},${cy + H2}`,
    right: `${cx + W},${cy + H2 - Z} ${cx},${cy + 2 * H2 - Z} ${cx},${cy + 2 * H2} ${cx + W},${cy + H2}`,
  };
}

function bounds(cells: Cell[]) {
  let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
  for (const c of cells) {
    const [cx, cy] = proj(c.x, c.y, c.l ?? 0);
    minX = Math.min(minX, cx - W); maxX = Math.max(maxX, cx + W);
    minY = Math.min(minY, cy - Z); maxY = Math.max(maxY, cy + 2 * H2);
  }
  return { minX, maxX, minY, maxY };
}

const sorted = (cells: Cell[]) =>
  [...cells].sort((a, b) => (a.x + a.y) - (b.x + b.y) || (a.l ?? 0) - (b.l ?? 0));

// exact eaVoxelSvg two-pass rendering: filled underlay below shaded faces
function VoxelGroup({ cells }: { cells: Cell[] }) {
  const s = sorted(cells);
  const face = (points: string, v: string, sw: number, key: string) => (
    <polygon key={key} points={points} style={{ fill: `var(${v})`, stroke: `var(${v})`, strokeWidth: sw }} strokeLinejoin="round" />
  );
  return (
    <>
      {s.map((c, i) => {
        const f = faces(c), e = c.p ? '--vox-edge-p' : '--vox-edge';
        return <g key={'u' + i}>{face(f.left, e, 2, 'l')}{face(f.right, e, 2, 'r')}{face(f.top, e, 2, 't')}</g>;
      })}
      {s.map((c, i) => {
        const f = faces(c), sfx = c.p ? '-p' : '';
        return (
          <g key={'o' + i}>
            {face(f.left,  '--vox-l' + sfx, 1, 'l')}
            {face(f.right, '--vox-r' + sfx, 1, 'r')}
            {face(f.top,   '--vox-t' + sfx, 1, 't')}
          </g>
        );
      })}
    </>
  );
}

// ghost = departed origin: just the outer silhouette, dashed. Convex hull
// (monotone chain) over every projected face vertex of the block.
function ghostOutline(cells: Cell[]) {
  const pts: [number, number][] = [];
  for (const c of cells) {
    const [cx, cy] = proj(c.x, c.y, c.l ?? 0);
    pts.push([cx, cy - Z], [cx + W, cy + H2 - Z], [cx - W, cy + H2 - Z],
             [cx, cy + 2 * H2], [cx + W, cy + H2], [cx - W, cy + H2]);
  }
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: number[], a: number[], b: number[]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: [number, number][] = [], upper: [number, number][] = [];
  for (const p of pts) {
    while (lower.length > 1 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  for (const p of [...pts].reverse()) {
    while (upper.length > 1 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  return lower.slice(0, -1).concat(upper.slice(0, -1)).map((p) => p.join(',')).join(' ');
}

// solid 2×2×2 block with its back corner at (bx, by)
const block = (bx: number, by: number): Cell[] => {
  const cells: Cell[] = [];
  for (const x of [0, 1]) for (const y of [0, 1]) for (const l of [0, 1]) cells.push({ x: bx + x, y: by + y, l });
  return cells;
};

interface Scene {
  cells: Cell[];
  ghostCells?: Cell[];           // dashed silhouette only — no lattice
  under?: React.ReactNode;       // drawn in voxel space, beneath the cubes
  over?: React.ReactNode;        // drawn in voxel space, above the cubes
}

// isolate: corner ticks marking the sealed boundary around the unit
const isoB = bounds(block(0, 0));
const tick = (x: number, y: number, k: string) => (
  <g key={k} stroke="var(--vox-edge)" strokeWidth={1} opacity={0.4}>
    <line x1={x - 2.6} y1={y} x2={x + 2.6} y2={y} />
    <line x1={x} y1={y - 2.6} x2={x} y2={y + 2.6} />
  </g>
);

const SCENES: Record<FeatureArtKind, Scene> = {
  // one self-contained unit inside a marked boundary
  isolate: {
    cells: block(0, 0),
    over: (
      <>
        {tick(isoB.minX - 9, isoB.minY - 4, 'tl')}
        {tick(isoB.maxX + 9, isoB.minY - 4, 'tr')}
        {tick(isoB.minX - 9, isoB.maxY + 4, 'bl')}
        {tick(isoB.maxX + 9, isoB.maxY + 4, 'br')}
      </>
    ),
  },
  // the unit itself becomes the ‖ glyph: two tall slabs, one bar of air between
  pause: {
    cells: [0, 2].flatMap((x) =>
      [0, 1].flatMap((y) => [0, 1, 2].map((l) => ({ x, y, l }))),
    ),
  },
  // one warm parent, two live copies spun off — connectors run center-to-
  // center UNDER the solid cubes, so only the in-between segment shows
  fork: {
    cells: [
      ...block(0, 0),
      { x: 3, y: -1, l: 1, p: true },
      { x: 4, y: 1, l: 0, p: true },
    ],
    under: (
      <g stroke="var(--vox-edge)" strokeWidth={1} strokeOpacity={0.8}>
        <line x1={proj(0.5, 0.5, 1)[0]} y1={proj(0.5, 0.5, 1)[1]} x2={proj(3, -1, 1)[0]} y2={proj(3, -1, 1)[1]} />
        <line x1={proj(0.5, 0.5, 1)[0]} y1={proj(0.5, 0.5, 1)[1]} x2={proj(4, 1, 0)[0]} y2={proj(4, 1, 0)[1]} />
      </g>
    ),
  },
  // the same unit, a new home — dashed departed silhouette, solid arrival.
  // The trajectory runs from the ghost's right edge to the arrival's center,
  // so the solid block swallows its far end; the head sits in the gap.
  migrate: {
    cells: block(4.5, -0.5),
    ghostCells: block(0, 0),
    under: (
      <>
        {/* the ghost's internal Y — the three front-corner edges that make
            the dashed silhouette read as a departed cube, not a flat hex */}
        <g stroke="var(--vox-edge)" strokeWidth={1} strokeDasharray="3 3" strokeOpacity={0.45}>
          <line x1={0} y1={-1.6} x2={-26} y2={-15.6} />
          <line x1={0} y1={-1.6} x2={26} y2={-15.6} />
          <line x1={0} y1={-1.6} x2={0} y2={28} />
        </g>
        <line x1={26} y1={9.6} x2={65} y2={21} stroke="var(--vox-edge)" strokeWidth={1.2} strokeOpacity={0.75} />
      </>
    ),
    over: (
      <g transform="translate(37 12.8) rotate(16.3)" stroke="var(--vox-edge)" strokeWidth={1.2} fill="none" strokeOpacity={0.9}>
        <polyline points="-4.5,-3 0,0 -4.5,3" />
      </g>
    ),
  },
  // one host becomes a fleet — ascending columns, the crown lit
  scale: {
    cells: [
      { x: 0, y: 2, l: 0 },
      { x: 1, y: 1, l: 0 }, { x: 1, y: 1, l: 1 },
      { x: 2, y: 0, l: 0 }, { x: 2, y: 0, l: 1 }, { x: 2, y: 0, l: 2, p: true },
    ],
  },
};

// ── use-case art ─────────────────────────────────────────────────────────
// Same voxel system, four new compositions for the USE CASES section. The
// top-face engraving trick (one plane matrix, like the ingot) carries the
// meaning: code lines on the box for agents, a prompt glyph for execution.
export type UseCaseArtKind = 'agent' | 'exec' | 'evals' | 'preview';

// top-face plane of block(0,0) (S=2, top at l=2): text-right ascends +x,
// text-down runs the other face diagonal — identical basis to the ingot
const TOP_O = proj(0, 2, 2);
const TOP_M = `matrix(${W} ${-H2} ${W} ${H2} ${TOP_O[0]} ${TOP_O[1]})`;

interface UCScene {
  cells: Cell[];
  under?: React.ReactNode;
  over?: React.ReactNode;
  // widen the auto bounds so screen-space chrome isn't clipped
  extend?: { minX?: number; maxX?: number; minY?: number; maxY?: number };
}

const UC_SCENES: Record<UseCaseArtKind, UCScene> = {
  // a small bright agent feeds code into the machine — the code sits
  // engraved on the sandbox's top face
  agent: {
    cells: [...block(0, 0), { x: -1.9, y: -0.7, l: 1.0, p: true }],
    under: (
      <line x1={-15.6} y1={-33} x2={0} y2={0} stroke="var(--vox-edge)" strokeWidth={1} strokeOpacity={0.8} />
    ),
    over: (
      <g transform={TOP_M} fill="var(--vox-edge-p)" opacity={0.85}>
        <rect x={0.3} y={0.42} width={1.4} height={0.17} />
        <rect x={0.3} y={0.88} width={0.9} height={0.17} />
        <rect x={0.3} y={1.34} width={1.2} height={0.17} />
      </g>
    ),
  },
  // a prompt engraved on the box, output streaming off its right face
  exec: {
    cells: block(0, 0),
    over: (
      <>
        <g transform={TOP_M} stroke="var(--vox-edge-p)" strokeWidth={0.14} fill="none" opacity={0.9}>
          <polyline points="0.45,0.55 0.8,0.8 0.45,1.05" />
          <line x1={1.0} y1={1.05} x2={1.4} y2={1.05} />
        </g>
        <g stroke="var(--vox-edge-p)" strokeWidth={1.4} strokeLinecap="round">
          <line x1={30} y1={-4} x2={58} y2={-4} strokeOpacity={0.85} />
          <line x1={30} y1={3} x2={50} y2={3} strokeOpacity={0.55} />
          <line x1={30} y1={10} x2={42} y2={10} strokeOpacity={0.3} />
        </g>
      </>
    ),
  },
  // one lit snapshot above, three identical runs in a clean row below.
  // Connectors are orthogonal schematic traces — stem → bus → three drops —
  // not diagonal spokes pinned to cube corners.
  evals: {
    cells: [
      { x: 1.75, y: -2.75, l: 1.4, p: true },
      { x: 2, y: 0, l: 0 }, { x: 3.25, y: -1.25, l: 0 }, { x: 4.5, y: -2.5, l: 0 },
    ],
    under: (
      <g stroke="var(--vox-edge)" strokeWidth={1} strokeOpacity={0.8}>
        <line x1={58.5} y1={-13.7} x2={58.5} y2={-8} />
        <line x1={26} y1={-8} x2={91} y2={-8} />
        <line x1={26} y1={-8} x2={26} y2={-0.5} />
        <line x1={58.5} y1={-8} x2={58.5} y2={-0.5} />
        <line x1={91} y1={-8} x2={91} y2={-0.5} />
      </g>
    ),
  },
  // the box, published: a browser chip hangs off its top-right corner
  preview: {
    cells: block(0, 0),
    extend: { minY: -50, maxX: 74 },
    over: (
      <>
        <line x1={26} y1={-15.6} x2={32} y2={-27} stroke="var(--vox-edge)" strokeWidth={1} strokeOpacity={0.8} />
        <g stroke="var(--vox-edge-p)" fill="none" strokeWidth={1}>
          <rect x={26} y={-45} width={46} height={18} strokeOpacity={0.9} />
          <circle cx={31.5} cy={-36} r={1.2} fill="var(--vox-edge-p)" stroke="none" />
          <circle cx={36} cy={-36} r={1.2} fill="var(--vox-edge-p)" stroke="none" opacity={0.6} />
          <circle cx={40.5} cy={-36} r={1.2} fill="var(--vox-edge-p)" stroke="none" opacity={0.35} />
          <line x1={46} y1={-36} x2={66} y2={-36} strokeOpacity={0.5} />
        </g>
      </>
    ),
  },
};

export function UseCaseArt({ kind }: { kind: UseCaseArtKind }) {
  const scene = UC_SCENES[kind];
  const b = bounds(scene.cells);
  const minX = Math.min(b.minX, scene.extend?.minX ?? b.minX);
  const maxX = Math.max(b.maxX, scene.extend?.maxX ?? b.maxX);
  const minY = Math.min(b.minY, scene.extend?.minY ?? b.minY);
  const maxY = Math.max(b.maxY, scene.extend?.maxY ?? b.maxY);
  const s = Math.min(1.9, 124 / (maxX - minX), 84 / (maxY - minY));
  const tx = 80 - ((minX + maxX) / 2) * s;
  const ty = 52 - ((minY + maxY) / 2) * s;
  const shadowX = tx + ((b.minX + b.maxX) / 2) * s;
  const shadowY = ty + b.maxY * s;
  const shadowW = Math.max(18, Math.min(38, (b.maxX - b.minX) * s * 0.42));
  return (
    <svg viewBox="0 0 160 112" fill="none" aria-hidden>
      <ellipse cx={shadowX} cy={shadowY + 4} rx={shadowW} ry={4} fill="var(--vox-shadow)" />
      <g transform={`translate(${tx.toFixed(1)} ${ty.toFixed(1)}) scale(${s.toFixed(3)})`}>
        {scene.under}
        <VoxelGroup cells={scene.cells} />
        {scene.over}
      </g>
    </svg>
  );
}

// hallmark — the periodic tile with actual form: a machined platinum slab in
// the same projection, element engraved on its top face. Same two-pass
// rendering (filled underlay → solid faces) and the same ground shadow, so
// the ingot rests in the same world as the five primitives. The engraving
// lives in top-face plane coordinates via one matrix: u → world +x (13,7),
// v → world +y (−13,7); everything inside is laid out on a plain S×S square.
export function HallmarkArt() {
  const S = 3.4, h = 0.85;
  const pt = (x: number, y: number, l: number) => proj(x, y, l).join(',');
  const FACES = {
    top:   `${pt(0, 0, h)} ${pt(S, 0, h)} ${pt(S, S, h)} ${pt(0, S, h)}`,
    left:  `${pt(0, S, h)} ${pt(S, S, h)} ${pt(S, S, 0)} ${pt(0, S, 0)}`,
    right: `${pt(S, S, h)} ${pt(S, 0, h)} ${pt(S, 0, 0)} ${pt(S, S, 0)}`,
  };
  const minY = -Z * h, maxY = 2 * S * H2, w = 2 * S * W;
  // capped tighter than the primitives — the slab is wide, and the hallmark
  // should sit at the same visual mass as its neighbours, not dominate
  const s = Math.min(1.9, 104 / w, 84 / (maxY - minY));
  const tx = 80, ty = 52 - ((minY + maxY) / 2) * s;
  // engraving basis: text-right ascends the +u face diagonal (13,−7), text-down
  // runs +x (13,7) — the stamp reads up-right, origin at the face's left corner
  const [ox, oy] = proj(0, S, h);
  const face = (points: string, v: string, sw: number) => (
    <polygon points={points} style={{ fill: `var(${v})`, stroke: `var(${v})`, strokeWidth: sw }} strokeLinejoin="round" />
  );
  return (
    <svg viewBox="0 0 160 112" fill="none" aria-hidden>
      <defs>
        <linearGradient id="pt-ingot-sym" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fafafb" />
          <stop offset="0.55" stopColor="#c2c2c8" />
          <stop offset="1" stopColor="#ececf0" />
        </linearGradient>
      </defs>
      <ellipse cx={tx} cy={ty + maxY * s + 4} rx={38} ry={4} fill="var(--vox-shadow)" />
      <g transform={`translate(${tx} ${ty.toFixed(1)}) scale(${s.toFixed(3)})`}>
        {face(FACES.left, '--vox-edge', 2)}{face(FACES.right, '--vox-edge', 2)}{face(FACES.top, '--vox-edge', 2)}
        {face(FACES.left, '--vox-l', 1)}{face(FACES.right, '--vox-r', 1)}{face(FACES.top, '--vox-t', 1)}
        <g transform={`matrix(${W} ${-H2} ${W} ${H2} ${ox} ${oy})`}>
          {/* stamped tile border, inset on the face */}
          <rect
            x={0.3} y={0.3} width={S - 0.6} height={S - 0.6}
            fill="none" stroke="var(--vox-edge)" strokeOpacity={0.55}
            vectorEffect="non-scaling-stroke"
          />
          <text x={S - 0.44} y={0.86} textAnchor="end" fontSize={0.45} fill="var(--vox-edge-p)">78</text>
          <text x={S / 2} y={S / 2 + 0.56} textAnchor="middle" fontSize={1.55} fontWeight={600} fill="url(#pt-ingot-sym)">Pt</text>
          <text x={S / 2} y={S - 0.44} textAnchor="middle" fontSize={0.45} fill="var(--vox-edge-p)">195.08</text>
        </g>
      </g>
    </svg>
  );
}

export default function FeatureArt({ kind }: { kind: FeatureArtKind }) {
  const scene = SCENES[kind];
  const all = scene.cells.concat(scene.ghostCells ?? []);
  const b = bounds(all);
  const s = Math.min(1.9, 124 / (b.maxX - b.minX), 84 / (b.maxY - b.minY));
  const tx = 80 - ((b.minX + b.maxX) / 2) * s;
  const ty = 52 - ((b.minY + b.maxY) / 2) * s;
  // ground shadow under the SOLID mass only (a departed ghost casts none),
  // touching the base so the piece reads as resting — no float, no motion
  const sb = bounds(scene.cells);
  const shadowX = tx + ((sb.minX + sb.maxX) / 2) * s;
  const shadowY = ty + sb.maxY * s;
  const shadowW = Math.max(18, Math.min(38, (sb.maxX - sb.minX) * s * 0.42));

  return (
    <svg viewBox="0 0 160 112" fill="none" aria-hidden>
      <ellipse cx={shadowX} cy={shadowY + 4} rx={shadowW} ry={4} fill="var(--vox-shadow)" />
      <g transform={`translate(${tx.toFixed(1)} ${ty.toFixed(1)}) scale(${s.toFixed(3)})`}>
        {scene.under}
        {scene.ghostCells && (
          <polygon
            points={ghostOutline(scene.ghostCells)}
            fill="none" stroke="var(--vox-edge)" strokeWidth={1}
            strokeDasharray="3 3" strokeOpacity={0.6} strokeLinejoin="round"
          />
        )}
        <VoxelGroup cells={scene.cells} />
        {scene.over}
      </g>
    </svg>
  );
}
