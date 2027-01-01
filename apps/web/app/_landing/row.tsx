// One row of the cell grid (grid.css): gutter, content, gutter. `bare` drops the content cell's own card, for rows
// whose children are cells themselves (inner grids). `overlay` is drawn across the whole row,
// gutters included (the CTA's stream). Used by the landing and /contact.
import type { ReactNode } from 'react';

export default function Row({ children, bare, id, className, overlay }: { children: ReactNode; bare?: boolean; id?: string; className?: string; overlay?: ReactNode }) {
  return (
    <div className={`pl-row${className ? ` ${className}` : ''}`} id={id}>
      <div className="pl-gut" aria-hidden><div className="pl-cell" /></div>
      <div className="pl-main">{bare ? children : <div className="pl-cell">{children}</div>}</div>
      <div className="pl-gut" aria-hidden><div className="pl-cell" /></div>
      {overlay}
    </div>
  );
}
