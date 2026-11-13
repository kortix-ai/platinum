'use client';

// The header logo, with a brand menu on right-click (or the context-menu key / Shift+F10): copy the wordmark or
// the mark as SVG, download the logo kit, open the design system. The copied files follow the theme: white on
// the dark site, black on the light one, so a paste lands right on the surface it was copied from. A plain click
// still goes home. Used by every page that carries the PtLogo header (landing, /design-system, /contact).

import { useCallback, useEffect, useRef, useState } from 'react';
import PtLogo from '@/components/pt-logo';
import { BRAND_DIR, DESIGN_SYSTEM_PATH, KIT_ZIP } from '@/lib/brand-kit';
import './brand-menu.css';

type Item = { id: string; label: string; run: () => Promise<void> | void };

function themedSvg(kind: 'wordmark' | 'mark') {
  const light = document.documentElement.getAttribute('data-pt-theme') === 'light';
  return `${BRAND_DIR}/platinum-${kind}-${light ? 'black' : 'white'}.svg`;
}

/** Copy an SVG file's markup. ClipboardItem with a promise keeps Safari's user-gesture window open across the fetch. */
export async function copySvgFile(href: string) {
  const text = () => fetch(href).then((r) => {
    if (!r.ok) throw new Error(`${href}: ${r.status}`);
    return r.text();
  });
  if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text().then((t) => new Blob([t], { type: 'text/plain' })) })]);
      return;
    } catch { /* Firefox before 127 has no promise ClipboardItem: fall through */ }
  }
  await navigator.clipboard.writeText(await text());
}

export default function BrandMenu({ href = '/', style, ariaLabel = 'Platinum home' }: {
  href?: string;
  style?: React.CSSProperties;
  ariaLabel?: string;
}) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const link = useRef<HTMLAnchorElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  const close = useCallback((refocus = false) => {
    setAt(null);
    setDone(null);
    if (refocus) link.current?.focus();
  }, []);

  const items: Item[] = [
    { id: 'wordmark', label: 'Copy wordmark as SVG', run: () => copySvgFile(themedSvg('wordmark')) },
    { id: 'mark', label: 'Copy mark as SVG', run: () => copySvgFile(themedSvg('mark')) },
    { id: 'kit', label: 'Download logo kit', run: () => {
      const a = document.createElement('a');
      a.href = KIT_ZIP;
      a.download = 'platinum-brand-assets.zip';
      a.click();
    } },
  ];

  const run = async (item: Item) => {
    try {
      await item.run();
      setDone(item.id);
      window.setTimeout(() => close(true), 700);
    } catch {
      setDone(`${item.id}:fail`);
    }
  };

  useEffect(() => {
    if (!at) return;
    const first = menu.current?.querySelector<HTMLElement>('[role="menuitem"]');
    first?.focus();
    const onDown = (e: PointerEvent) => { if (!menu.current?.contains(e.target as Node)) close(); };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); close(true); return; }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
      const all = [...(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
      const i = all.indexOf(document.activeElement as HTMLElement);
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? all.length - 1
        : (i + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length;
      e.preventDefault();
      all[next]?.focus();
    };
    const onAway = () => close();
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onAway);
    window.addEventListener('blur', onAway);
    document.addEventListener('scroll', onAway, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onAway);
      window.removeEventListener('blur', onAway);
      document.removeEventListener('scroll', onAway, true);
    };
  }, [at, close]);

  const onContextMenu = (e: React.MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    // The keyboard context-menu key reports 0,0: open under the logo instead.
    const r = e.currentTarget.getBoundingClientRect();
    const x = e.clientX || r.left, y = e.clientY || r.bottom + 6;
    const W = 248, H = 176;
    setDone(null);
    setAt({ x: Math.max(8, Math.min(x, window.innerWidth - W - 8)), y: Math.max(8, Math.min(y, window.innerHeight - H - 8)) });
  };

  return (
    <>
      <a ref={link} href={href} aria-label={ariaLabel} onContextMenu={onContextMenu} style={style} className="pt-brand-link">
        <PtLogo />
      </a>
      {at ? (
        <div ref={menu} role="menu" aria-label="Platinum brand" className="pt-brand-menu" style={{ left: at.x, top: at.y }}>
          {items.map((item) => (
            <button key={item.id} type="button" role="menuitem" className="pt-brand-item" onClick={() => run(item)}>
              <span>{done === item.id ? (item.id === 'kit' ? 'Downloading' : 'Copied') : done === `${item.id}:fail` ? 'Could not copy' : item.label}</span>
            </button>
          ))}
          <div className="pt-brand-sep" role="separator" />
          <a role="menuitem" className="pt-brand-item" href={DESIGN_SYSTEM_PATH}>
            <span>Brand and design system</span><span aria-hidden>→</span>
          </a>
        </div>
      ) : null}
    </>
  );
}
