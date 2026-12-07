'use client';

// The /blog topic tabs and the grid they filter. "All" shows every post after the featured one (it already leads the
// page); a topic shows every post with that tag. The cards are rendered on the server and handed in as nodes, so
// this only chooses which to show. The tabs are a tablist the arrow keys move along.
import { Row } from './blog-row';
import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

export function BlogFilter({ tabs, items }: {
  tabs: string[];
  items: { tags: string[]; featured: boolean; card: ReactNode }[];
}) {
  const [tab, setTab] = useState('all');
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const all = ['all', ...tabs];
  const shown = items.filter((it) => (tab === 'all' ? !it.featured : it.tags.includes(tab)));

  const onKey = (e: KeyboardEvent, i: number) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = (i + step + all.length) % all.length;
    setTab(all[next]);
    refs.current[next]?.focus();
  };

  return (
    <>
      <Row wide>
        <div className="pl-cell pt-bl-tabs-cell">
          <div className="pt-bl-tabs" role="tablist" aria-label="Blog topics">
            {all.map((t, i) => (
              <button
                key={t} ref={(el) => { refs.current[i] = el; }} type="button" role="tab" id={`pt-bl-tab-${t}`}
                aria-selected={tab === t} aria-controls="pt-bl-grid" tabIndex={tab === t ? 0 : -1}
                className="pt-bl-tab" onClick={() => setTab(t)} onKeyDown={(e) => onKey(e, i)}
              >
                <span>{t.replace(/-/g, ' ')}</span>
              </button>
            ))}
          </div>
        </div>
      </Row>
      {shown.length > 0 ? (
        <Row>
          <div className="pt-bl-gridwrap" id="pt-bl-grid" role="tabpanel" aria-labelledby={`pt-bl-tab-${tab}`}>
            <h2 className="sr-only">More articles</h2>
            <div className="pt-bl-grid">
              {shown.map((it, i) => <div key={i} className="pt-bl-slot">{it.card}</div>)}
              {/* empty cells close a short last row, so the grid never ends in a bare patch of seam: as many as the
                  three-column row needs, and as many as the two-column one does (CSS shows the right ones) */}
              {Array.from({ length: Math.max((3 - (shown.length % 3)) % 3, shown.length % 2) }, (_, i) => (
                <div key={`f${i}`} className="pt-bl-slot pt-bl-fill" aria-hidden
                  data-f3={i < (3 - (shown.length % 3)) % 3 || undefined} data-f2={i < shown.length % 2 || undefined}>
                  <div className="pt-bl-card" />
                </div>
              ))}
            </div>
          </div>
        </Row>
      ) : null}
    </>
  );
}
