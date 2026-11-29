// Platinum landing: one column of cells. Every section is a row of three: an empty gutter cell, the content cell
// (max 1152 px) and another gutter, rounded cells 1 px apart on a lighter ground (grid.css). The hero is the cube
// field (cube-field.tsx). Nothing fades in on scroll.
// Order: hero, stats, quickstart, use cases, a computer per agent, storage, pricing, FAQ, call to action.
// About is parked (the team photo and the Kortix story); restore it from this file's git history.
// Server component; the interactive parts are the client islands in /_landing/*.

import './_landing/landing.css';
import './_landing/grid.css';
import '@/components/ui/ui.css';
import './_site/site.css';
import { SiteFooter, SiteHeader } from './_site/site-chrome';
import CubeFieldMount, { ShaderWavesMount } from './_landing/cube-field-mount';
import Row from './_landing/row';
import Stats from './_landing/stats';
import CodeDemo from './_landing/code-demo';
import AgentFeatures from './_landing/agent-features';
import Economics from './_landing/economics';
import Faq, { FAQ_ITEMS } from './_landing/faq';
import UseCaseTabs from './_landing/use-case-tabs';
import AgentCycle from './_landing/agent-cycle';
import { highlight } from './_landing/highlight';
import { SNIPPETS, type Tab } from './_landing/snippets';
import { SITE_ORIGIN } from '@/lib/site';
import { Database, GitFork, Key, Timer } from '@phosphor-icons/react/dist/ssr';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';

export const metadata: Metadata = { alternates: { canonical: '/' } };

/** A section head (landing.css .pt-eyebrow + .pt-section-h): an eyebrow, the heading muted with its key words
 *  strong, and an optional line of context on the right. */
function Head({ eyebrow, title, lead }: { eyebrow: string; title: ReactNode; lead?: ReactNode }) {
  return (
    <div className="pl-head">
      <div>
        <span className="pt-eyebrow">{eyebrow}</span>
        <h2 className="pt-section-h">{title}</h2>
      </div>
      {lead ? <p className="pl-lead">{lead}</p> : null}
    </div>
  );
}

const SMALL = [
  { t: 'Copy-on-write', Icon: GitFork, d: 'Forks share pages with their parent until they write.' },
  { t: 'Object storage', Icon: Database, d: 'The source of truth for every disk, not the host.' },
  { t: 'Per-second billing', Icon: Timer, d: 'Pay for running time. Stop a sandbox and compute stops.' },
  { t: 'One API key', Icon: Key, d: 'Sandboxes, volumes, runners, browsers and inference.' },
];

export default async function Home() {
  // Shiki runs server-side; the client gets pre-rendered token HTML only.
  const codeHtml = Object.fromEntries(
    await Promise.all(
      (Object.keys(SNIPPETS) as Tab[]).map(async (t) => [t, await highlight(SNIPPETS[t].code, SNIPPETS[t].lang)]),
    ),
  ) as Record<Tab, string>;

  return (
    <div className="landing-root pt-site pl-root pl-home">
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
      <a href="#main" className="pt-site-skip">Skip to content</a>
      <SiteHeader current="none" />

      <main id="main" className="pl-grid">
        {/* ── HERO: the cube field on the right, the copy inset bottom-left ─ */}
        {/* full bleed: no gutters, no frame; only the copy keeps the page's max width */}
        <div className="pl-row-full">
          <section className="pl-hero" aria-labelledby="pl-hero-h">
            <CubeFieldMount />
            <div className="pl-hero-shade" aria-hidden />
            <div className="pl-hero-in">
            <div className="pl-hero-copy">
              <h1 id="pl-hero-h" className="pl-h1">
                The sandbox cloud<br /> for{' '}
                <AgentCycle />{' '}
                AI agents.
              </h1>
              <p className="pl-hero-sub">
                Small, powerful computers for AI agents. They&apos;re <b>running in 0.6 s</b>, <b>stop and resume</b> at
                any time, and <b>bill by the second</b>.
              </p>
              <div className="pl-hero-cta">
                <a id="hero-cta-primary" href="/dashboard#login" className="pt-btn-primary pl-btn">Start building</a>
                <a href="/docs" className="pt-btn-secondary pl-btn">Read the docs</a>
              </div>
            </div>
            </div>
          </section>
        </div>

        {/* ── STATS: four figures, each with its receipt ───────────────────── */}
        <Stats />

        {/* ── QUICKSTART: the code, and the sandbox it makes, live ─────────── */}
        <Row id="readme">
          <Head
            eyebrow="Quickstart"
            title={<>From install to a <strong>running sandbox.</strong></>}
            lead="Pick the CLI, TypeScript or Python, and watch the sandbox that code creates."
          />
          <div><CodeDemo html={codeHtml} /></div>
        </Row>

        {/* ── USE CASES ─────────────────────────────────────────────────── */}
        <Row id="usecases">
          <Head
            eyebrow="Use cases"
            title={<>What runs on <strong>Platinum.</strong></>}
            lead="Each of these runs in its own sandbox, with its own kernel, disk and network."
          />
          <UseCaseTabs />
        </Row>

        {/* ── A COMPUTER PER AGENT ──────────────────────────────────────── */}
        <Row bare id="features">
          <div className="pl-cell"><Head eyebrow="Sandboxes" title={<>A computer per agent. <strong>Nothing shared.</strong></>} /></div>
          <AgentFeatures />
        </Row>

        {/* ── STORAGE ───────────────────────────────────────────────────── */}
        <Row bare id="storage">
          <div className="pl-cell"><Head eyebrow="Volumes" title={<><strong>Storage that remembers.</strong> Compute that doesn&apos;t.</>} /></div>
          <div className="pl-feat-big">
            <article className="pl-cell pl-feat">
              <div>
                <h3 className="pl-h3">Versioned volumes</h3>
                <p className="pl-body">Every disk is a versioned volume in object storage. Roll it back to any commit, or fork it.</p>
              </div>
              <div className="pl-feat-ui" aria-hidden>
                <div className="pl-feat-ui-head"><span className="pl-mono">vol / workspace</span><span className="pl-mono">commits</span></div>
                <ul className="pl-rows">
                  <li><span className="pl-tick pl-tick-on" /><span className="pl-on">npm install</span><span className="pl-mono">c12</span></li>
                  <li><span className="pl-tick" /><span>git clone repo</span><span className="pl-mono">c11</span></li>
                  <li><span className="pl-tick" /><span>apt install build tools</span><span className="pl-mono">c10</span></li>
                  <li><span className="pl-tick" /><span>base image</span><span className="pl-mono">c01</span></li>
                </ul>
              </div>
            </article>
            <article className="pl-cell pl-feat">
              <div>
                <h3 className="pl-h3">Kill any machine. Lose nothing.</h3>
                <p className="pl-body">Work lives in versioned storage, not on a host. Acknowledged writes survived a lost host, 3 of 3.</p>
              </div>
              <div className="pl-feat-ui" aria-hidden>
                <div className="pl-feat-ui-head"><span className="pl-mono">sandbox / agent-7</span><span className="pl-mono">events</span></div>
                <ul className="pl-rows">
                  <li><span className="pl-tick" /><span className="pl-off">host a lost</span><span className="pl-mono">t+0 s</span></li>
                  <li><span className="pl-tick" /><span>volume keeps the last acknowledged write</span><span className="pl-mono">c12</span></li>
                  <li><span className="pl-tick" /><span>restoring on host b</span><span className="pl-mono">c12</span></li>
                  <li><span className="pl-tick pl-tick-on" /><span className="pl-on">running</span><span className="pl-mono">c12</span></li>
                </ul>
              </div>
            </article>
          </div>
          <div className="pl-feat-small">
            {SMALL.map(({ t, Icon, d: desc }, i) => (
              <div key={t} className="pl-cell pl-small">
                <span className="pl-small-t"><Icon size={16} weight="regular" aria-hidden />{t}</span>
                <p className="pl-body">{desc}</p>
              </div>
            ))}
          </div>
        </Row>

        {/* ── PRICING ───────────────────────────────────────────────────── */}
        <Row bare id="pricing">
          <div className="pl-cell">
            <Head
              eyebrow="Pricing"
              title={<>Same sandboxes. <strong>Lower bill.</strong></>}
              lead="Pick a size and a workload. Every bar uses that provider's published rates."
            />
          </div>
          <Economics />
        </Row>

        {/* ── FAQ ───────────────────────────────────────────────────────── */}
        <Row id="faq">
          <div className="pl-pad pl-faq">
            <div>
              <span className="pt-eyebrow">FAQ</span>
              <h2 className="pt-section-h">Common <strong>questions.</strong></h2>
            </div>
            <div><Faq /></div>
          </div>
        </Row>

        {/* ── CALL TO ACTION ────────────────────────────────────────────── */}
        {/* shader waves (shader-waves.tsx): the hero's stream with no shape in it, rising from the bottom-left to the top-right across all three cells */}
        <Row id="start" className="pl-row-wave" overlay={<ShaderWavesMount />}>
          <div className="pl-cta">
            <span className="pt-eyebrow">Get started</span>
            <h2 className="pt-section-h">Create your <strong>first sandbox.</strong></h2>
            <p>Sign up, install the CLI or an SDK, and pay only for the seconds it runs.</p>
            <div className="pl-cta-btns">
              <a href="/dashboard#signup" className="pt-btn-primary pl-btn">Start building</a>
              <a href="/contact" className="pt-btn-secondary pl-btn">Talk to us</a>
            </div>
          </div>
        </Row>

        <Row className="pl-row-foot">
          <SiteFooter />
        </Row>
      </main>
    </div>
  );
}
