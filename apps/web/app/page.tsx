// Platinum landing — split-screen, sharp edges, off-white metallic primary.
// Server component; interactive bits live in /_landing/* client components.

import './_landing/landing.css';
import LandingCtaProbe from './_landing/cta-probe';
import JourneyMount from './_landing/journey-mount';
import JourneyNoiseBg from './_landing/journey-noise-bg';
import JourneyQuote from './_landing/journey-quote';
import ScaleHud from './_landing/scale-hud';
import RightPane from './_landing/right-pane';
import InstallCode from './_landing/install-code';
import FeatureWords from './_landing/feature-words';
import UseCases from './_landing/use-cases';
import ConsolePreview from './_landing/console-preview';
import Economics from './_landing/economics';
import WheelForwarder from './_landing/wheel-forwarder';

export default function Home() {
  return (
    <div
      className="landing-root"
      style={{ display: 'flex', height: '100vh', overflow: 'hidden' }}
    >
      {/* ─────────────────────────── LEFT (fixed) ─────────────────────────── */}
      <aside
        className="pt-left pt-frame-r"
        style={{
          position: 'relative',
          width: '42%',
          height: '100vh',
          display: 'flex',
          flexDirection: 'column',
          flexShrink: 0,
          overflow: 'hidden',
        }}
      >
        {/* frosted-glass noise backdrop (ours, GrainGradient-based) */}
        <JourneyNoiseBg />
        {/* full-bleed WebGL journey — composites on top, transparent where empty */}
        <JourneyMount />
        {/* subtle depth vignette over the scene */}
        <div className="pt-vignette" style={{ position: 'absolute', inset: 0, zIndex: 2, pointerEvents: 'none' }} />

        {/* scale readout rail — the only on-canvas text */}
        <ScaleHud />

        {/* header: just the wordmark */}
        <header
          className="flex items-center px-8"
          style={{ height: 60, flexShrink: 0, position: 'relative', zIndex: 3 }}
        >
          <a href="/" className="flex items-center gap-3">
            <span className="logo-mark" style={{ width: 12, height: 12 }} />
            <span style={{ color: 'var(--pt-100)', letterSpacing: '0.22em', fontSize: 12 }}>
              PLATINUM
            </span>
          </a>
        </header>

        {/* the journey owns the whole pane */}
        <div style={{ flex: '1 1 auto', minHeight: 0 }} />

        {/* bottom bar — quiet CTA left, scene quote right (same baseline) */}
        <div
          className="px-6 pb-8 sm:px-12 sm:pb-12 flex items-end justify-between"
          style={{ flexShrink: 0, position: 'relative', zIndex: 3, gap: '1.5rem' }}
        >
          <div>
            <a id="hero-cta-primary" href="/dashboard#login" className="pt-cta-quiet" style={{ whiteSpace: 'nowrap' }}>
              Get Started <span style={{ marginLeft: 5 }}>→</span>
            </a>
            {/* probe-managed CTA swap target — kept hidden so the probe's
                classList toggle has something to grab without changing layout. */}
            <a id="hero-signup" href="/dashboard#signup" className="hidden" />
          </div>
          <JourneyQuote />
        </div>

        <LandingCtaProbe />
        <WheelForwarder />
      </aside>

      {/* ───────────────────────── RIGHT (scrollable) ─────────────────────── */}
      <RightPane>
        {/* ── README ───────────────────────────────────────────────────── */}
        <section id="readme" className="px-6 sm:px-10 lg:px-14 py-16" style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">README</span></div>

          <p className="pt-hero-h1">
            <span style={{ color: 'var(--pt-100)' }}>The sandbox cloud for AI agents.</span>
          </p>

          <div className="pt-frame" style={{ maxWidth: 760 }}>
            <InstallCode />
          </div>
        </section>

        {/* ── FEATURES (word list — giant words, gloss on the active row) ── */}
        <section id="features" className="px-6 sm:px-10 lg:px-14 py-16 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">Features</span></div>
          <FeatureWords />
        </section>

        {/* ── USE CASES (what people actually run on Platinum) ─────────── */}
        <section id="usecases" className="px-6 sm:px-10 lg:px-14 py-16 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">Use cases</span></div>
          <h2 className="text-[26px] sm:text-[34px] leading-[1.12] mb-10" style={{ color: 'var(--pt-100)', letterSpacing: '-0.015em' }}>
            What runs on Platinum.
          </h2>
          <UseCases />
        </section>

        {/* ── ACCESS (the product, miniaturised — one fleet, every surface) ── */}
        <section id="access" className="px-6 sm:px-10 lg:px-14 py-16 pt-frame-t">
          <div className="pt-band"><span className="pt-label">Access</span></div>
          <h2 className="text-[26px] sm:text-[34px] leading-[1.12] mb-10" style={{ color: 'var(--pt-100)', letterSpacing: '-0.015em' }}>
            A sandbox in 400ms.
          </h2>
          <ConsolePreview />
        </section>

        {/* ── ECONOMICS (interactive pricing vs the competition) ─────────── */}
        <section id="pricing" className="px-6 sm:px-10 lg:px-14 py-16 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">Economics</span></div>
          <h2 className="text-[26px] sm:text-[34px] leading-[1.12] mb-10" style={{ color: 'var(--pt-100)', letterSpacing: '-0.015em' }}>
            Billed by the second.
          </h2>
          <Economics />
        </section>

        {/* ── GET STARTED ──────────────────────────────────────────────── */}
        <section id="start" className="px-6 sm:px-10 lg:px-14 py-20 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">Get started</span></div>
          <h2 className="text-[26px] sm:text-[33px] leading-[1.08] mb-10" style={{ color: 'var(--pt-100)', letterSpacing: '-0.015em' }}>
            Start building.
          </h2>
          <div className="grid sm:grid-cols-3" style={{ maxWidth: 940, borderTop: '1px solid var(--pt-800)', borderLeft: '1px solid var(--pt-800)' }}>
            {[
              { k: 'Cloud', t: 'Open the dashboard', href: '/dashboard#login', cta: 'Dashboard' },
              { k: 'Migrate', t: 'Switch in an afternoon', href: '/docs', cta: 'Read the docs' },
              { k: 'Enterprise', t: 'Talk to us', href: 'mailto:hello@platinum.dev', cta: 'Get in touch' },
            ].map((c) => (
              <a key={c.k} href={c.href} className="group block p-6 pt-frame-r pt-frame-b" style={{ background: 'var(--pt-950)' }}>
                <div className="pt-label mb-4" style={{ fontSize: 9.5 }}>{c.k}</div>
                <div className="text-[15px] mb-6" style={{ color: 'var(--pt-100)' }}>{c.t}</div>
                <div className="text-[12px] flex items-center gap-1.5" style={{ color: 'var(--pt-300)' }}>{c.cta}<span className="transition-transform group-hover:translate-x-1">→</span></div>
              </a>
            ))}
          </div>
        </section>

        {/* ── final CTA strip (links only, no headline) ────────────────── */}
        <section className="px-6 sm:px-10 lg:px-14 py-10 pt-frame-t flex flex-wrap items-center justify-between gap-3" style={{ fontSize: 12, color: 'var(--pt-500)' }}>
          <a href="/dashboard#login" className="pt-btn-primary">Open dashboard →</a>
          <div className="flex gap-5">
            <a className="hover:text-white" href="/docs">Docs</a>
            <a className="hover:text-white" href="/openapi.json">OpenAPI</a>
            <a className="hover:text-white" href="https://github.com/kubet/platinum/blob/main/DEPLOY.md">Deploy</a>
            <a className="hover:text-white" href="/dashboard">Dashboard</a>
            <a className="hover:text-white" href="/status">Status</a>
          </div>
        </section>
      </RightPane>
    </div>
  );
}
