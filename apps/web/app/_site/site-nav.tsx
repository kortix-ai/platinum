'use client';

// The two interactive parts of the site header (site-header.tsx): the Products disclosure on wide screens and the
// Menu sheet on phones and tablets. Both are disclosures (a button with aria-expanded that shows a list of links),
// not ARIA menus: they hold ordinary links, so Tab moves through them and Escape closes them.
//
// Motion: 220 ms in, 140 ms out, opacity and at most 4 px of travel; with reduced motion the
// panels appear and go without it (site.css).
import { COMING } from '@/lib/coming';
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { START_HERE, STATUS_PATH, type NavLink, type ProductLink } from '@/lib/site-nav';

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

/** First hover waits this long, so a pointer crossing the bar opens nothing. */
const HOVER_INTENT_MS = 80;
/** Leaving the bar and the sheet closes after this grace, so a diagonal exit survives. */
const LEAVE_GRACE_MS = 150;
/** A click this soon after hover opened the menu keeps it open instead of toggling it shut. */
const HOVER_CLICK_GRACE_MS = 400;

/**
 * Wide screens: "Products" opens one full-width sheet under the header, on the bar's own surface. Two unlabelled
 * groups in the page column: the five products (piece, name, one line) and quickstart, pricing, changelog, status. No boxes: rows that fill on hover. A mouse opens it on hover after a short intent delay and it closes a
 * moment after the pointer leaves; a click or a key toggles it, and a key-driven open or close is instant.
 */
export function ProductsMenu({ products, art, current }: {
  products: readonly ProductLink[];
  art: Record<string, ReactNode>;
  current: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [seen, setSeen] = useState(false);
  const [instant, setInstant] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hoverOpenedAt = useRef(0);
  const id = useId();

  const set = useCallback((next: boolean, opts?: { instant?: boolean; refocus?: boolean }) => {
    clearTimeout(timer.current);
    setInstant(opts?.instant ?? false);
    if (next) setSeen(true);
    setOpen(next);
    if (opts?.refocus) button.current?.focus();
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) set(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); set(false, { instant: true, refocus: root.current?.contains(document.activeElement) }); } };
    const onFocus = (e: FocusEvent) => { if (!root.current?.contains(e.target as Node)) set(false, { instant: true }); };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    document.addEventListener('focusin', onFocus);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('focusin', onFocus);
    };
  }, [open, set]);

  const onEnter = (e: React.PointerEvent) => {
    if (e.pointerType !== 'mouse') return;
    clearTimeout(timer.current);
    if (open) return;
    timer.current = setTimeout(() => { hoverOpenedAt.current = Date.now(); set(true); }, HOVER_INTENT_MS);
  };
  const onLeave = (e: React.PointerEvent) => {
    if (e.pointerType !== 'mouse') return;
    clearTimeout(timer.current);
    if (open) timer.current = setTimeout(() => set(false), LEAVE_GRACE_MS);
  };
  const onClick = (e: React.MouseEvent) => {
    // Enter and Space fire a click with detail 0: a key never waits for an animation
    if (e.detail === 0) { set(!open, { instant: true }); return; }
    const justHovered = Date.now() - hoverOpenedAt.current < HOVER_CLICK_GRACE_MS;
    set(open && !justHovered ? false : true);
  };
  const pick = () => set(false, { instant: true });

  return (
    <div ref={root} className="pt-site-products" onPointerEnter={onEnter} onPointerLeave={onLeave}>
      <button
        ref={button}
        type="button"
        className="pt-site-link"
        aria-expanded={open}
        aria-controls={id}
        data-current={current || undefined}
        onClick={onClick}
      >
        Products <Chevron />
      </button>
      <div id={id} className="pt-site-panel" data-open={open || undefined} data-instant={instant || undefined} hidden={!seen}>
        <div className="pt-site-mega">
          <div className="pt-site-mega-group">
            <ul className="pt-site-prods" aria-label="Products">
              {products.map((p) => <ProductRow key={p.id} p={p} art={art[p.id]} onPick={pick} />)}
            </ul>
            <div className="pt-site-coming">
              <span className="pt-site-coming-h">Coming next</span>
              <ul aria-label="Coming next">
                {COMING.map((c) => (
                  <li key={c.t} title={c.d}>
                    {c.t}<span className="pt-site-coming-tag" data-stage={c.stage}>{c.stage === 'Early access' ? 'Early access' : 'Planned'}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
          <div className="pt-site-mega-group">
            <ul className="pt-site-mega-links" aria-label="Start here">
              {[...START_HERE, { id: 'status', label: 'System status', href: STATUS_PATH, line: 'Live state of the API and regions' }].map((l) => (
                <li key={l.id}>
                  <a href={l.href} onClick={pick}>
                    <span className="pt-site-mega-link-t">{l.label}</span>
                    <span className="pt-site-mega-link-s">{l.line}</span>
                  </a>
                </li>
              ))}
            </ul>
          </div>
        </div>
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
