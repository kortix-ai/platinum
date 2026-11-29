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
/** How far a bend reaches up the line it leaves and down the line it joins. */
const BEND = 9;

type Rail = { d: string; width: number; height: number; spans: [number, number][] };

/** One path through every heading: straight down beside each, and where the depth changes a smooth S-bend that
 *  leaves the last heading's line at its foot and meets the next one's at its head (vertical at both ends, so it
 *  joins the straight runs without a kink). Each run is drawn once, top to bottom, never retraced. */
function buildRail(container: HTMLElement, items: { url: string; depth: number }[]): Rail | null {
  const segs: { x: number; top: number; bottom: number }[] = [];
  for (const item of items) {
    const a = container.querySelector<HTMLElement>(`a[href="${CSS.escape(item.url)}"]`);
    if (!a) return null;
    segs.push({ x: railX(item.depth) + 0.75, top: a.offsetTop + 6, bottom: a.offsetTop + a.offsetHeight - 6 });
  }
  if (!segs.length) return null;
  let d = `M${segs[0].x} ${segs[0].top}`;
  for (let i = 1; i < segs.length; i++) {
    const p = segs[i - 1];
    const c = segs[i];
    if (p.x === c.x) continue;
    // a long, gentle S: it leaves the last heading's line a little above its foot and meets the next one's a
    // little below its head, so the bend spans the gap and a bit of each line, never a tight kink
    const y0 = Math.max(p.top, p.bottom - BEND);
    const y1 = Math.min(c.bottom, c.top + BEND);
    const k = (y1 - y0) * 0.5;
    d += ` L${p.x} ${y0} C${p.x} ${y0 + k} ${c.x} ${y1 - k} ${c.x} ${y1}`;
  }
  const last = segs[segs.length - 1];
  d += ` L${last.x} ${last.bottom}`;
  return {
    d,
    width: Math.max(...segs.map((s) => s.x)) + 2,
    height: last.bottom + 2,
    spans: segs.map((s) => [s.top, s.bottom]),
  };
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
