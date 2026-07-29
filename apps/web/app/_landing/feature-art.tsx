// Feature art — isometric voxel illustrations for the FEATURES + USE CASES
// grids. Faithful JSX port of the dashboard's empty-state voxel renderer
// (app/dashboard/page.tsx `eaVoxelSvg`): the silhouette underlay is drawn
// FILLED + fat-stroked so the shaded faces painted on top erase every
// internal edge — only the outer 1px contour survives. Three solid face
// tints (left/right/top) give the pieces real volume; an accent set
// (`p`-flagged cells) lifts focal cubes one step brighter. All tones are
// --vox-* CSS vars declared in landing.css so hover can brighten the whole
// piece.
//
// PIXEL SKIN (opt-in via `skin`): every VISIBLE face is clad in a lattice of
// studs laid out in that face's own basis, so the grid shears with the
// projection and stays continuous across neighbouring cubes (they share one
// lattice). The cladding costs one <use> per face — the PX×PX rects live once
// in <defs> — so a scene is a dozen elements, not several hundred. On top of
// the cladding sit two hand-placed sets: the SIGNAL GLYPH (a sparse semantic
// mark built from the same studs as the surface) and the DRIFTERS (a tiny,
// deterministic set of top studs that phase out on card hover). A glyph rests
// as platinum structure with one violet instrument point; hover sends violet
// through the full mark. The voxel silhouette stays in charge. NotFoundArt
// deliberately renders unskinned, so /404 is untouched by any of this.
//
// GRID DISCIPLINE: the projection admits exactly three directions — +x
// (W, H2), +y (−W, H2) and +l (0, −Z). Every connector, trail and bracket
// runs along one of them, and every cube sits on an integer lattice cell.
// Chrome that ignored this (horizontal streams, a 16° trajectory, an
// axis-aligned browser chip) read as stickers pasted on the illustration.

export type FeatureArtKind = 'isolate' | 'pause' | 'fork' | 'migrate' | 'scale';

type Cell = { x: number; y: number; l?: number; p?: boolean };
type Vec = [number, number];
// Z = √(W² + H2²): the vertical edge matches the horizontal edge lengths, so
// a voxel is a TRUE cube on screen. The dashboard's 13/7/13 reads subtly
// squashed at landing sizes — don't copy it back.
const W = 13, H2 = 7, Z = 14.8;
const proj = (x: number, y: number, l = 0): Vec => [(x - y) * W, (x + y) * H2 - l * Z];

// the only three legal directions in this world (+l is plain [0, −Z])
const IX: Vec = [W, H2];    // +x → screen down-right
const IY: Vec = [-W, H2];   // +y → screen down-left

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

// ── pixel skin ────────────────────────────────────────────────────────────

const PX = 3;             // studs per cube edge — "medium" pixels
const PX_INSET = 0.055;   // gutter around each stud, in cell units

type FaceKey = 'top' | 'left' | 'right';

// origin + the two edge vectors of a face, in projected space. On the TOP
// face u runs −y (screen up-right) and v runs +x (screen down-right) — the
// same reading axes the ingot engraving uses, so glyphs sit the way the old
// vector engravings did.
function faceBasis(c: Cell, f: FaceKey): { o: Vec; u: Vec; v: Vec } {
  const [cx, cy] = proj(c.x, c.y, c.l ?? 0);
  if (f === 'top')  return { o: [cx - W, cy + H2 - Z], u: [W, -H2], v: [W, H2] };
  if (f === 'left') return { o: [cx - W, cy + H2 - Z], u: [W, H2],  v: [0, Z] };
  return              { o: [cx, cy + 2 * H2 - Z],      u: [W, -H2], v: [0, Z] };
}

// one stud as a world-space polygon, optionally displaced — used for every
// stud that has to move or recolour on its own (glyph, drifters, trails)
function stud(c: Cell, f: FaceKey, i: number, j: number, d: Vec = [0, 0]) {
  const { o, u, v } = faceBasis(c, f);
  const a = (i + PX_INSET) / PX, b = (i + 1 - PX_INSET) / PX;
  const p = (j + PX_INSET) / PX, q = (j + 1 - PX_INSET) / PX;
  const P = (s: number, t: number) =>
    `${(o[0] + s * u[0] + t * v[0] + d[0]).toFixed(2)},${(o[1] + s * u[1] + t * v[1] + d[1]).toFixed(2)}`;
  return `${P(a, p)} ${P(b, p)} ${P(b, q)} ${P(a, q)}`;
}

function studCenter(c: Cell, f: FaceKey, i: number, j: number): Vec {
  const { o, u, v } = faceBasis(c, f);
  const s = (i + 0.5) / PX;
  const t = (j + 0.5) / PX;
  return [o[0] + s * u[0] + t * v[0], o[1] + s * u[1] + t * v[1]];
}

// a face is clad only if nothing is stacked against it — cladding a hidden
// face would just burn markup and, drawn a pass later, bleed through
const ckey = (x: number, y: number, l: number) => `${x}:${y}:${l}`;
function visibleFaces(cells: Cell[]) {
  const filled = new Set(cells.map((c) => ckey(c.x, c.y, c.l ?? 0)));
  return (c: Cell): FaceKey[] => {
    const l = c.l ?? 0;
    const out: FaceKey[] = [];
    if (!filled.has(ckey(c.x, c.y, l + 1))) out.push('top');
    if (!filled.has(ckey(c.x, c.y + 1, l))) out.push('left');
    if (!filled.has(ckey(c.x + 1, c.y, l))) out.push('right');
    return out;
  };
}

// the stud sheet: one PX×PX grid of unit rects, instanced per face by <use>
// with the face basis as its matrix (rect x rides u, rect y rides v)
function StudSheet({ id }: { id: string }) {
  const w = ((1 - 2 * PX_INSET) / PX).toFixed(4);
  const cells: React.ReactNode[] = [];
  for (let i = 0; i < PX; i++) {
    for (let j = 0; j < PX; j++) {
      cells.push(
        <rect
          key={`${i}-${j}`}
          x={((i + PX_INSET) / PX).toFixed(4)}
          y={((j + PX_INSET) / PX).toFixed(4)}
          width={w} height={w}
        />,
      );
    }
  }
  return <g id={id}>{cells}</g>;
}

// FNV-ish hash — deterministic so server and client agree (Math.random would
// tear on hydration) and so a scene's drifters never move between renders
function h32(...n: number[]) {
  let h = 2166136261;
  for (const v of n) h = Math.imul(h ^ (Math.round(v * 8) + 0x9e37), 16777619);
  return ((h >>> 0) % 100000) / 100000;
}

// A signal glyph laid out in stud coordinates on a top surface: column C reads
// along −y (screen up-right), row R along +x (screen down-right). Origin `at`
// is the cell holding stud (0,0), i.e. the MAX-y, MIN-x cell of the surface.
// `P` is platinum structure and `X` is its live violet instrument point.
type Glyph = {
  rows: string[];
  at: { x: number; y: number; l: number };
  motion?: 'phase' | 'forge';
  delay?: number;
};
type Placed = {
  c: Cell;
  f: FaceKey;
  i: number;
  j: number;
  hot?: boolean;
  motion?: Glyph['motion'];
  delay?: number;
  group?: number;
  order?: number;
};

function glyphStuds(g: Glyph): Placed[] {
  const out: Placed[] = [];
  g.rows.forEach((row, R) =>
    [...row].forEach((ch, C) => {
      if (ch === '.') return;
      out.push({
        c: { x: g.at.x + Math.floor(R / PX), y: g.at.y - Math.floor(C / PX), l: g.at.l },
        f: 'top', i: C % PX, j: R % PX,
        hot: ch === 'X', motion: g.motion, delay: g.delay,
      });
    }),
  );
  return out;
}

const pkey = (p: Placed) => `${p.c.x}:${p.c.y}:${p.c.l}:${p.f}:${p.i}:${p.j}`;

// A few TOP studs phase off the surface on hover. Keeping this to one plane
// makes the material shift read as a controlled scan, not random confetti.
function driftStuds(cells: Cell[], taken: Set<string>): Placed[] {
  const vis = visibleFaces(cells);
  const out: Placed[] = [];
  for (const c of cells) {
    const l = c.l ?? 0;
    for (const f of vis(c)) {
      if (f !== 'top') continue;
      const fi = f === 'top' ? 0 : f === 'left' ? 1 : 2;
      for (let i = 0; i < PX; i++) {
        for (let j = 0; j < PX; j++) {
          if (h32(c.x, c.y, l, fi, i, j) <= 0.978) continue;
          const p: Placed = { c, f, i, j };
          if (!taken.has(pkey(p))) out.push(p);
        }
      }
    }
  }
  return out;
}

// The moving parts. Every signal makes one short, legal move along its face
// lattice while a stroked afterimage travels behind it and disappears.
// Drifters lift only a fraction of a stud. The result is a restrained phase
// change rather than a blocky one-cell jump. Everything stays CSS-only and
// reversible on hover.
function SkinMotion({ cells, glyphs }: { cells: Cell[]; glyphs?: Glyph[] }) {
  const placed = (glyphs ?? []).flatMap((g, group) =>
    glyphStuds(g).map((p, order) => ({ ...p, group, order })),
  );
  const taken = new Set(placed.map(pkey));
  const drift = driftStuds(cells, taken);
  return (
    <>
      {drift.map((p, n) => {
        const r = h32(p.c.x, p.c.y, p.c.l ?? 0, p.i, p.j, 7);
        const lift = 2.4 + r * 2.4;
        return (
          <polygon
            key={`d${n}`}
            className="pt-vx-drift"
            points={stud(p.c, p.f, p.i, p.j)}
            style={{
              fill: `var(--vox-px-${p.f[0]}${p.c.p ? '-p' : ''})`,
              ['--vx-dx' as string]: `${((r - 0.5) * 2.4).toFixed(2)}px`,
              ['--vx-dy' as string]: `${-lift.toFixed(2)}px`,
              ['--vx-delay' as string]: `${Math.round(70 + r * 120)}ms`,
            }}
          />
        );
      })}
      {placed.map((p, n) => {
        const group = p.group ?? 0;
        const order = p.order ?? n;
        const r = h32(group, 3);
        const { u, v } = faceBasis(p.c, p.f);
        let dx: number;
        let dy: number;
        if (p.motion === 'forge') {
          const members = placed.filter((q) => q.group === group);
          const hinge = members.find((q) => q.hot) ?? members[Math.floor(members.length / 2)];
          const from = studCenter(p.c, p.f, p.i, p.j);
          const to = studCenter(hinge.c, hinge.f, hinge.i, hinge.j);
          dx = (to[0] - from[0]) * 0.22;
          dy = (to[1] - from[1]) * 0.22;
        } else {
          // Phase marks travel as one intact shape. The scan staggers, but
          // every stud settles on the same translation vector.
          const axis: Vec = group % 2 === 0 ? u : v;
          const sign = group % 3 === 1 ? -1 : 1;
          const travel = 0.38 + r * 0.16;
          dx = (axis[0] * sign * travel) / PX;
          dy = (axis[1] * sign * travel) / PX;
        }
        const delay = (p.delay ?? group * 24) + order * 38;
        const motion = {
          ['--vx-dx' as string]: `${dx.toFixed(2)}px`,
          ['--vx-dy' as string]: `${dy.toFixed(2)}px`,
          ['--vx-ex' as string]: `${(dx * 0.42).toFixed(2)}px`,
          ['--vx-ey' as string]: `${(dy * 0.42).toFixed(2)}px`,
          ['--vx-delay' as string]: `${delay}ms`,
        };
        return (
          <g key={`g${n}`}>
            <polygon
              className="pt-vx-echo"
              points={stud(p.c, p.f, p.i, p.j)}
              style={motion}
            />
            <polygon
              className={`pt-vx-glyph ${p.motion === 'forge' ? 'pt-vx-forge' : 'pt-vx-shift'}${p.hot ? ' pt-vx-hot' : ''}`}
              points={stud(p.c, p.f, p.i, p.j)}
              style={motion}
            />
          </g>
        );
      })}
    </>
  );
}

// a stud marching along one of the three iso axes — this is what replaced the
// horizontal "stream" rules and the off-grid trajectory arrow
function studTrail(
  key: string, c: Cell, f: FaceKey, i: number, j: number,
  dir: Vec, steps: number[], hot = false, delayBase = 0,
) {
  return steps.map((k, n) => {
    const live = hot && n === steps.length - 1;
    return (
      <polygon
        key={`${key}${n}`}
        points={stud(c, f, i, j, [dir[0] * k, dir[1] * k])}
        className={hot ? `pt-vx-packet${live ? ' pt-vx-hot' : ''}` : undefined}
        fill={live ? 'var(--vox-hot)' : 'var(--vox-px-t-p)'}
        opacity={live ? 0.92 : Math.max(0.18, 1 - n * 0.19)}
        style={hot ? {
          ['--vx-dx' as string]: `${(dir[0] * 0.18).toFixed(2)}px`,
          ['--vx-dy' as string]: `${(dir[1] * 0.18).toFixed(2)}px`,
          ['--vx-delay' as string]: `${delayBase + n * 64}ms`,
        } : undefined}
      />
    );
  });
}

// exact eaVoxelSvg two-pass rendering: filled underlay below shaded faces.
// The cladding is interleaved into pass two, per cell, so a nearer cube's
// faces paint over an earlier cube's studs (a separate third pass would let
// them bleed through).
function VoxelGroup({ cells, skin }: { cells: Cell[]; skin?: string }) {
  const s = sorted(cells);
  const vis = visibleFaces(cells);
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
            {skin && vis(c).map((k) => {
              const { o, u, v } = faceBasis(c, k);
              return (
                <use
                  key={k}
                  className="pt-vx-stud"
                  href={`#${skin}`}
                  transform={`matrix(${u[0]} ${u[1]} ${v[0]} ${v[1]} ${o[0].toFixed(2)} ${o[1].toFixed(2)})`}
                  fill={`var(--vox-px-${k[0]}${sfx})`}
                />
              );
            })}
          </g>
        );
      })}
    </>
  );
}

// ghost = departed origin: just the outer silhouette, dashed. Convex hull
// (monotone chain) over every projected face vertex of the block.
function hull(cells: Cell[]): Vec[] {
  const pts: Vec[] = [];
  for (const c of cells) {
    const [cx, cy] = proj(c.x, c.y, c.l ?? 0);
    pts.push([cx, cy - Z], [cx + W, cy + H2 - Z], [cx - W, cy + H2 - Z],
             [cx, cy + 2 * H2], [cx + W, cy + H2], [cx - W, cy + H2]);
  }
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: Vec, a: Vec, b: Vec) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: Vec[] = [], upper: Vec[] = [];
  for (const p of pts) {
    while (lower.length > 1 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  for (const p of [...pts].reverse()) {
    while (upper.length > 1 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

const ghostOutline = (cells: Cell[]) => hull(cells).map((p) => p.join(',')).join(' ');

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
  glyphs?: Glyph[];              // sparse violet signals on a top surface
}

// isolate's containment marks. The old version dropped axis-aligned "+"
// crosses at the BOUNDING BOX corners — but the block projects to a hexagon,
// so the crosses sat where the form has no corner, in the one orientation the
// world forbids. These trace the actual silhouette: a dashed offset hull with
// a short bracket on each of its six vertices, every arm parallel to a real
// edge of the piece.
function containment(cells: Cell[], off: number, arm: number) {
  const h = hull(cells);
  const cx = h.reduce((a, p) => a + p[0], 0) / h.length;
  const cy = h.reduce((a, p) => a + p[1], 0) / h.length;
  const push = (p: Vec): Vec => {
    const [dx, dy] = [p[0] - cx, p[1] - cy];
    const m = Math.hypot(dx, dy) || 1;
    return [p[0] + (dx / m) * off, p[1] + (dy / m) * off];
  };
  const out = h.map(push);
  const seg = (a: Vec, b: Vec, k: string) => {
    const m = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return (
      <line key={k} x1={a[0].toFixed(1)} y1={a[1].toFixed(1)}
        x2={(a[0] + ((b[0] - a[0]) / m) * arm).toFixed(1)}
        y2={(a[1] + ((b[1] - a[1]) / m) * arm).toFixed(1)} />
    );
  };
  return (
    <>
      <polygon
        points={out.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ')}
        fill="none" stroke="var(--vox-edge)" strokeWidth={1}
        strokeDasharray="3 4" strokeOpacity={0.4} strokeLinejoin="round"
      />
      <g stroke="var(--vox-edge)" strokeWidth={1.2} strokeOpacity={0.75} strokeLinecap="round">
        {out.map((p, n) => (
          <g key={n}>
            {seg(p, out[(n + out.length - 1) % out.length], `a${n}`)}
            {seg(p, out[(n + 1) % out.length], `b${n}`)}
          </g>
        ))}
      </g>
    </>
  );
}

// migrate: the departed block's three front edges, derived from the
// projection rather than hardcoded screen coordinates. V is the front vertical
// corner of block(0,0)'s top layer; the arms run −x, −y and straight down.
const GHOST_V: Vec = [proj(1, 1, 1)[0], proj(1, 1, 1)[1] + 2 * H2 - Z];
const arm = (d: Vec, k: number) =>
  <line x1={GHOST_V[0]} y1={GHOST_V[1]} x2={GHOST_V[0] + d[0] * k} y2={GHOST_V[1] + d[1] * k} />;

const SCENES: Record<FeatureArtKind, Scene> = {
  // one self-contained unit inside a marked boundary
  isolate: {
    cells: block(0, 0),
    over: containment(block(0, 0), 9, 5),
    // a quiet two-light heartbeat in the protected center
    glyphs: [{ rows: ['......', '......', '..X...', '...X..', '......', '......'], at: { x: 0, y: 1, l: 1 } }],
  },
  // the unit itself becomes the ‖ glyph: two tall slabs, one bar of air between
  pause: {
    cells: [0, 2].flatMap((x) =>
      [0, 1].flatMap((y) => [0, 1, 2].map((l) => ({ x, y, l }))),
    ),
    glyphs: [
      { rows: ['......', '...X..', '......'], at: { x: 0, y: 1, l: 2 } },
      { rows: ['......', '..X...', '......'], at: { x: 2, y: 1, l: 2 } },
    ],
  },
  // one warm parent, two live copies spun off. The old version ran diagonal
  // center-to-center lines to two children at different levels and distances,
  // so the fan read lopsided AND spoke a different connector language than
  // evals right next to it. Now both scenes use the same schematic bus, and
  // the children are symmetric: same level, same drop, even spacing.
  fork: {
    cells: [
      ...block(0, 0),
      { x: 3, y: -1, l: 0, p: true },
      { x: 5, y: -3, l: 0, p: true },
    ],
    under: (
      <g stroke="var(--vox-edge)" strokeWidth={1} strokeOpacity={0.8}>
        <line x1={0} y1={-15.6} x2={0} y2={-24} />
        <line x1={0} y1={-24} x2={104} y2={-24} />
        <line x1={52} y1={-24} x2={52} y2={0} />
        <line x1={104} y1={-24} x2={104} y2={0} />
      </g>
    ),
    glyphs: [
      { rows: ['......', '......', '..X...', '...X..', '......', '......'], at: { x: 0, y: 1, l: 1 } },
      { rows: ['...', '.X.', '...'], at: { x: 3, y: -1, l: 0 } },
      { rows: ['...', '.X.', '...'], at: { x: 5, y: -3, l: 0 } },
    ],
  },
  // the same unit, a new home — dashed departed silhouette, solid arrival.
  // The arrival is now a PURE +x translation of the ghost (5 cells), so the
  // path between them runs along a real axis of the world; the old 4.5/−0.5
  // offset put it at 16.3°, an angle nothing else in the piece uses. The
  // trajectory is a stud trail rather than an arrow: it says "materialising"
  // in the same pixel language the rest of the skin speaks.
  migrate: {
    cells: block(5, 0),
    ghostCells: block(0, 0),
    under: (
      <g stroke="var(--vox-edge)" strokeWidth={1} strokeDasharray="3 3" strokeOpacity={0.45}>
        {arm([-W, -H2], 2)}{arm([W, -H2], 2)}{arm([0, Z], 2)}
      </g>
    ),
    over: <>{studTrail('m', { x: 1, y: 0, l: 1 }, 'right', 1, 1, IX, [0.95, 1.4, 1.85, 2.3, 2.75], true, 140)}</>,
    glyphs: [{ rows: ['......', '......', '...X..', '....X.', '......', '......'], at: { x: 5, y: 1, l: 1 } }],
  },
  // one host becomes a fleet — ascending columns, the crown lit
  scale: {
    cells: [
      { x: 0, y: 2, l: 0 },
      { x: 1, y: 1, l: 0 }, { x: 1, y: 1, l: 1 },
      { x: 2, y: 0, l: 0 }, { x: 2, y: 0, l: 1 }, { x: 2, y: 0, l: 2, p: true },
    ],
    glyphs: [{ rows: ['...', '.X.', '...'], at: { x: 2, y: 0, l: 2 } }],
  },
};

// ── use-case art ─────────────────────────────────────────────────────────
// Same voxel system, six compositions for the USE CASES section. What used to
// be literal vector engraving on the top face is now a sparse signal path:
// the active studs point toward the scene's input, output or focal seam
// without drawing another icon on top of the voxel silhouette.
export type UseCaseArtKind = 'agent' | 'exec' | 'evals' | 'preview' | 'research' | 'data';

interface UCScene {
  cells: Cell[];
  under?: React.ReactNode;
  over?: React.ReactNode;
  glyphs?: Glyph[];
  // widen the auto bounds so screen-space chrome isn't clipped
  extend?: { minX?: number; maxX?: number; minY?: number; maxY?: number };
}

// preview's browser chip, rebuilt on a real plane of the world. It used to be
// an axis-aligned rectangle floating above the piece — the single most
// off-grid element in the set, and it read as a UI sticker rather than
// something in the scene. This stands it on the −y wall: "right" runs +x,
// "up" runs +l, exactly like the 404 glyphs.
const WALL_Y = 0.5;
const wall = (x: number, l: number): Vec => [(x - WALL_Y) * W, (x + WALL_Y) * H2 - l * Z];
const wallPath = (pts: [number, number][]) => pts.map((p) => wall(p[0], p[1]).map((n) => n.toFixed(1)).join(',')).join(' ');

const UC_SCENES: Record<UseCaseArtKind, UCScene> = {
  // a small bright agent docked against the machine's shoulder, feeding it
  // code. The satellite used to sit at (−1.9, −0.7, 1.0) — fractional cells,
  // off the lattice every other cube obeys — with a 65° tether. It is now a
  // real cell resting on the block's top-left corner, and needs no tether.
  agent: {
    cells: [...block(0, 0), { x: -2, y: 0, l: 1, p: true }],
    // three terse code bars; one live endpoint wakes the rest on hover
    glyphs: [{ rows: ['.PPX..', '......', '.PP...', '......', '..PPP.', '......'], at: { x: 0, y: 1, l: 1 } }],
  },
  // a prompt on the box, output streaming off its right face. The stream used
  // to be three HORIZONTAL rules — flat overlay in a world with no horizontal
  // edges. It now marches along +x, as studs shed by the face it leaves.
  exec: {
    cells: block(0, 0),
    over: (
      <>
        {studTrail('e0', { x: 1, y: 0, l: 1 }, 'right', 0, 1, IX, [0.7, 1.15, 1.6, 2.05, 2.5], true, 420)}
        {studTrail('e1', { x: 1, y: 0, l: 0 }, 'right', 1, 0, IX, [0.85, 1.3, 1.75], true, 470)}
      </>
    ),
    // a one-stud-wide prompt chevron; only its tip is live until hover
    glyphs: [{ rows: ['......', '...P..', '...P..', '.PPX..', '......', '......'], at: { x: 0, y: 1, l: 1 }, motion: 'forge' }],
  },
  // One lit snapshot forks into three identical runs. The old flat org-chart
  // bus spoke screen-space, not voxel-space; this circuit uses only the three
  // legal projection axes. Hover traces the root and branches, then wakes one
  // instrument stud on each child in order.
  evals: {
    cells: [
      { x: 3, y: -1, l: 3, p: true },
      { x: 1, y: 1, l: 0 }, { x: 3, y: -1, l: 0 }, { x: 5, y: -3, l: 0 },
    ],
    under: (
      <>
        <g stroke="var(--vox-edge)" strokeWidth={1} strokeOpacity={0.8}>
          <line x1={52} y1={-16.4} x2={52} y2={-12} />
          <line x1={52} y1={-12} x2={0} y2={16} />
          <line x1={52} y1={-12} x2={52} y2={-0.8} />
          <line x1={52} y1={-12} x2={104} y2={16} />
        </g>
        <g className="pt-vx-tree-active" fill="none" stroke="var(--vox-hot)" strokeWidth={1.35}>
          <line className="pt-vx-branch pt-vx-branch-root" pathLength={1} x1={52} y1={-16.4} x2={52} y2={-12} />
          <line className="pt-vx-branch pt-vx-branch-leaf-l" pathLength={1} x1={52} y1={-12} x2={0} y2={16} />
          <line className="pt-vx-branch pt-vx-branch-leaf-c" pathLength={1} x1={52} y1={-12} x2={52} y2={-0.8} />
          <line className="pt-vx-branch pt-vx-branch-leaf-r" pathLength={1} x1={52} y1={-12} x2={104} y2={16} />
        </g>
      </>
    ),
    glyphs: [
      { rows: ['...', '.X.', '...'], at: { x: 3, y: -1, l: 3 } },
      { rows: ['...', '.P.', '...'], at: { x: 1, y: 1, l: 0 }, delay: 520 },
      { rows: ['...', '.P.', '...'], at: { x: 3, y: -1, l: 0 }, delay: 585 },
      { rows: ['...', '.P.', '...'], at: { x: 5, y: -3, l: 0 }, delay: 650 },
    ],
  },
  // sources converging from two axes and from above, a magnifier on the face.
  // The old version was exec mirrored — same three rules, pointing the other
  // way — so two of the six cards read as one illustration at card size.
  // Arriving on different axes gives it its own silhouette of motion.
  research: {
    cells: block(0, 0),
    over: (
      <>
        {studTrail('r0', { x: 0, y: 1, l: 1 }, 'left', 0, 0, [-IX[0], -IX[1]], [0.75, 1.2, 1.65, 2.1])}
        {studTrail('r1', { x: 0, y: 1, l: 0 }, 'left', 1, 0, [-IX[0], -IX[1]], [0.9, 1.35, 1.8])}
        {studTrail('r2', { x: 0, y: 0, l: 1 }, 'top', 2, 0, [-IY[0], -IY[1]], [0.8, 1.25, 1.7])}
      </>
    ),
    // a small magnifier: platinum lens, violet point of focus
    glyphs: [{ rows: ['......', '..PP..', '.P.P..', '..PP..', '...P..', '....X.'], at: { x: 0, y: 1, l: 1 } }],
  },
  // the box turns data into a chart. Single-stud bars with gaps between them
  // dissolve into scattered dots once the plane is sheared — a SOLID ascending
  // mass is the only bar-chart silhouette that survives at 6×6 on this face.
  data: {
    cells: block(0, 0),
    // three pixel columns share one baseline; the highest sample is live
    glyphs: [{ rows: ['......', '....X.', '....P.', '..P.P.', '..P.P.', '.P.PP.'], at: { x: 0, y: 1, l: 1 } }],
  },
  // the box, published: a browser chip standing on the −y wall above it, hung
  // off the peak by one strut. The chip's bottom edge is PARALLEL to the
  // block's upper-right silhouette edge (both run +x), so a constant offset
  // clears the piece everywhere along it — and the window keeps a landscape
  // proportion instead of collapsing into a blade.
  preview: {
    cells: block(0, 0),
    extend: { minY: -50 },
    over: (
      <>
        <line
          x1={0} y1={-29.6} x2={wall(0.5, 2.878)[0]} y2={wall(0.5, 2.878)[1]}
          stroke="var(--vox-edge)" strokeWidth={1} strokeOpacity={0.8}
        />
        <polygon points={wallPath([[0.5, 2.878], [2.5, 2.878], [2.5, 3.828], [0.5, 3.828]])}
          fill="none" stroke="var(--vox-edge-p)" strokeWidth={1} strokeOpacity={0.9} />
        <polyline points={wallPath([[0.5, 3.498], [2.5, 3.498]])}
          fill="none" stroke="var(--vox-edge-p)" strokeWidth={1} strokeOpacity={0.5} />
        <g fill="var(--vox-edge-p)">
          <polygon fill="var(--vox-hot)" points={wallPath([[0.68, 3.56], [0.88, 3.56], [0.88, 3.78], [0.68, 3.78]])} />
          <polygon points={wallPath([[0.98, 3.56], [1.18, 3.56], [1.18, 3.78], [0.98, 3.78]])} opacity={0.6} />
          <polygon points={wallPath([[1.28, 3.56], [1.48, 3.56], [1.48, 3.78], [1.28, 3.78]])} opacity={0.32} />
        </g>
        <polyline points={wallPath([[0.75, 3.15], [2.25, 3.15]])}
          fill="none" stroke="var(--vox-edge-p)" strokeWidth={1} strokeOpacity={0.45} />
      </>
    ),
    glyphs: [{ rows: ['......', '......', '...X..', '......', '......', '......'], at: { x: 0, y: 1, l: 1 } }],
  },
};

// One shared scale across ALL use-case scenes so the base cube is the same
// size on every card — per-scene fitting rendered single-block scenes bigger
// than wide ones (evals), and the mismatch read as sloppy.
const ucFit = (scene: UCScene): number => {
  const b = bounds(scene.cells);
  const minX = Math.min(b.minX, scene.extend?.minX ?? b.minX);
  const maxX = Math.max(b.maxX, scene.extend?.maxX ?? b.maxX);
  const minY = Math.min(b.minY, scene.extend?.minY ?? b.minY);
  const maxY = Math.max(b.maxY, scene.extend?.maxY ?? b.maxY);
  return Math.min(1.9, 124 / (maxX - minX), 84 / (maxY - minY));
};
const UC_SCALE = Math.min(...Object.values(UC_SCENES).map(ucFit));

export function UseCaseArt({ kind }: { kind: UseCaseArtKind }) {
  const scene = UC_SCENES[kind];
  const b = bounds(scene.cells);
  const s = UC_SCALE;
  const id = `vx-uc-${kind}`;
  // Center every scene on its base CUBE (cells bounds), never the extended
  // chrome bounds. `preview`'s browser chip reaches up; folding that into the
  // centering dragged its cube off the shared center (low vs the other cards).
  // `extend` only feeds the shared-scale fit (ucFit) now — the chip hangs into
  // the top margin, exactly like exec/research let their trails run past.
  const tx = 80 - ((b.minX + b.maxX) / 2) * s;
  const ty = 52 - ((b.minY + b.maxY) / 2) * s;
  const shadowX = tx + ((b.minX + b.maxX) / 2) * s;
  const shadowY = ty + b.maxY * s;
  const shadowW = Math.max(18, Math.min(38, (b.maxX - b.minX) * s * 0.42));
  return (
    <svg viewBox="0 0 160 112" fill="none" aria-hidden>
      <defs><StudSheet id={id} /></defs>
      <ellipse cx={shadowX} cy={shadowY + 4} rx={shadowW} ry={4} fill="var(--vox-shadow)" />
      <g transform={`translate(${tx.toFixed(1)} ${ty.toFixed(1)}) scale(${s.toFixed(3)})`}>
        {scene.under}
        <VoxelGroup cells={scene.cells} skin={id} />
        <SkinMotion cells={scene.cells} glyphs={scene.glyphs} />
        {scene.over}
      </g>
    </svg>
  );
}

// hallmark — the periodic tile with actual form: a machined platinum slab in
// the same projection, element engraved on its top face. Same two-pass
// rendering (filled underlay → solid faces) and the same ground shadow, so
// the ingot rests in the same world as the five primitives. Deliberately the
// one UNCLAD piece in the grid: it is the polished hallmark the pixel-built
// primitives are stamped for, and a stud grid under the Pt would muddy it.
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
          {/* stop colors ride --ingot-* so the engraving flips with the theme */}
          <stop offset="0" style={{ stopColor: 'var(--ingot-a, #fafafb)' }} />
          <stop offset="0.55" style={{ stopColor: 'var(--ingot-b, #c2c2c8)' }} />
          <stop offset="1" style={{ stopColor: 'var(--ingot-c, #ececf0)' }} />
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

// ── 404 art ──────────────────────────────────────────────────────────────
// The not-found hero, same voxel world: an isometric "404" whose ZERO is
// missing. The two 4s are solid glyphs standing on the y = 0 wall — the glyph
// plane is spanned by u = +x (screen right + DOWN) and v = +l (up), extruded
// one cell into −y. The descending axis is load-bearing: on the ascending one
// (u = −y) the 7px-per-column climb cancels the 14.8px level drop, so a 4's
// short stem lands flush with its descender and the digit reads as an H.
// Descending, the two add up and the letterform stays a letterform.
// The zero survives only as its dashed stencil, near outline + extruded far
// outline: the same "absent" language migrate uses for a departed sandbox.
// Static, no motion, both themes via --vox-*. Renders UNSKINNED on purpose —
// /404 is out of scope for the landing's pixel pass.

// 4 cells wide, not 3: a 3-wide digit sheared onto the iso plane reads as two
// towers, and its counter closes up. 4×5 keeps real digit proportions and
// leaves the counter a 2×2 hole you can see straight through.
const D4 = ['X..X', 'X..X', 'XXXX', '...X', '...X'];
const GW = 4, GH = 5;                 // glyph cell box
const SLOT = 5, RIGHT = 10;           // column offsets: 4 · void · 4 (1-col gaps)

const glyphCells = (rows: string[], o: number): Cell[] =>
  rows.flatMap((row, r) =>
    [...row].flatMap((ch, c) => (ch === 'X' ? [{ x: o + c, y: 0, l: GH - 1 - r }] : [])),
  );

// the wall face as one matrix — u → (W, H2), v → (0, −Z), origin at the
// bottom-left corner of column `o`. Anything inside is drawn in glyph units.
const facePlane = (o: number) => `matrix(${W} ${H2} 0 ${-Z} ${(o - 1) * W} ${(o + 1) * H2})`;
// glyph-unit point → screen, for the extrusion connectors
const facePt = (o: number, u: number, v: number): Vec =>
  [(o - 1 + u) * W, (o + 1 + u) * H2 - v * Z];

export function NotFoundArt() {
  const solid = [...glyphCells(D4, 0), ...glyphCells(D4, RIGHT)];
  // the void's full 4×5 box — never drawn solid, but it owns its space
  const voidCells: Cell[] = [];
  for (let c = 0; c < GW; c++) for (let l = 0; l < GH; l++) voidCells.push({ x: SLOT + c, y: 0, l });

  const b = bounds([...solid, ...voidCells]);
  const s = Math.min(1.5, 236 / (b.maxX - b.minX), 188 / (b.maxY - b.minY));
  const tx = 130 - ((b.minX + b.maxX) / 2) * s;
  const ty = 106 - ((b.minY + b.maxY) / 2) * s;

  // a shadow under every cell that actually touches the ground — a 4 stands on
  // its descender alone, so one ellipse per glyph, tight under the stem. The
  // void casts none: nothing is standing there.
  const shadows = solid.filter((c) => c.l === 0).map((c, i) => {
    const [cx, cy] = proj(c.x, c.y, 0);
    return <ellipse key={i} cx={cx} cy={cy + H2 + 3} rx={11} ry={4.5} fill="var(--vox-shadow)" />;
  });
  // extrusion depth of the wall: one cell into −y = screen up-right
  const [DX, DY] = [W, -H2];
  const corner = (u: number, v: number) => {
    const [x, y] = facePt(SLOT, u, v);
    return <line key={`${u}-${v}`} x1={x} y1={y} x2={x + DX} y2={y + DY} vectorEffect="non-scaling-stroke" />;
  };

  return (
    <svg viewBox="0 0 260 212" fill="none" aria-hidden>
      <g transform={`translate(${tx.toFixed(1)} ${ty.toFixed(1)}) scale(${s.toFixed(3)})`}>
        {shadows}
        <VoxelGroup cells={solid} />
        <g stroke="var(--vox-edge)" strokeDasharray="5 4">
          {/* the departed back plane, then the tie lines, then the near outline */}
          <g transform={`translate(${DX} ${DY}) ${facePlane(SLOT)}`} strokeOpacity={0.3}>
            <rect x={0} y={0} width={GW} height={GH} vectorEffect="non-scaling-stroke" />
            <rect x={1} y={1} width={GW - 2} height={GH - 2} vectorEffect="non-scaling-stroke" />
          </g>
          <g strokeOpacity={0.3}>{corner(0, 0)}{corner(GW, 0)}{corner(GW, GH)}{corner(0, GH)}</g>
          <g transform={facePlane(SLOT)} strokeOpacity={0.8}>
            <rect x={0} y={0} width={GW} height={GH} vectorEffect="non-scaling-stroke" />
            <rect x={1} y={1} width={GW - 2} height={GH - 2} vectorEffect="non-scaling-stroke" />
          </g>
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
  const id = `vx-ft-${kind}`;
  // ground shadow under the SOLID mass only (a departed ghost casts none),
  // touching the base so the piece reads as resting — no float
  const sb = bounds(scene.cells);
  const shadowX = tx + ((sb.minX + sb.maxX) / 2) * s;
  const shadowY = ty + sb.maxY * s;
  const shadowW = Math.max(18, Math.min(38, (sb.maxX - sb.minX) * s * 0.42));

  return (
    <svg viewBox="0 0 160 112" fill="none" aria-hidden>
      <defs><StudSheet id={id} /></defs>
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
        <VoxelGroup cells={scene.cells} skin={id} />
        <SkinMotion cells={scene.cells} glyphs={scene.glyphs} />
        {scene.over}
      </g>
    </svg>
  );
}
