'use client';

// The two interactive parts of the site header (site-header.tsx): the Products disclosure on wide screens and the
// Menu sheet on phones and tablets. Both are disclosures (a button with aria-expanded that shows a list of links),
// not ARIA menus: they hold ordinary links, so Tab moves through them and Escape closes them.
//
// Motion: 220 ms in, 140 ms out, opacity and at most 4 px of travel; with reduced motion the
// panels appear and go without it (site.css).
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { NavLink, ProductLink } from '@/lib/site-nav';

/**
 * One product row: the product's voxel piece (the live drawing, server-rendered, passed in, in the bright tier the
 * 404 rests in, `.pt-nf-art` tones, so it reads small in both themes) and its name. The wide Products panel adds the
 * one-liner; the phone sheet (`compact`) shows the piece and the name only, so the list stays short.
 */
function ProductRow({ p, art, compact, onPick }: { p: ProductLink; art?: ReactNode; compact?: boolean; onPick?: () => void }) {
  return (
    <li>
      <a className={compact ? 'pt-site-prod pt-site-prod-compact' : 'pt-site-prod'} href={p.href} onClick={onPick}>
        {art ? <span className="pt-site-prod-art pt-nf-art" aria-hidden>{art}</span> : <span aria-hidden />}
        <span className="pt-site-prod-t">
          <span className="pt-site-prod-name">{p.label}</span>
          {compact ? null : <span className="pt-site-prod-line">{p.line}</span>}
        </span>
      </a>
    </li>
  );
}

function Chevron() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="square" aria-hidden>
      <path d="M2 3.5 5 6.5 8 3.5" />
    </svg>
  );
}

/** Wide screens: "Products" opens the five products under the header. */
export function ProductsMenu({ products, art, current }: {
  products: readonly ProductLink[];
  art: Record<string, ReactNode>;
  current: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [seen, setSeen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) button.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) close(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); close(true); } };
    const onFocus = (e: FocusEvent) => { if (!root.current?.contains(e.target as Node)) close(false); };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    document.addEventListener('focusin', onFocus);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('focusin', onFocus);
    };
  }, [open, close]);

  return (
    <div ref={root} className="pt-site-products">
      <button
        ref={button}
        type="button"
        className="pt-site-link"
        aria-expanded={open}
        aria-controls={id}
        data-current={current || undefined}
        onClick={() => { setSeen(true); setOpen((o) => !o); }}
      >
        Products <Chevron />
      </button>
      <div id={id} className="pt-site-panel" data-open={open || undefined} hidden={!seen}>
        <ul className="pt-site-prods">
          {products.map((p) => <ProductRow key={p.id} p={p} art={art[p.id]} onPick={() => close(false)} />)}
        </ul>
      </div>
    </div>
  );
}

/** Below 1024 px: one Menu button opens every link, then Sign in and Start building, as a sheet under the header. */
export function MobileMenu({ products, art, links, current, signIn, start }: {
  products: readonly ProductLink[];
  art: Record<string, ReactNode>;
  links: readonly NavLink[];
  current: string;
  signIn: NavLink;
  start: NavLink;
}) {
  const [open, setOpen] = useState(false);
  const [seen, setSeen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();

  useEffect(() => {
    if (!open) return;
    const html = document.documentElement;
    const before = html.style.overflow;
    html.style.overflow = 'hidden';   // the page behind the sheet does not scroll
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); setOpen(false); button.current?.focus(); }
    };
    const wide = window.matchMedia('(min-width: 1024px)');
    const onWide = () => { if (wide.matches) setOpen(false); };
    document.addEventListener('keydown', onKey);
    wide.addEventListener('change', onWide);
    return () => {
      html.style.overflow = before;
      document.removeEventListener('keydown', onKey);
      wide.removeEventListener('change', onWide);
    };
  }, [open]);

  const pick = () => setOpen(false);
  return (
    <>
      <button
        ref={button}
        type="button"
        className="pt-site-menu-btn"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => { setSeen(true); setOpen((o) => !o); }}
      >
        <span className="pt-site-menu-icon" data-open={open || undefined} aria-hidden><span /><span /></span>
        <span className="sr-only">{open ? 'Close menu' : 'Menu'}</span>
      </button>
      <div id={id} className="pt-site-sheet" data-open={open || undefined} hidden={!seen}>
        <nav aria-label="Site">
          <p className="pt-label pt-site-sheet-h">Products</p>
          <ul className="pt-site-prods">
            {products.map((p) => <ProductRow key={p.id} p={p} art={art[p.id]} compact onPick={pick} />)}
          </ul>
          <ul className="pt-site-sheet-links">
            {links.map((l) => (
              <li key={l.id}>
                <a href={l.href} aria-current={current === l.id ? 'page' : undefined} onClick={pick}>{l.label}</a>
              </li>
            ))}
          </ul>
          <div className="pt-site-sheet-cta">
            <a className="pt-btn-secondary" href={signIn.href} onClick={pick}>{signIn.label}</a>
            <a className="pt-btn-primary" href={start.href} onClick={pick}>{start.label}</a>
          </div>
        </nav>
      </div>
    </>
  );
}
