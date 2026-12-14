// Platinum landing — split-screen, sharp edges, off-white metallic primary.
// Server component; interactive bits live in /_landing_classic/* client components.

import './_landing_classic/landing.css';
import './_landing_classic/mx.css';
import LandingCtaProbe from './_landing_classic/cta-probe';
import JourneyMount from './_landing_classic/journey-mount';
import JourneyNoiseBg from './_landing_classic/journey-noise-bg';
import JourneyQuote from './_landing_classic/journey-quote';
import ScaleHud from './_landing_classic/scale-hud';
import RightPane from './_landing_classic/right-pane';
import InstallCode from './_landing_classic/install-code';
import Products from './_landing_classic/products';
import { CopyPromptButton, CopyPromptHotkey, PromptBox } from './_landing_classic/copy-prompt';
import Platform from './_landing_classic/platform';
import ProductSection from './_landing_classic/product-section';
import { WORKLOADS } from './_landing_classic/workloads-data';
import WheelForwarder from './_landing_classic/wheel-forwarder';
import ThemeToggle from './_landing_classic/theme-toggle';
import BrandMenu from './_landing_classic/brand-menu';
import { jetbrainsStack, jetbrainsVariables } from './_landing_classic/fonts/jetbrains-mono';
import Faq, { FAQ_ITEMS } from './_landing_classic/faq';
import { highlight } from './_landing_classic/highlight';
import { SNIPPETS, type Tab } from './_landing_classic/snippets';
import { SITE_ORIGIN } from '@/lib/site';
import { hasPosts } from '@/lib/blog-source';
import type { Metadata } from 'next';

export const metadata: Metadata = { alternates: { canonical: '/' } };

export default async function Home() {
  // Shiki runs server-side; the client gets pre-rendered token HTML only.
  const codeHtml = Object.fromEntries(
    await Promise.all(
      (Object.keys(SNIPPETS) as Tab[]).map(async (t) => [t, await highlight(SNIPPETS[t].code, SNIPPETS[t].lang)]),
    ),
  ) as Record<Tab, string>;
  const workloadHtml = Object.fromEntries(
    await Promise.all(WORKLOADS.map(async (w) => [w.id, await highlight(w.code, w.lang)])),
  ) as Record<string, string>;

  return (
    <div
      // The classic landing (restored 2026-11-30) keeps its own face: JetBrains Mono, scoped to this page, as the
      // site set it on <html> before the Obel Mono brand pass.
      className={`landing-root ${jetbrainsVariables}`}
      style={{
        display: 'flex', height: '100vh', overflow: 'hidden',
        ['--font-jetbrains' as string]: jetbrainsStack,
        ['--font-mono' as string]: "var(--font-jetbrains), 'IBM Plex Mono', ui-monospace, Menlo, monospace",
      }}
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
                  'MicroVM sandboxes for AI agents: running in under a second, stop/resume, snapshot & fork, billed by the second, a third cheaper than other sandbox clouds.',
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
            <CopyPromptButton quiet id="hero-cta-primary" />
          </div>
          <div className="flex items-center gap-4" style={{ minWidth: 0 }}>
            <JourneyQuote />
            <ThemeToggle />
          </div>
        </div>

        <LandingCtaProbe />
        <CopyPromptHotkey />
        <WheelForwarder />
      </aside>

      {/* ───────────────────────── RIGHT (scrollable) ─────────────────────── */}
      <RightPane blog={hasPosts}>
        {/* ── HERO (Modal-style: headline, line, two buttons, then the products as rows) ── */}
        <section id="readme" className="px-6 sm:px-10 lg:px-14 pt-20 pb-16" style={{ scrollMarginTop: 60 }}>
          <div className="mx-eyebrow mb-6"><b>●</b>&nbsp; Open source · Self-hosted or hosted</div>
          <h1 className="mx-h1" style={{ maxWidth: 860 }}>
            Building blocks for AI infrastructure.
            <span className="mx-h1-sub">In your cloud or ours.</span>
          </h1>
          <p className="mx-sub mt-6" style={{ maxWidth: 620 }}>
            The self-hosted sandbox cloud for AI agents: micro-VM sandboxes, volumes, browsers, CI runners and
            an AI gateway, on one API.
          </p>
          <div className="mt-9 flex flex-wrap gap-3">
            <CopyPromptButton />
            <a href="/docs" className="mx-btn mx-btn-ghost">Read the docs</a>
            <a href="https://github.com/kortix-ai/platinum" target="_blank" rel="noopener noreferrer" className="mx-btn mx-btn-ghost">Self-host it</a>
          </div>
          <div className="mx-rows mt-14" style={{ maxWidth: 900 }}>
            {WORKLOADS.map((w) => (
              <a key={w.id} href={w.href} className="mx-row">
                <span className="mx-row-name">{w.name}</span>
                <span className="mx-row-line">{w.title}</span>
                <span className="mx-row-arrow" aria-hidden>→</span>
              </a>
            ))}
          </div>
        </section>

        {/* ── PRODUCTS: an intro, one section per available product, then early access + planned ── */}
        <section id="products" className="px-6 sm:px-10 lg:px-14 pt-20 pb-4 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="mx-eyebrow mb-4">Products</div>
          <h2 className="mx-h2" style={{ maxWidth: 760 }}>Everything an agent needs to do real work.</h2>
          <p className="mx-sub mt-4" style={{ maxWidth: 620 }}>
            One platform, one API and one bill. Every product runs in its own hardware-isolated micro-VM.
          </p>
        </section>
        {WORKLOADS.map((w) => <ProductSection key={w.id} w={w} html={workloadHtml[w.id]} />)}
        <section id="more" className="px-6 sm:px-10 lg:px-14 py-20 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="mx-eyebrow mb-4">More products</div>
          <h2 className="mx-h2" style={{ maxWidth: 760 }}>Coming next.</h2>
          <p className="mx-sub mt-4 mb-10" style={{ maxWidth: 640 }}>
            Early access products are shipped and turned on per organization. Planned ones are not built yet.
          </p>
          <Products />
        </section>

        {/* ── PLATFORM (numbered cards: what every product shares) ──────── */}
        <section id="platform" className="px-6 sm:px-10 lg:px-14 py-20 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="mx-eyebrow mb-4">Vision</div>
          <h2 className="mx-h2" style={{ maxWidth: 760 }}>The sovereign compute provider.</h2>
          <p className="mx-sub mt-4 mb-10" style={{ maxWidth: 660 }}>
            We are building Platinum to be the sovereign compute provider: a whole cloud for AI that you can own and
            run yourself, from one server to a fleet of CPU and GPU machines, with no hyperscaler underneath. Use it
            on our machines today, and move it onto yours whenever you want.
          </p>
          <Platform />
        </section>

        {/* The Features word grid (feature-words.tsx) gave way to Platform (2026-12-14); RUNTIME and ACCESS stay
            PARKED (user, 2026-07-22). The components stay in the repo; restore from git history of this file. */}

        {/* ── PRICING teaser: the rates themselves and the calculator live on /pricing ── */}
        <section id="pricing" className="px-6 sm:px-10 lg:px-14 py-20 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="mx-eyebrow mb-4">Pricing</div>
          <h2 className="mx-h2" style={{ maxWidth: 760 }}>Pay for the seconds it runs.</h2>
          <p className="mx-sub mt-4" style={{ maxWidth: 620 }}>
            A third under other sandbox clouds. A stopped sandbox bills only its disk. Self-hosting is free.
          </p>
          <div className="grid sm:grid-cols-3 mt-10" style={{ borderTop: '1px solid var(--pt-800)', borderLeft: '1px solid var(--pt-800)', maxWidth: 940 }}>
            {[
              { k: 'vCPU', v: '$0.0324', u: 'per vCPU-hour' },
              { k: 'RAM', v: '$0.0108', u: 'per GiB-hour' },
              { k: 'Disk', v: '$0.0526', u: 'per GB-month' },
            ].map((r) => (
              <div key={r.k} className="p-6 pt-frame-r pt-frame-b" style={{ background: 'var(--pt-950)' }}>
                <div className="mx-card-label">{r.k}</div>
                <div className="mx-price tabular-nums mt-3">{r.v}</div>
                <div className="mx-feature-d">{r.u}</div>
              </div>
            ))}
          </div>
          <a href="/pricing" className="mx-link mt-8">See every price and the calculator <span aria-hidden>→</span></a>
        </section>

        {/* ── FAQ (post-pricing objections, mirrored into FAQPage JSON-LD) ── */}
        <section id="faq" className="px-6 sm:px-10 lg:px-14 py-20 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="mx-eyebrow mb-4">FAQ</div>
          <h2 className="mx-h2 mb-10">Common questions.</h2>
          <Faq />
        </section>

        {/* ── ABOUT (Built by the Kortix team) — sits just above Get started ── */}
        <section id="about" className="px-6 sm:px-10 lg:px-14 py-20 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="mx-eyebrow mb-6">About</div>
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
            <h2 className="mx-h2 mb-5">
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
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
                  <path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6M15 3h6v6M10 14L21 3" />
                </svg>
                kortix.com
              </a>
              <a href="https://github.com/kortix-ai/suna" target="_blank" rel="noopener noreferrer" className="px-3.5 py-2 text-[12px] inline-flex items-center gap-2" style={{ border: '1px solid var(--pt-800)', color: 'var(--pt-200)' }}>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                  <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
                </svg>
                20k+ stars
              </a>
            </div>
          </div>
        </section>

        {/* ── GET STARTED ──────────────────────────────────────────────── */}
        <section id="start" className="px-6 sm:px-10 lg:px-14 py-20 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="mx-eyebrow mb-4">Get started</div>
          <h2 className="mx-h2 mb-4">Let your agent set it up.</h2>
          <p className="mx-sub mb-8" style={{ maxWidth: 640 }}>
            Paste one prompt into Claude Code, Codex, Cursor or any coding agent. It installs the CLI, signs you in
            through your browser, runs a first sandbox and suggests where Platinum fits your project. Press C anywhere
            on this page to copy it.
          </p>
          <PromptBox />
          <div className="mx-eyebrow mt-12 mb-4">Or install it yourself</div>
          <div className="pt-frame mb-10" style={{ maxWidth: 860 }}>
            <InstallCode html={codeHtml} />
          </div>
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
