// platinum.dev/ptxp — the public page for PTXP, the Platinum Experience.
// Server component on the landing's design system (landing.css tokens, sharp
// hairlines, mono for the machined parts); the field, the copy button and the
// terminal demo are the only client islands. Claims trace to
// docs/internal/ptxp.md, numbers to reports/experience/numbers.json (see
// _public/content.ts). The app itself lives at /ptxp/app.

import type { Metadata, Viewport } from 'next';
import '../_landing/landing.css';
import './_public/ptxp.css';
import PtLogo from '@/components/pt-logo';
import ThemeToggle from '../_landing/theme-toggle';
import BrandField from './_public/brand-field';
import CopyCommand, { AGENT, INSTALL } from './_public/copy-command';
import TerminalDemo from './_public/terminal-demo';
import Art from './_public/art';
import { FAQ, KINDS, PHASES, RUN, STATS } from './_public/content';
import { SITE_ORIGIN } from '@/lib/site';

const TITLE = 'PTXP: your dev machine on Platinum';
const DESCRIPTION =
  'One command moves your coding agents, logins and repositories onto a Platinum box. Every new terminal opens on it, its ports are on your localhost, and one box or thirty share one home.';

export const metadata: Metadata = {
  title: { absolute: `${TITLE} — the Platinum Experience` },
  description: DESCRIPTION,
  alternates: { canonical: '/ptxp' },
  keywords: ['cloud development environment', 'remote dev box', 'Claude Code in the cloud', 'Codex cloud', 'cloud terminal', 'dev box', 'PTXP', 'Platinum'],
  openGraph: {
    title: TITLE,
    description: DESCRIPTION,
    type: 'website',
    url: `${SITE_ORIGIN}/ptxp`,
    siteName: 'Platinum',
  },
  twitter: { card: 'summary_large_image', title: TITLE, description: DESCRIPTION },
};

export const viewport: Viewport = { themeColor: '#0a0a0c', width: 'device-width', initialScale: 1 };

const NAV = [
  { href: '#demo', label: 'Demo' },
  { href: '#how', label: 'How it works' },
  { href: '#moves', label: 'What moves' },
  { href: '#numbers', label: 'Numbers' },
  { href: '#security', label: 'Security' },
  { href: '#faq', label: 'FAQ' },
];

// Section art: monospace diagrams, ≤ 34 columns so they fit a phone.
const ART: Record<string, string[]> = {
  home: [
    '  ┌────────── {s:home} ───────────┐',
    '  │ {f:.claude .codex .config  …} │',
    '  └──┬──────┬──────┬──────┬───┘',
    '   ┌─┴──┐ ┌─┴──┐ ┌─┴──┐ ┌─┴──┐',
    '   │{s:main}│ │ -1 │ │ -2 │ │ …  │',
    '   └────┘ └────┘ └────┘ └────┘',
    '{f:   /work on each · forks diverge}',
  ],
  term: [
    '{f:  a new window}',
    '  ⌘N ─▶ zsh ─▶ {s:ptxp attach}',
    '                  │',
    '                  └─▶ {a:main} /work ›',
    '',
    '{f:  every line in your scrollback}',
    '{f:  truecolor · OSC 52 · resize}',
  ],
  ports: [
    '{f:  box main       this computer}',
    '  :3000 ══════▶ {s:localhost:3000}',
    '  :5173 ══════▶ {s:localhost:5173}',
    '  :8787 ══════▶ {s:localhost:8787}',
    '',
    '{f:  Host kept · WebSocket · HMR}',
    '{f:  cookies · OAuth callbacks}',
  ],
  local: [
    '{a:  main ›} ptxp local cp mac:~/x .',
    '{a:  main ›} gh auth login',
    '{f:          └─▶ your browser}',
    '{a:  main ›} ptxp local copy < out',
    '{f:          └─▶ your clipboard}',
    '{a:  main ›} ptxp local notify done',
    '',
  ],
};

const HOW = [
  {
    n: '01',
    t: 'One home across every box',
    d: 'Your $HOME is one volume, mounted on every box: the same agent sessions, memory, logins, settings and Desktop. Log in once, on any box, and every box is logged in. Code lives on each box’s own fast disk, which a fork carries.',
    art: ART.home,
  },
  {
    n: '02',
    t: 'Every terminal on your box',
    d: 'A shell hook opens each new window in your moved projects on the box, in the folder you were in (every other window stays local), on a held shell whose every byte reaches your terminal: your own scrollback and search, no Esc delay, extended keys, truecolor, clipboard. A dropped connection comes back to the same shell, at the byte it lost.',
    art: ART.term,
  },
  {
    n: '03',
    t: 'Ports on your localhost',
    d: 'Like VS Code Remote: whatever listens on the box is on localhost at the same port, with a notification. http://localhost:3000 printed on the box is clickable and opens the real app, hot reload included.',
    art: ART.ports,
  },
  {
    n: '04',
    t: 'Your computer, from the box',
    d: 'The box reaches back over the same link: files you allowed, links that open in your local browser (gh auth login just works), the clipboard and notifications. No extra setup.',
    art: ART.local,
  },
];

const SEC = [
  {
    t: 'Credentials in-process',
    d: 'Values are read by ptxp itself and uploaded through the volume files API. Never a command argument, a log line, a commit or a report.',
    icon: <path d="M7 11V8a5 5 0 0 1 10 0v3M5 11h14v10H5zM12 15v2" />,
  },
  {
    t: 'A private home volume',
    d: 'Your home belongs to your organization. The link rides a token-gated private preview; the box gets its own scoped key, revoked by ptxp logout --everywhere.',
    icon: <path d="M4 6h16v5H4zM4 13h16v5H4zM8 8.5h.01M8 15.5h.01" />,
  },
  {
    t: 'One plan, one yes',
    d: 'Onboarding shows one plan: every kind it found and every repository secret by class, production-grade ones marked. One Enter approves it; e edits it, and every choice has a flag (--skip-prod keeps production secrets here).',
    icon: <path d="M4 12l5 5L20 6" />,
  },
  {
    t: 'A link policy you set',
    d: 'Everything is on by default: your files, clipboard, browser, notifications and commands on your computer, never your logins, keys or held-back secrets. Turn any part off with ptxp link. Every request carries a per-link secret.',
    icon: <path d="M9 7H6a4 4 0 0 0 0 8h3M15 7h3a4 4 0 0 1 0 8h-3M8 11h8" />,
  },
];

export default function PtxpPage() {
  const ld = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'SoftwareApplication',
        '@id': `${SITE_ORIGIN}/ptxp#app`,
        name: 'PTXP',
        alternateName: 'the Platinum Experience',
        applicationCategory: 'DeveloperApplication',
        operatingSystem: 'macOS, Linux',
        description: DESCRIPTION,
        installUrl: 'https://www.platinum.dev/ptxp/install.sh',
        url: `${SITE_ORIGIN}/ptxp`,
        publisher: { '@type': 'Organization', name: 'Platinum', url: SITE_ORIGIN },
      },
      {
        '@type': 'FAQPage',
        '@id': `${SITE_ORIGIN}/ptxp#faq`,
        mainEntity: FAQ.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })),
      },
    ],
  };

  return (
    <div className="landing-root ptxp-root">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(ld) }} />

      <header className="ptxp-head">
        <div className="ptxp-head-in">
          <a href="/" className="ptxp-brand" aria-label="Platinum home">
            <span className="ptxp-brand-plat"><PtLogo /></span>
            <span className="ptxp-brand-sep ptxp-brand-plat" aria-hidden />
          </a>
          <a href="/ptxp" className="ptxp-brand-x">PTXP</a>
          <nav className="ptxp-nav" aria-label="Sections">
            {NAV.map((n) => <a key={n.href} href={n.href}>{n.label}</a>)}
          </nav>
          <div className="ptxp-head-end">
            <ThemeToggle />
            <a href="/ptxp/app" className="ptxp-head-cta">Open app <span style={{ marginLeft: 8 }}>→</span></a>
          </div>
        </div>
      </header>

      <main>
        <div className="ptxp-wrap">
          {/* ── hero ─────────────────────────────────────────────────────── */}
          <section id="install" className="ptxp-hero-wrap" aria-labelledby="ptxp-h1">
            <BrandField />
            <div className="ptxp-field-hud" aria-hidden>fig. 01 · the field · 120 ms</div>
            <div className="ptxp-wordline ptxp-pad">
              <b>PTXP</b>
              <span>the Platinum Experience · cloud-first development</span>
            </div>
            <div className="ptxp-hero ptxp-pad">
              <h1 id="ptxp-h1" className="ptxp-h1">
                <span className="pt-metal">Your whole dev machine, in the cloud.</span>{' '}
                <span className="dim">Nothing else changes.</span>
              </h1>
              <p className="ptxp-sub">
                One sentence to your coding agent moves your <strong>agents, logins and repositories</strong> onto a
                Platinum box. Every new terminal opens on it, its ports are on <strong>your localhost</strong>, and one
                box or thirty share <strong>one home</strong>.
              </p>
              <div className="ptxp-start">
                <div className="ptxp-start-k">
                  <span className="ptxp-start-n">01</span>
                  <span>Tell your coding agent</span>
                </div>
                <CopyCommand command={AGENT} label="Agent" prompt="›" lead />
                <p className="ptxp-start-note">
                  Paste it into <strong>Claude Code</strong>, <strong>Codex</strong>, <strong>opencode</strong> or{' '}
                  <strong>pi</strong>. Your agent installs ptxp, signs you in with one click in the browser, agrees with
                  you which projects move, then moves them and checks each one runs on your box.
                </p>
                <div className="ptxp-start-k">
                  <span className="ptxp-start-n">02</span>
                  <span>Or, without an agent</span>
                </div>
                <CopyCommand command={INSTALL} label="Install" />
              </div>
              <div className="ptxp-actions">
                <a href="/ptxp/app" className="pt-btn-primary">Open the app <span>→</span></a>
                <a href="#demo" className="pt-btn-secondary">See it run</a>
              </div>
              <div className="ptxp-meta">one plan, one Enter, everything overridable · macOS and Linux · one static binary</div>
            </div>
          </section>

          {/* ── demo ─────────────────────────────────────────────────────── */}
          <section id="demo" className="ptxp-section ptxp-pad" aria-labelledby="ptxp-demo-h">
            <div className="pt-band"><span className="pt-label">Demo</span><span className="pt-band-meta">a recording of the flow</span></div>
            <h2 id="ptxp-demo-h" className="ptxp-h2 ptxp-rise">One command. Then every window is on your box.</h2>
            <p className="ptxp-lede ptxp-rise">
              Onboard, open a new window and land on the box, start a dev server and open it on localhost, then fork
              five more boxes on the same home.
            </p>
            <div className="ptxp-rise"><TerminalDemo /></div>
          </section>

          {/* ── how it works ─────────────────────────────────────────────── */}
          <section id="how" className="ptxp-section ptxp-pad" aria-labelledby="ptxp-how-h">
            <div className="pt-band"><span className="pt-label">How it works</span><span className="pt-band-meta">volumes are the truth · compute is disposable</span></div>
            <h2 id="ptxp-how-h" className="ptxp-h2 ptxp-rise">One home. N boxes. Your localhost.</h2>
            <p className="ptxp-lede ptxp-rise">
              Your identity lives on a home volume every box mounts. Each box’s whole disk is a volume too, so it
              survives anything and forks in seconds. The box is just compute.
            </p>
            <div className="ptxp-grid2">
              {HOW.map((h) => (
                <article key={h.n} className="ptxp-card ptxp-rise">
                  <Art rows={h.art} />
                  <div className="ptxp-card-n">{h.n}</div>
                  <h3>{h.t}</h3>
                  <p>{h.d}</p>
                </article>
              ))}
            </div>
            <div className="ptxp-state ptxp-rise">
              <div>
                <span className="pt-label">Identity</span>
                <h4>the home volume</h4>
                <p>Agent sessions, memory, logins, settings, skills, shell history, Desktop. Shared live by every box.</p>
              </div>
              <div>
                <span className="pt-label">Machine</span>
                <h4>each box’s root volume</h4>
                <p>The OS, every dependency you install, /work. Forked for new boxes, saved as a versioned reference.</p>
              </div>
              <div>
                <span className="pt-label">Compute</span>
                <h4>a microVM</h4>
                <p>Disposable. Stop commits every volume; start or fork on any host. Resize keeps your files and home.</p>
              </div>
            </div>
          </section>

          {/* ── what moves ───────────────────────────────────────────────── */}
          <section id="moves" className="ptxp-section ptxp-pad" aria-labelledby="ptxp-moves-h">
            <div className="pt-band"><span className="pt-label">What moves</span><span className="pt-band-meta">every kind found moves · e or a flag holds one back</span></div>
            <h2 id="ptxp-moves-h" className="ptxp-h2 ptxp-rise">Your agents and your logins, working on day one.</h2>
            <p className="ptxp-lede ptxp-rise">
              ptxp scans this computer and shows one plan of everything it found; one Enter moves it. Agent memory comes too, re-keyed to
              the new paths, so <code className="ptxp-mono" style={{ color: 'var(--pt-100)', whiteSpace: 'nowrap' }}>claude --continue</code> picks up where you left off.
              Claude Code, Codex, opencode, pi, gh, aws, node, bun, python, uv, git, tmux and zsh are already on the box.
            </p>
            <div className="ptxp-kinds ptxp-rise">
              {KINDS.map((g) => (
                <div key={g.group}>
                  <div className="pt-label" style={{ marginBottom: 10 }}>{g.group}</div>
                  {g.items.map((k) => (
                    <div key={k.name} className="ptxp-kind">
                      <span className={`ptxp-kind-dot${k.on ? '' : ' off'}`} aria-label={k.on ? 'moves by default' : 'stays unless you add it'}>{k.on ? '●' : '○'}</span>
                      <span className="ptxp-kind-n">{k.name}</span>
                      <span className="ptxp-kind-w">{k.what}</span>
                    </div>
                  ))}
                </div>
              ))}
            </div>
            <div className="ptxp-note">
              Sessions arrive inside a history window (30 days by default). Repositories land on /work with the same
              HEAD and the same git status.
            </div>
          </section>

          {/* ── numbers ──────────────────────────────────────────────────── */}
          <section id="numbers" className="ptxp-section ptxp-pad" aria-labelledby="ptxp-num-h">
            <div className="pt-band"><span className="pt-label">Numbers</span><span className="pt-band-meta">measured, not modelled</span></div>
            <h2 id="ptxp-num-h" className="ptxp-h2 ptxp-rise">Measured from the client, on production.</h2>
            <p className="ptxp-lede ptxp-rise">
              Every ptxp operation records a timed event, and a benchmark runs the whole flow against the live platform.
              These are the latest run’s numbers, as measured.
            </p>
            <div className="ptxp-run">
              <span><b>{RUN.label}</b></span>
              <span>{RUN.date}</span>
              <span>{RUN.where}</span>
              <span>{RUN.box}</span>
            </div>
            <div className="ptxp-stats ptxp-rise">
              {STATS.map((s) => (
                <div key={s.k} className="ptxp-stat">
                  <div className="ptxp-stat-v">{s.v}<small>{s.unit}</small></div>
                  <div className="ptxp-stat-k">{s.k}</div>
                  <div className="ptxp-stat-d">{s.d}</div>
                </div>
              ))}
            </div>
            <details className="ptxp-more">
              <summary><span className="ptxp-more-mark" aria-hidden>›</span> The whole run, phase by phase</summary>
              <table className="ptxp-table">
                <thead>
                  <tr><th scope="col">Phase</th><th scope="col" style={{ textAlign: 'right' }}>Time</th><th scope="col" className="d" style={{ paddingLeft: 28 }}>Detail</th></tr>
                </thead>
                <tbody>
                  {PHASES.map((p) => (
                    <tr key={p.k}>
                      <td>{p.k}</td>
                      <td className="v">{p.v}</td>
                      <td className="d">{p.d ?? ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
            <div className="ptxp-note">{RUN.note}</div>
          </section>

          {/* ── security ─────────────────────────────────────────────────── */}
          <section id="security" className="ptxp-section ptxp-pad" aria-labelledby="ptxp-sec-h">
            <div className="pt-band"><span className="pt-label">Security</span><span className="pt-band-meta">one plan · one yes</span></div>
            <h2 id="ptxp-sec-h" className="ptxp-h2 ptxp-rise">Your secrets go where you say, and nowhere else.</h2>
            <p className="ptxp-lede ptxp-rise">
              Moving a development machine means moving its keys. ptxp treats them as the most sensitive thing it touches.
            </p>
            <div className="ptxp-sec">
              {SEC.map((s) => (
                <div key={s.t} className="ptxp-rise">
                  <svg className="ptxp-sec-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="square" aria-hidden>{s.icon}</svg>
                  <h3>{s.t}</h3>
                  <p>{s.d}</p>
                </div>
              ))}
            </div>
            <Art
              className="ptxp-policy"
              label="The default link policy"
              rows={[
                '{f:# ~/.config/platinum/link.json}',
                '{f:# the default; ptxp link changes it}',
                '{ "files": ["~"], "write": true,',
                '  "write_files": ["~/Desktop",',
                '                  "~/Downloads"],',
                '  "open": true, "clipboard": true,',
                '  "exec": {s:false} }',
              ]}
            />
          </section>

          {/* ── FAQ ──────────────────────────────────────────────────────── */}
          <section id="faq" className="ptxp-section ptxp-pad" aria-labelledby="ptxp-faq-h">
            <div className="pt-band"><span className="pt-label">FAQ</span></div>
            <h2 id="ptxp-faq-h" className="ptxp-h2">Common questions.</h2>
            <div style={{ maxWidth: 860 }}>
              {FAQ.map((f) => (
                <details key={f.q} className="pt-faq">
                  <summary className="pt-faq-q">
                    <span>{f.q}</span>
                    <span className="pt-faq-mark" aria-hidden>›</span>
                  </summary>
                  <div className="pt-faq-a">{f.a}</div>
                </details>
              ))}
            </div>
          </section>

          {/* ── CTA ──────────────────────────────────────────────────────── */}
          <section id="start" className="ptxp-section ptxp-pad ptxp-cta" aria-labelledby="ptxp-cta-h">
            <div className="pt-band"><span className="pt-label">Move in</span><span className="pt-band-meta">one plan · one Enter · everything overridable</span></div>
            <h2 id="ptxp-cta-h" className="ptxp-h2"><span className="pt-metal">Open a new window.</span> It’s on your box.</h2>
            <p className="ptxp-lede">Paste one sentence into your coding agent, or install ptxp and run it.</p>
            <CopyCommand command={AGENT} label="Agent again" prompt="›" />
            <div style={{ height: 10 }} />
            <CopyCommand command={INSTALL} label="Install again" />
            <div className="ptxp-actions">
              <a href="/ptxp/app" className="pt-btn-primary">Open the app <span>→</span></a>
              <a href="/dashboard#signup" className="pt-btn-secondary">Create a Platinum account</a>
            </div>
          </section>

          <footer className="ptxp-foot ptxp-pad">
            <span>© 2026 Kortix AI Corp · PTXP is part of Platinum</span>
            <nav aria-label="Footer">
              <a href="/">Platinum</a>
              <a href="/docs">Docs</a>
              <a href="/status">Status</a>
              <a href="/terms">Terms</a>
              <a href="/privacy">Privacy</a>
            </nav>
          </footer>
        </div>
      </main>
    </div>
  );
}
