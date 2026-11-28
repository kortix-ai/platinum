// Platinum landing — split-screen, sharp edges, off-white metallic primary.
// Server component; interactive bits live in /_landing/* client components.

import './_landing/landing.css';
import LandingCtaProbe from './_landing/cta-probe';
import JourneyMount from './_landing/journey-mount';
import JourneyNoiseBg from './_landing/journey-noise-bg';
import JourneyQuote from './_landing/journey-quote';
import ScaleHud from './_landing/scale-hud';
import PlanckTile from './_landing/planck-tile';
import RightPane from './_landing/right-pane';
import LandingNav from './_landing/landing-nav';
import InstallCode from './_landing/install-code';
import FeatureWords from './_landing/feature-words';
import UseCases from './_landing/use-cases';
import Economics from './_landing/economics';
import WheelForwarder from './_landing/wheel-forwarder';
import ThemeToggle from './_landing/theme-toggle';
import BrandMenu from '@/components/brand-menu';
import Faq, { FAQ_ITEMS } from './_landing/faq';
import { highlight } from './_landing/highlight';
import { SNIPPETS, type Tab } from './_landing/snippets';
import { SITE_ORIGIN } from '@/lib/site';
import { hasPosts } from '@/lib/blog-source';
import { formatStars, kortixStars } from '@/lib/github-stars';
import type { Metadata } from 'next';

export const metadata: Metadata = { alternates: { canonical: '/' } };

export default async function Home() {
  const stars = await kortixStars();
  // Shiki runs server-side; the client gets pre-rendered token HTML only.
  const codeHtml = Object.fromEntries(
    await Promise.all(
      (Object.keys(SNIPPETS) as Tab[]).map(async (t) => [t, await highlight(SNIPPETS[t].code, SNIPPETS[t].lang)]),
    ),
  ) as Record<Tab, string>;

  return (
    <div
      className="landing-root"
      style={{ display: 'flex', height: '100vh', overflow: 'hidden' }}
    >
      {/* pre-paint theme restore lives in layout.tsx — one script, all routes */}
      {/* structured data: Organization + SoftwareApplication + FAQ (mirrors FAQ_ITEMS) */}
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify({
            '@context': 'https://schema.org',
            '@graph': [
              {
                '@type': 'Organization',
                '@id': `${SITE_ORIGIN}/#org`,
                name: 'Platinum',
                // "platinum.dev" in search returns other Platinums: the domain name and the public profiles tell
                // search engines which Platinum this is.
                alternateName: 'platinum.dev',
                description: 'The microVM sandbox API for AI agents.',
                url: SITE_ORIGIN,
                parentOrganization: { '@type': 'Organization', name: 'Kortix', url: 'https://kortix.com' },
                sameAs: [
                  'https://github.com/kortix-ai/platinum',
                  'https://x.com/platinumdotdev',
                  'https://pypi.org/project/platinum-sdk/',
                  'https://www.npmjs.com/package/@platinum-dev/sdk',
                ],
              },
              {
                '@type': 'SoftwareApplication',
                '@id': `${SITE_ORIGIN}/#app`,
                name: 'Platinum',
                url: SITE_ORIGIN,
                applicationCategory: 'DeveloperApplication',
                operatingSystem: 'Cloud',
                description:
                  'MicroVM sandboxes for AI agents: running in 0.6 s, stop/resume, snapshot & fork, billed by the second, a third cheaper than other sandbox clouds.',
                offers: {
                  '@type': 'Offer',
                  price: '0.0324',
                  priceCurrency: 'USD',
                  description: '$0.0324 per vCPU-hour + $0.0108 per GiB RAM-hour, billed per second. Egress $0.04 per GiB.',
                },
                provider: { '@id': `${SITE_ORIGIN}/#org` },
              },
              {
                '@type': 'FAQPage',
                '@id': `${SITE_ORIGIN}/#faq`,
                mainEntity: FAQ_ITEMS.map((f) => ({
                  '@type': 'Question',
                  name: f.q,
                  acceptedAnswer: { '@type': 'Answer', text: f.a },
                })),
              },
            ],
          }),
        }}
      />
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
        {/* the last frame: the Planck square becomes the platinum element tile */}
        <PlanckTile />

        {/* scale readout rail — the only on-canvas text */}
        <ScaleHud />

        {/* header: just the wordmark */}
        <header
          className="flex items-center px-8"
          style={{ height: 60, flexShrink: 0, position: 'relative', zIndex: 3 }}
        >
          {/* right-click: copy the logo as SVG, download the kit, open /design-system */}
          <BrandMenu style={{ color: 'var(--pt-100)' }} />
        </header>

        {/* the journey owns the whole pane */}
        <div style={{ flex: '1 1 auto', minHeight: 0 }} />

        {/* bottom bar — quiet CTA left, scene quote right (same baseline) */}
        <div
          className="pt-pane-bar px-6 pb-8 sm:px-12 sm:pb-12 flex items-end justify-between"
          style={{ flexShrink: 0, position: 'relative', zIndex: 3, columnGap: '1.5rem' }}
        >
          <div>
            <a id="hero-cta-primary" href="/dashboard#login" className="pt-btn-ghost">
              Get Started <span style={{ marginLeft: 5 }}>→</span>
            </a>
          </div>
          <div className="flex items-center gap-4" style={{ minWidth: 0 }}>
            <JourneyQuote />
            <ThemeToggle />
          </div>
        </div>

        <LandingCtaProbe />
        <WheelForwarder />
      </aside>

      {/* ───────────────────────── RIGHT (scrollable) ─────────────────────── */}
      <RightPane nav={<LandingNav blog={hasPosts} />}>
        {/* ── README ───────────────────────────────────────────────────── */}
        <section id="readme" className="px-6 sm:px-10 lg:px-14 py-16" style={{ scrollMarginTop: 60 }}>
          <div className="pt-band">
            <span className="pt-label">README</span>
          </div>

          <h1 className="pt-hero-h1">
            <span style={{ color: 'var(--pt-100)' }}>The sandbox cloud for AI agents.</span>
          </h1>

          <p className="text-[15px] leading-relaxed mb-9" style={{ color: 'var(--pt-300)', maxWidth: 660, marginTop: -24 }}>
            Small, powerful computers for AI agents. They're <strong style={{ color: 'var(--pt-100)', fontWeight: 500 }}>running in 0.6 s</strong>,
            stop and resume <strong style={{ color: 'var(--pt-100)', fontWeight: 500 }}>at any time</strong>, and bill by the second.
          </p>

          <div className="pt-frame" style={{ maxWidth: 760 }}>
            <InstallCode html={codeHtml} />
          </div>
        </section>

        {/* ── USE CASES (what people actually run on Platinum) — leads ──── */}
        <section id="usecases" className="px-6 sm:px-10 lg:px-14 py-16 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">Use cases</span></div>
          <h2 className="text-[26px] sm:text-[34px] leading-[1.12] mb-10" style={{ color: 'var(--pt-100)', letterSpacing: '-0.015em' }}>
            What runs on Platinum.
          </h2>
          <UseCases />
        </section>

        {/* ── FEATURES (word list — giant words, gloss on the active row) ── */}
        <section id="features" className="px-6 sm:px-10 lg:px-14 py-16 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">Features</span></div>
          <FeatureWords />
        </section>

        {/* RUNTIME and ACCESS sections PARKED (user, 2026-07-22): duplicative —
            the create-time claim lives in the hero/Boot card, Docker-as-template in
            the install snippets. Components (docker-native.tsx, console-
            preview.tsx) stay in the repo; restore from git history of this
            file if revived. */}

        {/* ── PRICING (interactive pricing vs the competition) ───────────── */}
        <section id="pricing" className="px-6 sm:px-10 lg:px-14 py-16 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">Pricing</span></div>
          <h2 className="text-[26px] sm:text-[34px] leading-[1.12] mb-10" style={{ color: 'var(--pt-100)', letterSpacing: '-0.015em' }}>
            Same sandboxes. <span className="pt-metal">Lower bill.</span>
          </h2>
          <Economics />
        </section>

        {/* ── FAQ (post-pricing objections, mirrored into FAQPage JSON-LD) ── */}
        <section id="faq" className="px-6 sm:px-10 lg:px-14 py-16 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">FAQ</span></div>
          <h2 className="text-[26px] sm:text-[34px] leading-[1.12] mb-10" style={{ color: 'var(--pt-100)', letterSpacing: '-0.015em' }}>
            Common questions.
          </h2>
          <Faq />
        </section>

        {/* ── ABOUT (Built by the Kortix team) — sits just above Get started ── */}
        <section id="about" className="px-6 sm:px-10 lg:px-14 py-16 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">About</span></div>
          {/* full-width team photo (transparent cut-out) — no backdrop, just a
              smooth vertical vignette so it dissolves into the page. team.webp is team.png at 1600px, greyscale,
              alpha kept (sharp: resize 1600, grayscale, webp q80): 65 KB instead of 566 KB, the heaviest file on
              the page, which loaded eagerly although it sits six screens down. Lazy now; width/height reserve its
              box. team.png stays in public/ for links that already point at it. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/team.webp"
            width={1600}
            height={900}
            loading="lazy"
            decoding="async"
            alt="The Kortix team"
            style={{
              width: '100%',
              height: 'auto',
              display: 'block',
              filter: 'grayscale(1) contrast(1.05)',
              // Normal vignette: a soft top fade + a long, smooth bottom fade so the
              // photo transitions cleanly into the page (no ellipse, no sharp edge).
              maskImage:
                'linear-gradient(to bottom, transparent 0%, #000 9%, #000 70%, transparent 100%)',
              WebkitMaskImage:
                'linear-gradient(to bottom, transparent 0%, #000 9%, #000 70%, transparent 100%)',
              maskRepeat: 'no-repeat',
              WebkitMaskRepeat: 'no-repeat',
            }}
          />
          <div className="mt-10">
            <h2 className="text-[26px] sm:text-[32px] leading-[1.1] mb-5" style={{ color: 'var(--pt-100)', letterSpacing: '-0.015em' }}>
              Built by the Kortix team.
            </h2>
            <p className="text-[15px] leading-relaxed" style={{ color: 'var(--pt-300)', maxWidth: 560 }}>
              We ran <strong style={{ color: 'var(--pt-100)', fontWeight: 500 }}>3+ million sandboxes</strong> on
              incumbent providers while building{' '}
              <a href="https://kortix.com" target="_blank" rel="noopener noreferrer" style={{ color: 'var(--pt-100)', textDecoration: 'underline', textUnderlineOffset: 4 }}>Kortix</a>.
              We hit the cost ceiling, so we rebuilt the infrastructure we needed, and it{' '}
              <strong style={{ color: 'var(--pt-100)', fontWeight: 500 }}>runs Kortix in production today</strong>.
            </p>
            <p className="text-[15px] leading-relaxed mt-4" style={{ color: 'var(--pt-300)', maxWidth: 560 }}>
              It&apos;s also how the price works. Platinum is{' '}
              <strong style={{ color: 'var(--pt-100)', fontWeight: 500 }}>Kortix Web Services</strong>. We run this
              infrastructure for ourselves anyway, and productizing it is what lets us charge a third less than the
              others do.
            </p>
            <div className="mt-7 flex flex-wrap gap-2">
              <a href="https://kortix.com" target="_blank" rel="noopener noreferrer" className="px-3.5 py-2 text-[12px] inline-flex items-center gap-2" style={{ border: '1px solid var(--pt-800)', color: 'var(--pt-200)' }}>
                <svg width="14" height="12" viewBox="0 0 30 25" fill="currentColor" aria-hidden>
                  <path d="M25.56 24.916H29.83C29.83 19.63 26.94 15 22.62 12.46C26.94 9.91 29.83 5.29 29.83 0H25.56C25.56 5 21.89 9.19 17.07 10.17V0H12.8V10.17C7.95 9.2 4.3 5.02 4.3 0H0.04C0.04 5.29 2.93 9.91 7.25 12.46C2.93 15 0.04 19.63 0.04 24.916H4.3C4.3 19.9 7.95 15.71 12.8 14.75V24.92H17.07V14.75C21.91 15.71 25.56 19.9 25.56 24.916Z" />
                </svg>
                kortix.com
              </a>
              <a href="https://github.com/kortix-ai/suna" target="_blank" rel="noopener noreferrer" className="px-3.5 py-2 text-[12px] inline-flex items-center gap-2" style={{ border: '1px solid var(--pt-800)', color: 'var(--pt-200)' }}>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                  <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
                </svg>
                Kortix on GitHub · {formatStars(stars)} stars
              </a>
            </div>
          </div>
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
              { k: 'Enterprise', t: 'Talk to us', href: '/contact', cta: 'Get in touch' },
            ].map((c) => (
              <a key={c.k} href={c.href} className="group block p-6 pt-frame-r pt-frame-b" style={{ background: 'var(--pt-950)' }}>
                <div className="pt-label mb-4" style={{ fontSize: 9.5 }}>{c.k}</div>
                <div className="text-[15px] mb-6" style={{ color: 'var(--pt-100)' }}>{c.t}</div>
                <div className="text-[12px] flex items-center gap-1.5" style={{ color: 'var(--pt-300)' }}>{c.cta}<span aria-hidden>→</span></div>
              </a>
            ))}
          </div>
        </section>
      </RightPane>
    </div>
  );
}
