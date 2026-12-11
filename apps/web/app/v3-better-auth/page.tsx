// /v3-better-auth — the README-style homepage after better-auth.com: a sticky left column whose headline and 3D still follow the
// section in view, and a right column of plain sections (title, hairline, content) under a tab bar. It reuses /v2's
// data and explainers (../v2/content.tsx), so a price or a product line changes in one place. Not indexed.

import '../v2/v2.css';
import './v3.css';
import type { Metadata } from 'next';
import { ArrowRight, GithubLogo } from '@phosphor-icons/react/dist/ssr';
import PtLogo from '@/components/pt-logo';
import { formatStars, KORTIX_REPO, kortixStars } from '@/lib/github-stars';
import { SIGN_IN } from '@/lib/site-nav';
import { EARLY, HostsViz, ICON, InferenceScreen, MODELS, SandboxScreen, Stats, VolumeScreen, WORKERS } from '../v2/content';
import { MATURITY } from '../v2/maturity';
import MegaMenu from '../v2/mega-menu';
import { CopyKey, CopyPromptButton, PriceCompare, ThemeButton } from '../v2/parts';
import Install from './install';
import V3Left, { type Beat } from './left';

export const metadata: Metadata = {
  title: 'The AI agent cloud',
  alternates: { canonical: '/' },
  robots: { index: false, follow: true },
};

// One beat per section: what the left column says while that section is in view.
const BEATS: Beat[] = [
  { id: 'readme', still: 'platform', title: 'The AI agent cloud.', line: 'Sandboxes, Volumes, AI Gateway & more.' },
  { id: 'features', still: 'launch', title: 'Everything an agent needs to run.', line: 'Compute, storage and models on one platform, on one bill.' },
  { id: 'compute', still: 'cube', title: 'A computer per agent, in under a second.', line: 'Its own kernel, disk and network. Billed by the second.' },
  { id: 'storage', still: 'foam', title: 'Files that outlive every sandbox.', line: 'One volume mounted everywhere. Every change is a commit.' },
  { id: 'inference', still: 'lattice', title: 'Every model, one endpoint.', line: 'Open and frontier models, zero data retention, one price per model.' },
  { id: 'ship', still: 'ion-drive', title: 'One primitive. Every piece of infra.', line: 'Runners, browsers and apps, built on the same sandbox.' },
  { id: 'pricing', still: 'atom', title: 'A third under other sandbox clouds.', line: '$0.0324 per vCPU-hour, billed by the second from prepaid credits.' },
  { id: 'selfhost', still: 'quark', title: 'Your machines. Your cloud.', line: 'The whole platform on hardware you own. No per-sandbox fee.' },
  { id: 'about', still: 'platform', title: 'Built by the Kortix team.', line: 'Platinum runs Kortix in production today.' },
];

// The numbered features grid: one line each, and a row of chips that shows it.
const FEATURES: { title: string; line: string; chips: string[]; tag?: string }[] = [
  { title: 'Under a second.', line: 'From the create call to running code.', chips: ['create', '→', 'running', '< 1 s'] },
  { title: 'Snapshot and fork.', line: 'Freeze one state, fork it per eval, branch or attempt.', chips: ['snapshot', 'fork', 'fork', 'fork'] },
  { title: 'Any Docker image.', line: 'Any Linux container image becomes the starting disk.', chips: ['python:3.12', 'node:22', 'ubuntu:24.04', '+ yours'] },
  { title: 'Volumes.', line: 'Shared files that outlive the sandbox, with history.', chips: ['/data', 'commit', 'restore', 'fork'] },
  { title: 'AI Gateway.', line: 'One OpenAI-compatible endpoint, zero data retention.', chips: ['deepseek-v4.1-flash', 'ergo-1.0', 'glm-5.3-flash'] },
  { title: 'Egress and secrets.', line: 'Allowlists per sandbox; secrets only its host sees.', chips: ['allowlist', 'secrets', 'preview URL'] },
  { title: 'CI/CD Runners.', line: 'GitHub Actions jobs in single-use micro-VMs.', chips: ['runs-on', 'single-use', 'cache'], tag: 'Beta' },
  { title: 'Browsers.', line: 'Stealth Chromium with residential exit IPs.', chips: ['Playwright', 'CDP', 'residential IP'], tag: 'Beta' },
  { title: 'Self-host.', line: 'The whole platform on machines you own.', chips: ['eu-west', 'us-east', 'your rack'] },
];

const RATES = [
  { k: 'vCPU', v: '$0.0324 / hour' },
  { k: 'RAM', v: '$0.0108 / GiB-hour' },
  { k: 'Disk', v: '$0.0526 / GB-month' },
  { k: 'Volumes', v: '$0.0599 / GiB-month' },
  { k: 'AI Gateway', v: 'from $0.15 / 1M input tokens' },
  { k: 'Egress', v: '$0.04 / GiB' },
];

function H({ children, sub }: { children: string; sub?: string }) {
  return (
    <>
      <h2 className="v3-h">{children}</h2>
      {sub && <p className="v3-sub">{sub}</p>}
    </>
  );
}

export default async function V3() {
  const stars = await kortixStars();
  return (
    <div className="v2 v3">
      <V3Left
        beats={BEATS}
        top={<a href="/" className="v3-logo" aria-label="Platinum home"><PtLogo /></a>}
        actions={
          <div className="v3-actions">
            <CopyPromptButton />
            <a href="/dashboard#signup" className="v2-btn is-grey">Get started</a>
          </div>
        }
        foot={
          <>
            <nav className="v3-foot-links" aria-label="More">
              <a href="/changelog">Changelog</a><span>/</span><a href="/roadmap">Roadmap</a><span>/</span><a href="/status">Status</a>
            </nav>
            <span className="v3-foot-icons">
              <a href={`https://github.com/${KORTIX_REPO}`} target="_blank" rel="noopener noreferrer" aria-label="Kortix on GitHub"><GithubLogo size={16} weight="fill" /></a>
              <ThemeButton />
            </span>
          </>
        }
      />

      <div className="v3-right">
        <header className="v3-tabs">
          <a href="#readme" className="is-on">Readme</a>
          <a href="/docs" className="v3-tab-opt">Docs</a>
          <MegaMenu />
          <a href="/pricing">Pricing</a>
          <a href={`https://github.com/${KORTIX_REPO}`} target="_blank" rel="noopener noreferrer" className="v3-tab-gh"><GithubLogo size={14} weight="fill" /> {formatStars(stars)}</a>
          <a href={SIGN_IN.href} className="v3-tab-opt">Login</a>
          <span className="v3-tab-cta"><CopyPromptButton /></span>
          <CopyKey />
        </header>

        <main className="v3-main">
          <section id="readme" className="v3-sec">
            <H>README</H>
            <p className="v3-lede">
              The cloud for <strong>AI agents</strong>. A micro-VM per agent, <strong>running in under a second</strong>, storage that
              outlives it, and an <strong>AI Gateway</strong> next to it. Hosted, or on <strong>machines you own</strong>.
            </p>
            <Install />
            <div className="v3-agents">
              <span>Runs agents like</span>
              {['Claude Code', 'Codex', 'OpenCode', 'Pi', 'your own harness'].map((a) => <b key={a}>{a}</b>)}
            </div>
          </section>

          <section id="features" className="v3-sec">
            <H>Features</H>
            <div className="v3-grid">
              {FEATURES.map((f, i) => (
                <div key={f.title} className="v3-cell">
                  <span className="n">{String(i + 1).padStart(2, '0')}</span>
                  <b>{f.title}{f.tag && <span className="v2-tag is-early">{f.tag}</span>}</b>
                  <p>{f.line}</p>
                  <div className="chips">{f.chips.map((c, j) => <code key={c + j}>{c}</code>)}</div>
                </div>
              ))}
            </div>
          </section>

          <section id="compute" className="v3-sec">
            <H sub="A full computer per agent, started when you ask. Its own kernel, disk and network, isolated like a virtual machine.">Sandboxes</H>
            <Stats items={[
              { v: '< 1 s', k: 'from create call to running code' },
              { v: '$0', k: 'compute while stopped: only the disk bills' },
              { v: 'Any', k: 'Docker image becomes the starting disk' },
            ]} />
            <div className="v3-x"><SandboxScreen /></div>
          </section>

          <section id="storage" className="v3-sec">
            <H sub="One filesystem for every agent. Mount one volume into every sandbox, and every agent sees the same files, long after the sandbox is gone.">Volumes</H>
            <Stats items={[
              { v: '1 TiB', k: 'per volume on paid plans; it grows on its own' },
              { v: '~40 ms', k: 'per fsync in durable mode, copied off the host' },
              { v: '$0.0599', k: 'per GiB-month of compressed unique data' },
            ]} />
            <div className="v3-x"><VolumeScreen /></div>
          </section>

          <section id="inference" className="v3-sec">
            <H sub="Open and frontier models with zero data retention, through one OpenAI-compatible API, billed to the same credits as your sandboxes.">AI Gateway</H>
            <table className="v3-models">
              <thead><tr><th>Model</th><th>Input</th><th>Cached input</th><th>Output</th><th>Context</th></tr></thead>
              <tbody>
                {MODELS.map((m) => (
                  <tr key={m.id}><th scope="row">{m.name}<span>{m.id}</span></th><td>${m.input}</td><td>${m.cached}</td><td>${m.output}</td><td>1M</td></tr>
                ))}
              </tbody>
            </table>
            <p className="v3-note">Per 1M tokens. One fixed price per model, at every hour.</p>
            <div className="v3-x"><InferenceScreen /></div>
          </section>

          <section id="ship" className="v3-sec">
            <H sub="In the age of AI, infrastructure keeps being reinvented. We build each new piece on the same sandbox compute primitive, so it gets the same isolation, speed and price.">Early access</H>
            <div className="v3-cols">
              {EARLY.map((e) => (
                <div key={e.title} className="v3-col">
                  <b><span className="ic">{ICON[e.title]}</span>{e.title}<span className={`v2-tag ${MATURITY[e.title] === 'Alpha' ? 'is-alpha' : 'is-early'}`}>{MATURITY[e.title]}</span></b>
                  <p>{e.line}</p>
                  <ul>{e.facts.map((f) => <li key={f}>{f}</li>)}</ul>
                </div>
              ))}
            </div>
            <div className="v3-band">
              <div>
                <b><span className="ic">{ICON[WORKERS.title]}</span>{WORKERS.title}<span className="v2-tag is-alpha">{MATURITY[WORKERS.title]}</span></b>
                <p>{WORKERS.line}</p>
              </div>
              <div className="chips">{WORKERS.facts.map((f) => <code key={f}>{f}</code>)}</div>
            </div>
            <a href="/dashboard#signup" className="v3-more">Get early access <ArrowRight size={14} /></a>
          </section>

          <section id="pricing" className="v3-sec">
            <H sub="Prepaid credits, metered per second. No plans, no seat fees, no minimums.">Pricing</H>
            <dl className="v3-rates">{RATES.map((r) => <div key={r.k}><dt>{r.k}</dt><dd>{r.v}</dd></div>)}</dl>
            <div className="v3-cmp"><PriceCompare /></div>
            <div className="v3-plans">
              <div><b>Every price, in one list</b><span>Sandboxes, volumes, AI Gateway, network, runners and browsers.</span></div>
              <a href="/pricing" className="v2-btn is-dark is-sm">Full pricing <ArrowRight size={12} /></a>
            </div>
          </section>

          <section id="selfhost" className="v3-sec">
            <H sub="Run the whole platform on hardware you own. Start the control plane with one command, then add machines with KVM as capacity.">Self-host</H>
            <Stats items={[
              { v: '1', k: 'command to start the control plane' },
              { v: '~51', k: 'sandboxes of 2 vCPU and 4 GiB on one 256 GB host' },
              { v: '$0', k: 'per-sandbox fee: you pay for your hardware' },
            ]} />
            <div className="v3-x"><HostsViz /></div>
            <a href="/docs/self-hosting" className="v3-more">Read the self-hosting guide <ArrowRight size={14} /></a>
          </section>

          <section id="about" className="v3-sec">
            <H>Built by the Kortix team</H>
            <p className="v3-sub">
              <a href="https://kortix.com" target="_blank" rel="noopener noreferrer">Kortix</a> is the open-source Company OS, with{' '}
              <strong>{formatStars(stars)} stars</strong> on GitHub. Its agents ran <strong>3+ million sandboxes</strong> on other clouds, so we
              built our own. Platinum runs Kortix in production today.
            </p>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/team.webp" width={1600} height={900} loading="lazy" decoding="async" alt="The Kortix team" className="v3-team" />
          </section>

          <section className="v3-end">
            <p>Give your agents a cloud in minutes.</p>
            <div className="v3-end-stats">
              <span><GithubLogo size={14} weight="fill" /> {formatStars(stars)} stars</span>
              <span>&lt; 1 s to a running sandbox</span>
            </div>
            <div className="v3-actions">
              <CopyPromptButton />
              <a href="/dashboard#signup" className="v2-btn is-grey">Get started</a>
            </div>
          </section>

          <footer className="v3-base">
            <span>© 2026 Kortix AI Corp</span>
            <nav aria-label="Legal"><a href="/docs">Docs</a><a href="/contact">Contact</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a></nav>
          </footer>
        </main>
      </div>
    </div>
  );
}
