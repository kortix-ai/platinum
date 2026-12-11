'use client';

// The /v3 bar, after better-auth.com: a few equal cells split by hairlines (README, Products, Docs, Pricing), GitHub
// stars, and Sign in at the end. Products opens a full-width panel under the bar, in the landing's hairline cells: a
// self-hosting card, then the core products, early access and planned, one line each. Stages come from lib/roadmap.ts and the maturity
// table. A core product jumps to its section on /v3; the others open sign-up or the roadmap. The panel opens on hover
// or click and closes on Escape, on leaving, and on picking an item.

import { useEffect, useRef, useState } from 'react';
import { CaretDown } from '@phosphor-icons/react';
import Art from './art';
import { getLenis } from '../_landing_classic/journey-store';
import { MATURITY } from '../v2/maturity';

const BAR = 60;
const HOME = '/v3';

type Item = { title: string; line: string; href: string; tag?: string };
const COLUMNS: { label: string; core?: boolean; items: Item[] }[] = [
  {
    label: 'Products',
    core: true,
    items: [
      { title: 'Sandboxes', line: 'A micro-VM per agent, running in under a second, from any Docker image.', href: `${HOME}#compute` },
      { title: 'Volumes', line: 'Versioned storage that outlives every sandbox.', href: `${HOME}#storage` },
      { title: 'AI Gateway', line: 'One OpenAI-compatible endpoint for open models.', href: `${HOME}#inference` },
    ],
  },
  {
    label: 'Early access',
    items: [
      { title: 'CI/CD Runners', line: 'GitHub Actions jobs in single-use micro-VMs.', href: `${HOME}#platform` },
      { title: 'Browsers', line: 'Stealth Chromium with residential exit IPs.', href: `${HOME}#platform` },
      { title: 'Apps', line: 'Deploy from Git, blue-green.', href: `${HOME}#platform` },
      { title: 'Workers', line: 'Cloudflare Workers projects on your own hosts.', href: `${HOME}#platform` },
    ].map((i) => ({ ...i, tag: MATURITY[i.title] })),
  },
  {
    label: 'Planned',
    items: [
      { title: 'GPU compute', line: 'Enroll GPU machines as capacity.', href: '/roadmap', tag: 'Planned' },
      { title: 'Inference', line: 'Serve open models on your own GPUs.', href: '/roadmap', tag: 'Planned' },
    ],
  },
];

/** Scroll to a section on this page (the right pane through Lenis, or the window on phones), under the bar. Returns
 *  false when the section is not on this page, so the link navigates instead. */
function jumpTo(id: string): boolean {
  const target = id === 'top' ? null : document.getElementById(id);
  const root = document.querySelector<HTMLElement>('[data-pt-scroll-target]');
  if (!root || (id !== 'top' && !target) || location.pathname !== HOME) return false;
  if (root.scrollHeight - root.clientHeight <= 4) {
    window.scrollTo({ top: target ? window.scrollY + target.getBoundingClientRect().top - BAR : 0, behavior: 'smooth' });
    return true;
  }
  const top = target ? target.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop - BAR : 0;
  const lenis = getLenis();
  if (lenis) lenis.scrollTo(top, { duration: 1.05 });
  else root.scrollTo({ top, behavior: 'smooth' });
  return true;
}

export default function V3Nav({ stars, current }: { stars: string; current: 'readme' | 'pricing' }) {
  const [open, setOpen] = useState(false);
  const [atTop, setAtTop] = useState(true);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // README is the current cell only while the README section is on screen.
  useEffect(() => {
    if (current !== 'readme') return;
    const root = document.querySelector<HTMLElement>('[data-pt-scroll-target]');
    const readme = document.getElementById('readme');
    if (!readme) return;
    const check = () => setAtTop(readme.getBoundingClientRect().bottom > BAR + 120);
    root?.addEventListener('scroll', check, { passive: true });
    window.addEventListener('scroll', check, { passive: true });
    check();
    return () => {
      root?.removeEventListener('scroll', check);
      window.removeEventListener('scroll', check);
    };
  }, [current]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const hold = () => { if (closeTimer.current) clearTimeout(closeTimer.current); };
  const leave = () => { hold(); closeTimer.current = setTimeout(() => setOpen(false), 160); };
  const go = (e: React.MouseEvent, href: string) => {
    setOpen(false);
    const hash = href.startsWith(HOME) ? (href.split('#')[1] ?? 'top') : null;
    if (hash && jumpTo(hash)) e.preventDefault();
  };

  return (
    <nav className="v3-nav pt-frame-b" aria-label="Site">
      <a href={HOME} className="v3-cell" data-active={current === 'readme' && atTop && !open} onClick={(e) => go(e, HOME)}>README</a>

      <div className="v3-menu" onMouseEnter={() => { hold(); setOpen(true); }} onMouseLeave={leave}>
        <button type="button" className="v3-cell" aria-expanded={open} aria-controls="v3-mega" data-active={open} onClick={() => setOpen((o) => !o)}>
          Products <CaretDown size={11} className="v3-caret" />
        </button>
        <div id="v3-mega" className={`v3-mega pt-frame-b${open ? ' is-open' : ''}`}>
          <div className="v3-mega-grid">
            <a href="/docs/self-hosting" className="v3-mega-card pt-fcard" onClick={() => setOpen(false)}>
              <span className="pt-label">Self-host</span>
              <span className="pt-fcard-art v3-mega-art"><Art kind="sandboxes" /></span>
              <span className="v3-mega-card-t">The whole platform on machines you own, one control plane for every host.</span>
              <span className="v3-mega-card-l">Self-hosting guide →</span>
            </a>
            {COLUMNS.map((col) => (
              <div key={col.label} className={`v3-mega-col${col.core ? ' is-core' : ''}`}>
                <div className="pt-label">{col.label}</div>
                {col.items.map((it, i) => (
                  <a key={it.title} href={it.href} className={`v3-mega-item${it.tag === 'Planned' ? ' is-planned' : ''}`} onClick={(e) => go(e, it.href)}>
                    <span className="v3-mega-idx tabular-nums">{String(i + 1).padStart(2, '0')}</span>
                    <span>
                      <span className="v3-mega-t">{it.title}{it.tag && <span className={`v3-tag is-${it.tag.toLowerCase()}`}>{it.tag}</span>}</span>
                      <span className="v3-mega-d">{it.line}</span>
                    </span>
                  </a>
                ))}
              </div>
            ))}
          </div>
        </div>
      </div>

      <a href="/docs" className="v3-cell">Docs</a>
      <a href="/v3/pricing" className="v3-cell" data-active={current === 'pricing' && !open}>Pricing</a>
      <a href="https://github.com/kortix-ai/suna" target="_blank" rel="noopener noreferrer" className="v3-cell is-opt v3-gh" aria-label={`Kortix on GitHub, ${stars} stars`}>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
          <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
        </svg>
        <span className="tabular-nums">{stars}</span>
      </a>
      {/* id: cta-probe swaps "Sign in" for "Dashboard" on a live session */}
      <a id="nav-cta" href="/dashboard#login" className="v3-cta">Sign in <span aria-hidden>→</span></a>
    </nav>
  );
}
