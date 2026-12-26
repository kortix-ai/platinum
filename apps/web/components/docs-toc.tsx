'use client';

// "On this page" for the docs (owner call, 2026-12-05: the bending rail is gone). A head with how far through the
// page the reader is, as a number and a hairline that fills in the accent; then the page's headings, each behind a
// small square: hollow and quiet for a heading out of view, filled in the accent on a tinted row for the headings in
// view, so the current place reads at a glance. Sub-headings step in and take a smaller square. A "Back to top" line
// shows once the reader has scrolled.
//
// It replaces Fumadocs' TOC slot (DocsPage tableOfContent.component) and keeps its container: the same #nd-toc id,
// grid area and sticky classes, so the layout places it exactly where the default one sat.

import { useEffect, useState } from 'react';
import * as Primitive from 'fumadocs-core/toc';
import { TOCScrollArea, useTOCItems } from 'fumadocs-ui/components/toc';

/** How far down the page the reader is, 0–100, from the window's scroll. */
function useReadProgress() {
  const [pct, setPct] = useState(0);
  useEffect(() => {
    let raf = 0;
    const read = () => {
      raf = 0;
      const max = document.documentElement.scrollHeight - window.innerHeight;
      setPct(max > 0 ? Math.round(Math.min(1, Math.max(0, window.scrollY / max)) * 100) : 0);
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(read);
    };
    read();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
    };
  }, []);
  return pct;
}

function Items() {
  const items = useTOCItems();
  return (
    <div className="pt-toc-items">
      {items.map((item) => (
        <Primitive.TOCItem key={item.url} href={item.url} className="pt-toc-link" data-depth={item.depth}>
          <span className="pt-toc-mark" aria-hidden />
          <span className="pt-toc-text">{item.title}</span>
        </Primitive.TOCItem>
      ))}
    </div>
  );
}

export function DocsTOC() {
  const items = useTOCItems();
  const pct = useReadProgress();
  if (items.length === 0) return <div id="nd-toc-placeholder" className="hidden xl:layout:[--fd-toc-width:268px]" />;
  return (
    <div
      id="nd-toc"
      className="sticky top-(--fd-docs-row-1) h-[calc(var(--fd-docs-height)-var(--fd-docs-row-1))] flex flex-col [grid-area:toc] w-(--fd-toc-width) xl:layout:[--fd-toc-width:268px] max-xl:hidden"
    >
      <div className="pt-toc-head">
        <p id="toc-title" className="pt-toc-title">On this page</p>
        <span className="pt-toc-pct" aria-label={`${pct}% read`}>{pct}%</span>
      </div>
      <div className="pt-toc-progress" aria-hidden>
        <span style={{ transform: `scaleX(${pct / 100})` }} />
      </div>
      <TOCScrollArea>
        <Items />
      </TOCScrollArea>
      {pct > 4 ? (
        <a className="pt-toc-top" href="#" onClick={(e) => { e.preventDefault(); window.scrollTo({ top: 0, behavior: 'smooth' }); }}>
          Back to top
        </a>
      ) : null}
    </div>
  );
}
