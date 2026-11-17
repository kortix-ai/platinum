'use client';

// Docs tables sit in a box that scrolls sideways (the classes of fumadocs' own Table). A box that scrolls must be
// reachable from the keyboard (WCAG 2.1.1): Safari never focuses a scroller by itself, and axe flagged the box on 32 prod
// docs pages (scrollable-region-focusable, 2026-11-15). The box becomes a named, focusable region only while its
// table overflows it, so a table that fits adds no tab stop. The rows stay server-rendered children.
import { useEffect, useRef, useState, type ComponentProps } from 'react';

export function ScrollTable(props: ComponentProps<'table'>) {
  const ref = useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = useState(false);

  useEffect(() => {
    const box = ref.current;
    if (!box) return;
    const measure = () => setScrolls(box.scrollWidth > box.clientWidth + 1 || box.scrollHeight > box.clientHeight + 1);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(box);
    if (box.firstElementChild) ro.observe(box.firstElementChild);
    return () => ro.disconnect();
  }, []);

  return (
    <div
      ref={ref}
      className="relative overflow-auto prose-no-margin my-6 pt-table-scroll"
      {...(scrolls ? { tabIndex: 0, role: 'region', 'aria-label': 'Table, scrolls sideways' } : {})}
    >
      <table {...props} />
    </div>
  );
}
