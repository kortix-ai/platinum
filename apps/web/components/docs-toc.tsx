'use client';

// "On this page" for the docs: a list of the page's headings beside one continuous rail. The rail follows the
// headings' depth, so it curves in under a sub-heading and back out after it, and the curves are smooth (cubic
// bends, not the straight jogs Fumadocs draws). The part of the rail beside the headings in view is drawn in the
// accent, and that highlight slides along the rail as the page scrolls.
//
// It replaces Fumadocs' TOC slot (DocsPage tableOfContent.component) and keeps its container: the same #nd-toc id,
// grid area and sticky classes, so the layout places it exactly where the default one sat.

import { useCallback, useEffect, useRef, useState } from 'react';
import * as Primitive from 'fumadocs-core/toc';
import { TOCScrollArea, useTOCItems } from 'fumadocs-ui/components/toc';

/** The rail's x for a heading depth, and the text indent that sits right of it. */
const railX = (depth: number) => (depth <= 2 ? 6 : depth === 3 ? 18 : 30);
const indent = (depth: number) => railX(depth) + 14;
/** How far a bend reaches above and below the gap between two headings of different depth. */
const BEND = 10;

type Rail = { d: string; width: number; height: number; spans: [number, number][] };

/** One path through every heading: straight down beside each, a smooth S-bend where the depth changes. */
function buildRail(container: HTMLElement, items: { url: string; depth: number }[]): Rail | null {
  const spans: [number, number][] = [];
  let d = '';
  let width = 0;
  let height = 0;
  let prev: { x: number; bottom: number } | null = null;
  for (const item of items) {
    const a = container.querySelector<HTMLElement>(`a[href="${CSS.escape(item.url)}"]`);
    if (!a) return null;
    const top = a.offsetTop + 4;
    const bottom = a.offsetTop + a.offsetHeight - 4;
    const x = railX(item.depth) + 0.5;
    spans.push([top, bottom]);
    width = Math.max(width, x + 2);
    height = Math.max(height, bottom);
    if (!prev) {
      d = `M${x} ${top} L${x} ${bottom}`;
    } else if (prev.x === x) {
      d += ` L${x} ${bottom}`;
    } else {
      // leave the last heading's line a little early and join this one a little late, so the bend has room
      const y0 = Math.max(prev.bottom - BEND, spans[spans.length - 2][0]);
      const y1 = Math.min(top + BEND, bottom);
      const mid = (y0 + y1) / 2;
      d += ` L${prev.x} ${y0} C${prev.x} ${mid} ${x} ${mid} ${x} ${y1} L${x} ${bottom}`;
    }
    prev = { x, bottom };
  }
  return d ? { d, width, height, spans } : null;
}

function FlowRail({ rail }: { rail: Rail }) {
  const items = useTOCItems();
  const active = Primitive.useActiveAnchors();
  // the accent covers the rail from the first heading in view to the last
  const idx = items.map((it, i) => (active.includes(it.url.slice(1)) ? i : -1)).filter((i) => i >= 0);
  const top = idx.length ? rail.spans[idx[0]]?.[0] ?? 0 : 0;
  const bottom = idx.length ? rail.spans[idx[idx.length - 1]]?.[1] ?? 0 : 0;
  return (
    <svg
      className="pt-toc-rail"
      width={rail.width}
      height={rail.height}
      viewBox={`0 0 ${rail.width} ${rail.height}`}
      aria-hidden
    >
      <path d={rail.d} className="pt-toc-rail-base" />
      <path
        d={rail.d}
        className="pt-toc-rail-on"
        style={{ clipPath: `polygon(0 ${top}px, 100% ${top}px, 100% ${bottom}px, 0 ${bottom}px)` }}
      />
    </svg>
  );
}

function FlowItems() {
  const items = useTOCItems();
  const ref = useRef<HTMLDivElement | null>(null);
  const [rail, setRail] = useState<Rail | null>(null);
  const measure = useCallback(() => {
    if (ref.current && ref.current.clientHeight > 0) setRail(buildRail(ref.current, items));
  }, [items]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, [measure]);
  return (
    <div ref={ref} className="pt-toc-items">
      {rail ? <FlowRail rail={rail} /> : null}
      {items.map((item) => (
        <Primitive.TOCItem
          key={item.url}
          href={item.url}
          className="pt-toc-link"
          data-depth={item.depth}
          style={{ paddingInlineStart: indent(item.depth) }}
        >
          {item.title}
        </Primitive.TOCItem>
      ))}
    </div>
  );
}

export function DocsTOC() {
  const items = useTOCItems();
  if (items.length === 0) return <div id="nd-toc-placeholder" className="hidden xl:layout:[--fd-toc-width:268px]" />;
  return (
    <div
      id="nd-toc"
      className="sticky top-(--fd-docs-row-1) h-[calc(var(--fd-docs-height)-var(--fd-docs-row-1))] flex flex-col [grid-area:toc] w-(--fd-toc-width) xl:layout:[--fd-toc-width:268px] max-xl:hidden"
    >
      <p id="toc-title" className="pt-toc-title">On this page</p>
      <TOCScrollArea>
        <FlowItems />
      </TOCScrollArea>
    </div>
  );
}
