'use client';

// The Supply shell, in the brand's own clothes: ink, a translucent header with
// the PLATINUM supply lockup centred, the page, a clean link footer and the
// site's reveal footer underneath. Everything is sold out, so the bag only says
// so; nothing can be added.

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { Wordmark } from '../_kit/mark';
import RevealFooter from '../_kit/reveal-footer';

export default function SupplyShell({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const path = usePathname();
  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [open]);

  return (
    <div className="bb book sp" data-type="hybrid">
      <div className="reveal-page">
        <header className="sp-head">
          <nav className="sp-nav">
            <Link href="/brand/supply" data-on={path === '/brand/supply' ? 1 : 0}>Shop</Link>
            <Link href="/brand/supply/files" data-on={path === '/brand/supply/files' ? 1 : 0}>Print files</Link>
          </nav>
          <Link href="/brand/supply" className="sp-logo" aria-label="PLATINUM Supply"><Wordmark size={13} suffix="supply" /></Link>
          <button className="sp-cart" onClick={() => setOpen(true)} aria-label="Bag">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden>
              <path d="M5 8h14l-1.2 12.5H6.2L5 8Z" /><path d="M9 8V6.5a3 3 0 0 1 6 0V8" />
            </svg>
          </button>
        </header>
        <div className="sp-body">{children}</div>
        <footer className="sp-foot">
          <div className="sp-foot-links">
            <Link href="/brand/supply">Shop</Link>
            <Link href="/brand/supply/files">Print files</Link>
            <Link href="/brand">Brand</Link>
            <Link href="/">platinum.dev</Link>
            <Link href="/contact">Contact</Link>
          </div>
          <div className="sp-foot-meta">Platinum Supply · Every print drawn in code</div>
        </footer>
      </div>
      <RevealFooter base={false} />

      <div className="sp-scrim" data-open={open ? 1 : 0} onClick={() => setOpen(false)} />
      <aside className="sp-drawer" data-open={open ? 1 : 0} aria-hidden={!open} aria-label="Bag">
        <div className="sp-drawer-head">
          <span className="sp-drawer-title">Bag</span>
          <button className="sp-x" onClick={() => setOpen(false)} aria-label="Close">Close</button>
        </div>
        <div className="sp-empty">
          <p className="sp-empty-h">Everything is sold out.</p>
          <p>Every piece is gone. The next drop is in the works.</p>
          <Link href="/contact" className="sp-link" onClick={() => setOpen(false)}>Ask about the next drop →</Link>
        </div>
      </aside>
      <style>{SUPPLY_CSS}</style>
    </div>
  );
}

const SUPPLY_CSS = `
.bb.sp { min-height: 100vh; }
.bb.sp .reveal-page { min-height: 100vh; display: flex; flex-direction: column; }
.bb .sp-head { position: sticky; top: 0; z-index: 30; display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; height: 68px; padding: 0 clamp(16px, 4vw, 56px);
  background: rgba(11,11,13,.62); backdrop-filter: blur(14px) saturate(140%); -webkit-backdrop-filter: blur(14px) saturate(140%); }
.bb .sp-nav { display: flex; gap: 26px; }
.bb .sp-nav a { font: 400 11px var(--mono); letter-spacing: .12em; text-transform: uppercase; color: var(--mute); transition: color .15s; }
.bb .sp-nav a[data-on='1'], .bb .sp-nav a:hover { color: var(--paper); }
.bb .sp-logo { color: var(--paper); justify-self: center; }
.bb .sp-cart { justify-self: end; display: grid; place-items: center; width: 40px; height: 40px; background: none; border: 0; color: var(--fg); cursor: pointer; }
.bb .sp-cart:hover { color: var(--paper); }
@media (max-width: 640px) {
  .bb .sp-head { grid-template-columns: auto 1fr auto; height: 60px; gap: 12px; }
  .bb .sp-nav { gap: 14px; }
  .bb .sp-nav a:nth-child(2) { display: none; }
  .bb .sp-logo { justify-self: center; zoom: .7; }
}
.bb .sp-body { flex: 1; }
.bb .sp-foot { margin-top: 140px; padding: 40px clamp(16px, 4vw, 56px) 56px; border-top: 1px solid var(--hair); display: flex; flex-wrap: wrap; justify-content: space-between; gap: 16px 32px; }
.bb .sp-foot-links { display: flex; flex-wrap: wrap; gap: 26px; }
.bb .sp-foot-links a { font: 400 11px var(--mono); letter-spacing: .12em; text-transform: uppercase; color: var(--dim); }
.bb .sp-foot-links a:hover { color: var(--paper); }
.bb .sp-foot-meta { font: 400 11px var(--mono); letter-spacing: .08em; color: var(--mute); }

.bb .sp-scrim { position: fixed; inset: 0; z-index: 40; background: rgba(0,0,0,.5); opacity: 0; pointer-events: none; transition: opacity .2s; }
.bb .sp-scrim[data-open='1'] { opacity: 1; pointer-events: auto; }
.bb .sp-drawer { position: fixed; top: 0; right: 0; bottom: 0; z-index: 41; width: min(400px, 100vw); background: #0e0e11; border-left: 1px solid var(--hair); display: flex; flex-direction: column; transform: translateX(100%); transition: transform .25s cubic-bezier(.2,.7,.2,1); }
.bb .sp-drawer[data-open='1'] { transform: none; }
.bb .sp-drawer-head { display: flex; justify-content: space-between; align-items: center; height: 64px; padding: 0 24px; border-bottom: 1px solid var(--hair); }
.bb .sp-drawer-title { font: 400 11px var(--mono); letter-spacing: .12em; text-transform: uppercase; color: var(--paper); }
.bb .sp-x, .bb .sp-link { background: none; border: 0; cursor: pointer; font: 400 12px var(--mono); color: var(--dim); padding: 0; }
.bb .sp-x:hover, .bb .sp-link:hover { color: var(--paper); }
.bb .sp-empty { padding: 32px 24px; font: 400 14px/1.6 var(--sans); color: var(--dim); }
.bb .sp-empty p { margin: 0 0 14px; }
.bb .sp-empty-h { font: 400 20px/1.3 var(--display) !important; letter-spacing: -0.02em; color: var(--paper); }

.bb .pv-loading { background-image: linear-gradient(110deg, transparent 40%, rgba(255,255,255,.18) 50%, transparent 60%); background-size: 200% 100%; animation: sp-shim 1.4s linear infinite; }
@keyframes sp-shim { to { background-position: -200% 0; } }
`;
