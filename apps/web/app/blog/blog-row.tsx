// One row of the /blog cell grid (app/_landing/grid.css): gutter, content, gutter. `wide` hides the gutters below
// 1024 px, as the head and the tabs do; the feature and the cards keep thin gutters at every width. Shared by the
// server page and the client filter (blog-filter.tsx), so it holds no state.
import type { ReactNode } from 'react';

export function Row({ children, wide, className }: { children: ReactNode; wide?: boolean; className?: string }) {
  const gut = wide ? 'pl-gut pt-bl-gut-lg' : 'pl-gut';
  return (
    <div className={`pl-row pt-bl-row${wide ? ' pt-bl-row-wide' : ''}${className ? ` ${className}` : ''}`}>
      <div className={gut} aria-hidden><div className="pl-cell" /></div>
      <div className="pl-main">{children}</div>
      <div className={gut} aria-hidden><div className="pl-cell" /></div>
    </div>
  );
}

