// 404 — the root not-found, which Next also serves for any unmatched URL.
// Built on the landing design system (.landing-root), so it inherits the
// platinum tokens, the mono/Inter split, sharp edges and the light/dark flip
// for free; the hero is the voxel "404" whose zero is missing (NotFoundArt).
// Minimal by design: one illustration, one line, two ways out.

import './_landing/landing.css';
import { NotFoundArt } from './_landing/feature-art';
import ThemeToggle from './_landing/theme-toggle';
import PathReadout from './_404/path-readout';
import PtLogo from '@/components/pt-logo';

export const metadata = { title: 'Page not found' };

export default function NotFound() {
  return (
    <div className="landing-root" style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column' }}>
      <header
        className="pt-frame-b"
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', height: 60, padding: '0 28px', flexShrink: 0 }}
      >
        <a href="/" style={{ color: 'var(--pt-100)' }}>
          <PtLogo />
        </a>
        <ThemeToggle />
      </header>

      <main
        style={{
          flex: '1 0 auto',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          textAlign: 'center',
          padding: '48px 24px 88px',
          gap: 0,
        }}
      >
        <div className="pt-nf-art" style={{ width: '100%', maxWidth: 420 }}>
          <NotFoundArt />
        </div>

        <div className="pt-label" style={{ marginTop: 26 }}>Error 404</div>

        <h1 className="pt-metal" style={{ fontSize: 'clamp(26px, 3vw, 34px)', lineHeight: 1.15, letterSpacing: '-0.015em', margin: '14px 0 0' }}>
          Page not found.
        </h1>

        <p style={{ color: 'var(--pt-300)', fontSize: 15, lineHeight: 1.6, margin: '12px 0 0', maxWidth: 460 }}>
          This URL does not match a page on Platinum.
        </p>

        {/* full-width row so the chip's max-width:100% has something to
            resolve against — a bare centred flex item is max-content wide and
            a long path would run off a phone screen */}
        <div style={{ marginTop: 22, width: '100%', display: 'flex', justifyContent: 'center' }}>
          <PathReadout />
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 10, marginTop: 26 }}>
          <a href="/" className="pt-btn-primary">Back home</a>
          <a href="/docs" className="pt-btn-secondary">Read the docs</a>
        </div>
      </main>
    </div>
  );
}
