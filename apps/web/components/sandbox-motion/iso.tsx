// The isometric grammar of the sandbox scenes: the brand voxels' own projection (app/design-system/voxels.tsx:
// half-width 13, half-height 7, vertical edge 14.8) at twice the size, so a scene's boxes read as the same family as
// the voxel art. A point (x, y, z) in grid units lands at ((x - y)·HW, (x + y)·HH - z·EDGE) in SVG user units.
import type { ReactNode } from 'react';

export const HW = 26;
export const HH = 14;
export const EDGE = 29.6;

export type P3 = readonly [number, number, number];

export const iso = ([x, y, z]: P3): [number, number] => [(x - y) * HW, (x + y) * HH - z * EDGE];

const pts = (ps: P3[]) => ps.map((p) => iso(p).map((n) => +n.toFixed(2)).join(',')).join(' ');

/**
 * A box of w × d × h grid units with its near corner at (x, y, z): the left face, the right face and the top, each a
 * polygon the stylesheet tones (.sx-l, .sx-r, .sx-t). `mark` puts the Platinum mark (a plain square) on the top face:
 * a box that carries it is a sandbox. `children` render inside the box's group, so a scene can stack parts on it.
 */
export function Box({
  at = [0, 0, 0],
  size = [1, 1, 1],
  mark = false,
  className,
  children,
}: {
  at?: P3;
  size?: P3;
  mark?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  const [x, y, z] = at;
  const [w, d, h] = size;
  const top = z + h;
  const left: P3[] = [[x, y + d, z], [x + w, y + d, z], [x + w, y + d, top], [x, y + d, top]];
  const right: P3[] = [[x + w, y, z], [x + w, y + d, z], [x + w, y + d, top], [x + w, y, top]];
  const lid: P3[] = [[x, y, top], [x + w, y, top], [x + w, y + d, top], [x, y + d, top]];
  // the mark: a square a third of the lid's short side, centred on the lid
  const m = Math.min(w, d) / 3;
  const cx = x + w / 2;
  const cy = y + d / 2;
  const sq: P3[] = [[cx - m / 2, cy - m / 2, top], [cx + m / 2, cy - m / 2, top], [cx + m / 2, cy + m / 2, top], [cx - m / 2, cy + m / 2, top]];
  return (
    <g className={className}>
      <polygon className="sx-l" points={pts(left)} />
      <polygon className="sx-r" points={pts(right)} />
      <polygon className="sx-t" points={pts(lid)} />
      {mark ? <polygon className="sx-mark" points={pts(sq)} /> : null}
      {children}
    </g>
  );
}

/** A flat slab (a disk, a volume, a storage tier): a box one fifth of a unit tall, with ruled lines on its lid. */
export function Slab({ at, size, className, rules = 3 }: { at: P3; size: readonly [number, number]; className?: string; rules?: number }) {
  const [x, y, z] = at;
  const [w, d] = size;
  const h = 0.22;
  const lines = Array.from({ length: rules }, (_, i) => {
    const t = y + ((i + 1) * d) / (rules + 1);
    const [a, b] = [iso([x + 0.18, t, z + h]), iso([x + w - 0.18, t, z + h])];
    return <line key={i} className="sx-rule" x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} />;
  });
  return (
    <Box at={at} size={[w, d, h]} className={className}>
      {lines}
    </Box>
  );
}

/** The ground shadow under an object: the voxels' own ellipse, centred under a footprint of w × d at (x, y). */
export function Shadow({ at, size }: { at: readonly [number, number]; size: readonly [number, number] }) {
  const [x, y] = at;
  const [w, d] = size;
  const [cx, cy] = iso([x + w / 2, y + d / 2, 0]);
  return <ellipse className="sx-shadow" cx={cx} cy={cy + 4} rx={(w + d) * HW * 0.55} ry={(w + d) * HH * 0.55} />;
}

/** A label in the mono face, centred at a grid point (pushed down `dy` px). */
export function Label({ at, dy = 0, className = 'sx-label', children }: { at: P3; dy?: number; className?: string; children: ReactNode }) {
  const [px, py] = iso(at);
  return (
    <text className={className} x={px} y={py + dy} textAnchor="middle">
      {children}
    </text>
  );
}
