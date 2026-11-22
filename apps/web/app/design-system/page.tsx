// /design-system: the Platinum brand and the site's design language on one page. Logo files first (what most
// visitors come for, and where /brand now lands), then the construction, misuse, wallpapers, colour, type,
// surfaces, components and voice. Owner, 2026-11-13: "we need /designsystem", inspired by kortix.com/design-system.
//
// Nothing here is typed twice. The colour scale and the metal gradient are parsed out of app/_landing/landing.css
// at build time (lib/brand-kit.ts parseLandingTokens), so the page states what the site renders, in both themes.
// The logo files are scripts/build-brand-assets.mjs output and the wallpapers scripts/build-brand-wallpapers.mjs
// output; their sizes are read from disk. Every specimen is drawn by the site's own classes. The page is static.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Metadata } from 'next';
import '../_landing/landing.css';
import '../cm/[id]/cm.css';
import '../contact/contact.css';
import './design-system.css';
import BrandMenu from '@/components/brand-menu';
import PtLogo from '@/components/pt-logo';
import ThemeToggle from '../_landing/theme-toggle';
import InstallCode from '../_landing/install-code';
import { highlight } from '../_landing/highlight';
import { SNIPPETS, type Tab } from '../_landing/snippets';
import {
  CODE_ROLES, GROUNDS, KIT_ZIP, LOGOS, LOGO_COLORS, SCALE_ROLES, VIOLET_FIELD, WALLPAPERS,
  TEXT_CONTRAST, hexOf, parseLandingTokens, parseMetal, textContrast,
  RENDERS,
} from '@/lib/brand-kit';
import { BRAND_BYTES, BRAND_SVG } from '@/lib/brand-files.generated';
import { Copy, LogoGrid, RangeDemo, SegDemo, TabsDemo, Toc } from './islands';
import SceneViewer, { Scale, type ViewerChoice } from './scene-viewer';
import { VOXELS, voxelFile } from './voxels';
import { LINES, SCENES, lineAt, sceneProgress } from '../_landing/journey/bands';
import { hasPosts } from '@/lib/blog-source';

export const metadata: Metadata = {
  title: 'Brand and design system',   // layout.tsx template: "Brand and design system — Platinum"
  description: 'The Platinum logo, wallpapers, colors, type and components, with downloads and the rules for using them.',
  alternates: { canonical: '/design-system' },
};

// The one file read at build: a literal path, so Next traces this file and nothing else.
const LANDING_CSS = () => readFileSync(join(process.cwd(), 'app', '_landing', 'landing.css'), 'utf8');
const bytes = (href: string) => BRAND_BYTES[href] ?? 0;
const size = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

const SECTIONS = [
  { id: 'logo', label: 'Logo' },
  { id: 'construction', label: 'Construction' },
  { id: 'misuse', label: 'Misuse' },
  { id: 'wallpapers', label: 'Wallpapers' },
  { id: 'color', label: 'Color' },
  { id: 'type', label: 'Type' },
  { id: 'surfaces', label: 'Surfaces' },
  { id: 'components', label: 'Components' },
  { id: 'three-d', label: '3D' },
  { id: 'voice', label: 'Voice' },
];

const MONO = "var(--font-mono), 'JetBrains Mono', ui-monospace, Menlo, monospace";
const ONE_LINER = 'Platinum is the sandbox cloud for AI agents.';
const SHORT = 'Platinum is the sandbox cloud for AI agents: small, powerful computers that stop and resume at any time and bill by the second. It is built by Kortix.';

function Section({ id, label, title, lead, children }: { id: string; label: string; title: string; lead?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section id={id} className="pt-ds-sec" aria-labelledby={`${id}-h`}>
      <div className="pt-band"><span className="pt-label">{label}</span></div>
      <h2 id={`${id}-h`} className="pt-ds-h2">{title}</h2>
      {lead ? <p className="pt-ds-p">{lead}</p> : null}
      {children}
    </section>
  );
}

function Spec({ name, classes, note, wide, stage = '', children }: {
  name: string; classes: string[]; note?: string; wide?: boolean; stage?: string; children: React.ReactNode;
}) {
  return (
    <div className={`pt-ds-spec${wide ? ' pt-ds-wide' : ''}`}>
      <div className={`stage ${stage}`}>{children}</div>
      <footer>
        <b>{name}</b>
        <span className="pt-ds-acts">
          {classes.map((c) => <Copy key={c} text={c} label={`.${c}`} className="pt-ds-chip" title={`Copy the class name ${c}`} />)}
        </span>
        {note ? <p>{note}</p> : null}
      </footer>
    </div>
  );
}

// The live viewer: each scene starts where its first render is, so turning it on shows the picture it replaces.
const viewerChoices: ViewerChoice[] = [
  ...SCENES.map((sc) => {
    const r = RENDERS.find((x) => x.scene === sc.key)!;
    return { key: sc.key, name: sc.name, start: r.s, still: r.preview };
  }),
  ...RENDERS.filter((r) => r.scene === 'launch').map((r) => ({ key: 'launch' as const, name: r.name, start: r.s, still: r.preview })),
];

export default async function DesignSystemPage() {
  const css = LANDING_CSS();
  const tokens = parseLandingTokens(css);
  const metal = parseMetal(css);
  const svgText = Object.fromEntries(LOGOS.map((l) => [l.svg, BRAND_SVG[l.svg] ?? '']));
  const wordPath = svgText['/brand/platinum-wordmark-white.svg'].match(/<path d="([^"]+)"/)?.[1] ?? '';
  const zipBytes = bytes(KIT_ZIP);
  const codeHtml = Object.fromEntries(
    await Promise.all((Object.keys(SNIPPETS) as Tab[]).map(async (t) => [t, await highlight(SNIPPETS[t].code, SNIPPETS[t].lang)])),
  ) as Record<Tab, string>;
  const scale = Object.keys(SCALE_ROLES).filter((k) => hexOf(tokens.dark[k]));
  const code = Object.keys(CODE_ROLES).filter((k) => hexOf(tokens.dark[k]));
  const cr = textContrast(tokens, scale);
  const fmt = (n: number | undefined) => (n === undefined ? '' : (Math.floor(n * 10) / 10).toFixed(1));   // floor: never round a 4.46 up to a pass

  return (
    <div className="landing-root pt-ds">
      <header className="pt-ds-top">
        <div>
          <BrandMenu />
          <nav className="pt-ds-nav" aria-label="Site">
            <a href="/docs" className="hit-area-y-3 hit-area-x-2">Docs</a>
            {hasPosts ? <a href="/blog" className="hit-area-y-3 hit-area-x-2">Blog</a> : null}
            <a href="/contact" className="hit-area-y-3 hit-area-x-2">Contact</a>
            <ThemeToggle />
          </nav>
        </div>
      </header>

      <div className="pt-ds-wrap">
        <Toc items={SECTIONS} />
        <main className="pt-ds-main">
          <div className="pt-band"><span className="pt-label">Design system</span></div>
          <h1 className="pt-hero-h1">Brand and design system.</h1>
          <p className="pt-ds-lead">
            The logo, colors, type and components platinum.dev is built from. Download the files, copy the values, and
            keep to the rules at the end of each section.
          </p>
          <div className="pt-ds-ctas">
            <a className="pt-btn-primary" href={KIT_ZIP} download>Download logo kit <small>ZIP · {size(zipBytes)}</small></a>
            <Copy text={svgText['/brand/platinum-wordmark-white.svg']} label="Copy wordmark SVG" done="Copied" className="pt-btn-secondary" title="Copy the white wordmark's SVG markup" />
          </div>

          <figure className="pt-ds-hero">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className="bg" src={GROUNDS.field} alt="" />
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className="mark" src="/brand/platinum-wordmark-white.svg" alt="Platinum wordmark on the violet field" />
            <figcaption><span>Wordmark · white</span><span>Violet field</span></figcaption>
          </figure>

          <div className="pt-ds-src">
            <div><b>Tokens</b><code>apps/web/app/_landing/landing.css</code></div>
            <div><b>Logo</b><code>apps/web/components/pt-logo.tsx</code></div>
            <div><b>Files</b><code>apps/web/scripts/build-brand-*.mjs</code></div>
          </div>
          <p className="pt-ds-tip">Right-click the logo in the header of any page on this site to copy it as SVG or download the kit.</p>

          {/* ── LOGO ── */}
          <Section id="logo" label="Logo" title="One mark: a flat square."
            lead="The wordmark is the square and PLATINUM set in JetBrains Mono. Use it wherever it fits. Use the square alone where it does not: avatars, favicons, provider lists.">
            <LogoGrid logos={LOGOS} svgText={svgText} />
          </Section>

          {/* ── CONSTRUCTION ── */}
          <Section id="construction" label="Construction" title="Built on one square."
            lead="Every measure of the logo is the side of the square. Clear space, gap and letter height all follow from it, so the logo scales as one piece.">
            <figure className="pt-ds-figure">
              <svg viewBox="-80 -86 561 214" role="img" aria-label="Wordmark construction: the square, a one-square gap, PLATINUM, and one square of clear space on every side">
                <rect className="guide" x="-48" y="-48" width="497" height="144" />
                <line className="grid" x1="-48" y1="0" x2="449" y2="0" />
                <line className="grid" x1="-48" y1="48" x2="449" y2="48" />
                <line className="grid" x1="48" y1="-48" x2="48" y2="96" />
                <line className="grid" x1="96" y1="-48" x2="96" y2="96" />
                <rect width="48" height="48" fill="currentColor" />
                <path d={wordPath} fill="currentColor" />
                {/* dimension: square width, gap, height, clear space */}
                <path className="dim" d="M0 -62 V-56 M48 -62 V-56 M0 -59 H48 M96 -62 V-56 M48 -59 H96" />
                <text x="24" y="-68" fontSize="9" textAnchor="middle">1</text>
                <text x="72" y="-68" fontSize="9" textAnchor="middle">1</text>
                <path className="dim" d="M-62 0 H-56 M-62 48 H-56 M-59 0 V48" />
                <text x="-66" y="27" fontSize="9" textAnchor="end">1</text>
                <path className="dim" d="M0 108 V114 M-48 108 V114 M-48 111 H0" />
                <text x="-24" y="124" fontSize="9" textAnchor="middle">clear 1</text>
                <text x="449" y="124" fontSize="9" textAnchor="end">JetBrains Mono 400 · tracking 0.22em · caps centred on the square</text>
              </svg>
              <figcaption>Wordmark. The dashed line is the clear space: one square on every side.</figcaption>
            </figure>
                          <figure className="pt-ds-figure" style={{ marginTop: 16 }}>
              <div className="pt-ds-min" aria-label="Smallest sizes, shown at actual size">
                <div><PtLogo /><span className="lbl">Wordmark · 12 px square · 100 px wide</span></div>
                <div><i /><span className="lbl">Mark · 16 px</span></div>
              </div>
              <figcaption>Smallest sizes, at actual size. The wordmark goes no smaller than this site&apos;s header. Below that, use the mark.</figcaption>
            </figure>
            <ul className="pt-ds-facts">
              <li><b>Square</b><span>The side is the type size: 12 px on this site, 48 px in the SVG files.</span></li>
              <li><b>Gap</b><span>One square between the square and the P.</span></li>
              <li><b>Letters</b><span>JetBrains Mono Regular, uppercase, tracked 0.22em, caps centred on the square. Outlined in the files.</span></li>
              <li><b>Clear space</b><span>One square on every side. Nothing else enters it.</span></li>
              <li><b>Color</b><span>Ink #0a0a0a or paper #fafafb, the whole logo in one of them.</span></li>
            </ul>
          </Section>

          {/* ── MISUSE ── */}
          <Section id="misuse" label="Misuse" title="Use the files as they are."
            lead="Each of these breaks the mark. If a layout seems to need one, change the layout.">
            <div className="pt-ds-grid3">
              {[
                { t: 'Round the square.', art: <><rect width="48" height="48" rx="12" fill="currentColor" /><path d={wordPath} fill="currentColor" /></> },
                { t: 'Stretch or squash it.', art: <g transform="translate(56 0) scale(0.72 1)"><rect width="48" height="48" fill="currentColor" /><path d={wordPath} fill="currentColor" /></g> },
                { t: 'Recolor it.', art: <><rect width="48" height="48" fill="#a78bfa" /><path d={wordPath} fill="#a78bfa" /></> },
                { t: 'Rotate it.', art: <g transform="rotate(-9 200 24)"><rect width="48" height="48" fill="currentColor" /><path d={wordPath} fill="currentColor" /></g> },
                { t: 'Outline it.', art: <><rect x="1" y="1" width="46" height="46" fill="none" stroke="currentColor" strokeWidth="2" /><path d={wordPath} fill="none" stroke="currentColor" strokeWidth="1.5" /></> },
                { t: 'Retype it.', art: <><rect width="48" height="48" fill="currentColor" /><text x="96" y="40" fontSize="44" fill="currentColor" style={{ fontFamily: 'Georgia, serif' }}>Platinum</text></> },
              ].map((d) => (
                <figure key={d.t} className="pt-ds-tile pt-ds-dont">
                  <div className="pt-ds-art"><svg viewBox="-8 -8 417 64" aria-hidden>{d.art}</svg></div>
                  <figcaption><i>✕</i> Don&apos;t {d.t.charAt(0).toLowerCase() + d.t.slice(1)}</figcaption>
                </figure>
              ))}
            </div>
            <ul className="pt-ds-rules">
              <li>No shadows, glows, gradients or textures on the logo. The metal gradient is for type, never the mark.</li>
              <li>Never place the logo on a busy photo or a mid-tone where neither ink nor paper reads.</li>
              <li>The square is the only mark. The old terminal-prompt icon is retired.</li>
            </ul>
          </Section>

          {/* ── WALLPAPERS ── */}
          <Section id="wallpapers" label="Wallpapers" title="Desktop and phone."
            lead="The square on the grounds of the site. The violet ones are rendered from the landing's own shader, frame for frame.">
            <div className="pt-ds-grid2">
              {WALLPAPERS.map((w) => (
                <figure key={w.id} className="pt-ds-wall">
                  <div className="pt-ds-wall-art">
                    {w.files.map((f) => (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img key={f.kind} className={f.kind} src={f.preview} alt={`${w.name} wallpaper, ${f.kind}`} loading="lazy" width={f.kind === 'desktop' ? 1600 : 540} height={Math.round((f.kind === 'desktop' ? 1600 : 540) * f.h / f.w)} />
                    ))}
                  </div>
                  <figcaption>
                    <span className="pt-ds-name">{w.name}</span>
                    <p>{w.note}</p>
                    <span className="pt-ds-acts">
                      {w.files.map((f) => (
                        <a key={f.href} className="pt-ds-chip" href={f.href} download title={`${f.w}×${f.h}`}>
                          {f.label} · {f.w}×{f.h} · {size(bytes(f.href))}
                        </a>
                      ))}
                    </span>
                  </figcaption>
                </figure>
              ))}
            </div>
          </Section>

          {/* ── COLOR ── */}
          <Section id="color" label="Color" title="Ink, paper, platinum."
            lead="The site is a scale of near-neutral greys with one violet. Dark is the default; the light theme inverts the scale and keeps each step's job. Values below are read from the stylesheet the site ships.">
            <h3 className="pt-ds-h3">Brand</h3>
            <div className="pt-ds-grid3">
              {LOGO_COLORS.map((c) => (
                <div key={c.name} className="pt-ds-swatch">
                  <div className="chip" style={{ background: c.hex }} />
                  <div className="meta">
                    <div className="row"><span className="pt-ds-name">{c.name}</span><Copy text={c.hex} label={c.hex} /></div>
                    <p>{c.use}</p>
                  </div>
                </div>
              ))}
              <div className="pt-ds-swatch">
                <div className="pt-ds-metal">
                  <span className="on-dark"><b style={{ backgroundImage: metal.dark, fontFamily: MONO }}>Pt</b></span>
                  <span className="on-light"><b style={{ backgroundImage: metal.light, fontFamily: MONO }}>Pt</b></span>
                </div>
                <div className="meta">
                  <div className="row"><span className="pt-ds-name">Platinum</span><Copy text="pt-metal" label=".pt-metal" /></div>
                  <p>The metal gradient, for a headline word. Gunmetal on paper. Type only.</p>
                </div>
              </div>
            </div>

            <h3 className="pt-ds-h3">Violet</h3>
            <div className="pt-ds-grid2">
              <div className="pt-ds-swatch">
                <div className="chip" style={{ backgroundImage: `url(${GROUNDS.field})`, backgroundSize: 'cover', backgroundPosition: 'center' }} />
                <div className="meta">
                  <span className="pt-ds-name">Field</span>
                  <p>Atmosphere behind brand art only: the landing pane, the sign-in screen, wallpapers. Never under body text, never a button.</p>
                  <span className="pt-ds-field-chips">
                    {[...VIOLET_FIELD.colors, VIOLET_FIELD.back].map((h) => <Copy key={h} text={h} label={<><i style={{ background: h }} />{h}</>} />)}
                  </span>
                </div>
              </div>
              <div className="pt-ds-swatch">
                <div className="pt-ds-metal">
                  <span className="on-dark" style={{ color: tokens.dark['--pt-accent'], fontFamily: MONO, fontSize: 15, letterSpacing: 0 }}>&quot;pt-base&quot;</span>
                  <span className="on-light" style={{ color: tokens.light['--pt-accent'], fontFamily: MONO, fontSize: 15, letterSpacing: 0 }}>&quot;pt-base&quot;</span>
                </div>
                <div className="meta">
                  <div className="row"><span className="pt-ds-name">Accent</span><Copy text="var(--pt-accent)" label="--pt-accent" /></div>
                  <p>The interface&apos;s only violet: strings in code and focus marks. {tokens.dark['--pt-accent']} on dark, {tokens.light['--pt-accent']} on paper.</p>
                </div>
              </div>
            </div>

            <h3 className="pt-ds-h3">Interface scale</h3>
            <p className="pt-ds-hint pt-ds-cr-note">
              The figure after each value is its contrast with the page, {'--pt-950'}, in that theme. Text needs {TEXT_CONTRAST}:1, a unit or a label as much as a sentence.
              {cr.dimmest ? <> <code>{cr.dimmest}</code> is the dimmest tone for text.</> : null}
              {cr.next ? <> <code>{cr.next}</code> ({fmt(cr.ratio('dark', cr.next))}:1 dark, {fmt(cr.ratio('light', cr.next))}:1 light) and below draw borders and marks, never words.</> : null}
            </p>
            <div className="pt-ds-scale" role="table" aria-label="Interface color tokens">
              <div className="pt-ds-scale-head" role="row"><span role="columnheader">Token</span><span role="columnheader" className="role-h">Use</span><span role="columnheader">Dark</span><span role="columnheader">Light</span></div>
              {scale.map((k) => (
                <div key={k} className="pt-ds-scale-row" role="row" data-token={k}>
                  <span className="tok" role="cell"><Copy text={`var(${k})`} label={k} className="pt-ds-var" /></span>
                  <span className="role" role="cell">{SCALE_ROLES[k]}</span>
                  {(['dark', 'light'] as const).map((th) => {
                    const r = k === '--pt-950' ? undefined : cr.ratio(th, k);
                    return (
                      <span key={th} className="pt-ds-val" role="cell" data-theme={th}>
                        <i style={{ background: tokens[th][k] }} />
                        <Copy text={hexOf(tokens[th][k])!} label={hexOf(tokens[th][k])} className="pt-ds-var" />
                        {r === undefined ? null : (
                          <span className="pt-ds-cr" data-text={r >= TEXT_CONTRAST || undefined}
                            title={`Contrast with --pt-950 (${th}): ${fmt(r)}:1${r >= TEXT_CONTRAST ? '' : ', not for text'}`}>
                            {fmt(r)}<span className="pt-ds-sr">:1 contrast</span>
                          </span>
                        )}
                      </span>
                    );
                  })}
                </div>
              ))}
            </div>

            <h3 className="pt-ds-h3">Code</h3>
            <div className="pt-ds-scale" role="table" aria-label="Code color tokens">
              {code.map((k) => (
                <div key={k} className="pt-ds-scale-row" role="row" data-token={k}>
                  <span className="tok" role="cell"><Copy text={`var(${k})`} label={k} className="pt-ds-var" /></span>
                  <span className="role" role="cell">{CODE_ROLES[k]}</span>
                  {(['dark', 'light'] as const).map((th) => (
                    <span key={th} className="pt-ds-val" role="cell" data-theme={th}>
                      <i style={{ background: tokens[th][k] }} />
                      <Copy text={hexOf(tokens[th][k])!} label={hexOf(tokens[th][k])} className="pt-ds-var" />
                    </span>
                  ))}
                </div>
              ))}
            </div>
          </Section>

          {/* ── TYPE ── */}
          <Section id="type" label="Type" title="Mono for the machine, Inter for prose."
            lead="JetBrains Mono sets everything a machine could print: headlines, labels, buttons, numbers, code. Inter sets sentences.">
            <div className="pt-ds-grid2">
              <div className="pt-ds-family">
                <span className="pt-label">JetBrains Mono</span>
                <div className="glyphs" style={{ fontFamily: MONO }}>Aa 0123 {'{ }'}</div>
                <p>Regular 400 and Medium 500. The wordmark, h1–h3, labels, tabs, buttons, prices, code.{' '}
                  <a href="https://www.jetbrains.com/lp/mono/" target="_blank" rel="noopener noreferrer">jetbrains.com/lp/mono</a></p>
              </div>
              <div className="pt-ds-family">
                <span className="pt-label">Inter</span>
                <div className="glyphs" style={{ fontFamily: "var(--font-inter), Inter, system-ui, sans-serif" }}>Aa Sandboxes</div>
                <p>Regular 400 to Semibold 600. Paragraphs, descriptions, card copy, form text.{' '}
                  <a href="https://rsms.me/inter/" target="_blank" rel="noopener noreferrer">rsms.me/inter</a></p>
              </div>
            </div>
            <div className="pt-ds-type" style={{ marginTop: 16 }}>
              <div className="pt-ds-type-row">
                <p className="sample pt-hero-h1" style={{ margin: 0 }}>The sandbox cloud for AI agents.</p>
                <div className="spec"><b>Hero</b><span>.pt-hero-h1 · Mono 500 · clamp(28px, 3vw, 40px) / 1.22 · −0.015em</span></div>
              </div>
              <div className="pt-ds-type-row">
                <p className="sample text-[26px] sm:text-[34px] leading-[1.12]" style={{ fontFamily: MONO, letterSpacing: '-0.015em' }}>What runs on Platinum.</p>
                <div className="spec"><b>Section</b><span>h2 · Mono 400 · 26px → 34px / 1.12 · −0.015em</span></div>
              </div>
              <div className="pt-ds-type-row">
                <p className="sample text-[15px] leading-relaxed" style={{ color: 'var(--pt-300)' }}>Small, powerful computers for AI agents. They stop and resume at any time, and bill by the second.</p>
                <div className="spec"><b>Body</b><span>Inter 400 · 15px / 1.625 · --pt-300</span></div>
              </div>
              <div className="pt-ds-type-row">
                <p className="sample" style={{ fontSize: 13.5, lineHeight: 1.55, color: 'var(--pt-300)' }}>Build your agent cloud around any harness.</p>
                <div className="spec"><b>Small</b><span>Inter 400 · 13.5px / 1.55 · card copy</span></div>
              </div>
              <div className="pt-ds-type-row">
                <span className="sample pt-label">Use cases</span>
                <div className="spec"><b>Label</b><span>.pt-label · Mono 500 · 10px · 0.22em · uppercase · --pt-500</span></div>
              </div>
              <div className="pt-ds-type-row">
                <pre className="sample pt-code" style={{ padding: 0 }}>pt sandbox create -t pt-base</pre>
                <div className="spec"><b>Code</b><span>.pt-code · Mono 400 · 13px / 1.75 · never wraps</span></div>
              </div>
            </div>
            <ul className="pt-ds-rules">
              <li>Headlines are sentences and end with a period: &quot;Talk to us.&quot;, &quot;Start building.&quot;</li>
              <li>Uppercase only for labels, tabs and buttons, always tracked 0.12em or more.</li>
              <li>Numbers that line up get <code>tabular-nums</code>, which also sets them in Mono.</li>
            </ul>
          </Section>

          {/* ── SURFACES ── */}
          <Section id="surfaces" label="Surfaces" title="Flat, square, hairline."
            lead="Machined metal: sharp corners, one-pixel lines, no shadows on the page. Depth comes from the tonal scale, not from boxes stacked on boxes.">
            <div className="pt-ds-grid3">
              <Spec name="Hairline" classes={['pt-frame']} note="1px of --pt-800. The only border.">
                <div className="pt-frame pt-ds-hover">One frame per artifact.</div>
              </Spec>
              <Spec name="Hover" classes={['pt-frame-hover']} note="The border steps up to --pt-machined. Hover it.">
                <div className="pt-frame pt-frame-hover pt-ds-hover">Machined on hover.</div>
              </Spec>
              <Spec name="Metal" classes={['pt-metal']} note="The platinum gradient, on one word of a headline.">
                <span className="pt-metal" style={{ fontFamily: MONO, fontSize: 30, letterSpacing: '-0.015em' }}>Lower bill.</span>
              </Spec>
            </div>
            <ul className="pt-ds-rules">
              <li>Corners are square everywhere. <code>.landing-root</code> forces <code>border-radius: 0</code> on every element.</li>
              <li>One frame per artifact: no nested boxes, no floating strips, no cards overlapping cards.</li>
              <li>Dark is the default. Light applies only when the visitor picks it, never from the system setting.</li>
              <li>Hover changes color in 140–160 ms, ease. Content does not move on its own.</li>
            </ul>
          </Section>

          {/* ── COMPONENTS ── */}
          <Section id="components" label="Components" title="The parts, live."
            lead="Live, drawn by the site's own classes. Copy a class name from under each one.">
            <div className="pt-ds-grid2">
              <Spec name="Buttons" classes={['pt-btn-primary', 'pt-btn-secondary']} note="Primary is the filled platinum chip; one per view.">
                <a className="pt-btn-primary" href="#components">Get started</a>
                <a className="pt-btn-secondary" href="#components">Read the docs</a>
              </Spec>
              <Spec name="Quiet link" classes={['pt-cta-quiet']} note="The landing's hero call to action: text with a hairline under it.">
                <a className="pt-cta-quiet" href="#components">Open the dashboard →</a>
              </Spec>
              <Spec name="Action cells" classes={['pt-cm-act', 'primary']} note="Two choices side by side, a title and one line of detail each." wide stage="left">
                <div className="pt-cm-actions" style={{ width: '100%' }}>
                  <a className="pt-cm-act primary" href="#components"><span className="pt-cm-act-t">Book a 20-min call <span aria-hidden>→</span></span><span className="pt-cm-act-s">Google Meet · 20 min</span></a>
                  <a className="pt-cm-act" href="#components"><span className="pt-cm-act-t">Email us <span aria-hidden>→</span></span><span className="pt-cm-act-s">hello@platinum.dev</span></a>
                </div>
              </Spec>
              <Spec name="Segmented control" classes={['pt-seg']} note="Equal segments on shared hairlines; the pick is the filled chip.">
                <SegDemo />
              </Spec>
              <Spec name="Slider" classes={['pt-range']} note="A 2px track filled to the value, a square thumb.">
                <RangeDemo />
              </Spec>
              <Spec name="Tabs" classes={['pt-tab']} note="Uppercase, tracked; the active tab gets a platinum underline.">
                <TabsDemo />
              </Spec>
              <Spec name="Field" classes={['pt-ct-field']} note="44px tall, hairline; the border turns platinum on focus." stage="left">
                <input className="pt-ct-field" placeholder="Work email" aria-label="Work email (example)" />
              </Spec>
              <Spec name="Code block" classes={['pt-code']} note="Tabs above, code straight in the frame; long lines scroll inside it." wide stage="flush">
                <div className="pt-frame" style={{ width: '100%', borderLeft: 0, borderRight: 0, borderTop: 0 }}><InstallCode html={codeHtml} /></div>
              </Spec>
              <Spec name="Disclosure" classes={['pt-faq']} note="Native details and summary: no script." wide stage="flush">
                <div style={{ width: '100%' }}>
                  <details className="pt-faq pt-frame-b" style={{ borderTop: 0 }}>
                    <summary className="pt-faq-q" style={{ padding: '18px 16px' }}>
                      <span>What is a sandbox?</span>
                      <span className="pt-faq-mark" aria-hidden><svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M4.5 2.5 L8 6 L4.5 9.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" /></svg></span>
                    </summary>
                    <div className="pt-faq-a" style={{ padding: '0 16px 20px' }}>A small computer with its own kernel, disk and network, for one agent or one job.</div>
                  </details>
                </div>
              </Spec>
              <Spec name="Section band" classes={['pt-band', 'pt-label']} note="Every section opens with it: a label and a hairline, nothing on the right." wide stage="left">
                <div className="pt-band" style={{ margin: 0, width: '100%' }}><span className="pt-label">Pricing</span></div>
              </Spec>
            </div>
          </Section>

          {/* ── 3D ── */}
          <Section id="three-d" label="3D" title="Voxels and scenes."
            lead="Two kinds of depth. Voxel art is flat SVG drawn in true cubes. The scenes are the landing's WebGL journey, from a satellite down to the Planck length.">
            <h3 className="pt-ds-h3">Voxel art</h3>
            <div className="pt-ds-vox">
              {VOXELS.map((v) => (
                <figure key={v.id} className={`pt-ds-vox-cell${v.wide ? ' wide' : ''}`}>
                  {/* the 404 keeps its own bright resting tones (.pt-nf-art), as on the 404 page */}
                  <div className={v.bright ? 'pt-nf-art' : 'pt-fcard-art'}>{v.art}</div>
                  <figcaption>
                    <span className="pt-ds-name">{v.name}</span><span className="pt-ds-vox-where">{v.where}</span>
                    <span className="pt-ds-acts">
                      {(['dark', 'light'] as const).map((g) => (
                        <a key={g} className="pt-ds-chip" href={voxelFile(v.id, g)} download title={`${v.name} for ${g} grounds, ${size(bytes(voxelFile(v.id, g)))}`}>SVG {g}</a>
                      ))}
                    </span>
                  </figcaption>
                </figure>
              ))}
            </div>
            <ul className="pt-ds-rules">
              <li>True cubes: the vertical edge is as long as the horizontal ones (14.8 against 13 and 7), or the cubes read squashed.</li>
              <li>A filled, fat-stroked silhouette sits under the faces, so only the outer contour shows. A stroke-only underlay reads as wireframe.</li>
              <li>Three face tints and a brighter accent set, from the <code>--vox-*</code> tokens. Never violet.</li>
              <li>One scale per set: every use-case scene shares one cube size.</li>
              <li>Each piece brightens one step on hover in its card. The 404 stands alone, so it rests in the bright tones.</li>
              <li>The SVG files are the same markup with the tones written in: <i>dark</i> for dark grounds, <i>light</i> for light ones.</li>
            </ul>

            <h3 className="pt-ds-h3">Scenes</h3>
            <div className="pt-ds-grid2 pt-ds-renders">
              {RENDERS.map((r) => {
                const p = r.scene === 'launch' ? null : sceneProgress(r.scene, r.s);
                return (
                  <figure key={r.id} className={`pt-ds-render${r.darkOnly ? ' dark-only' : ''}`}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={r.preview} width={1200} height={750} loading="lazy" decoding="async"
                      alt={p === null ? `${r.name}: the sign-in launch tower on its pad` : `${r.name}: the landing's scene where it reads "${LINES[lineAt(p)]}"`} />
                    <figcaption>
                      <span className="pt-ds-name">{r.name}</span>
                      {p === null
                        ? <span className="pt-ds-render-meta">The sign-in screen. Dark in both themes.</span>
                        : <span className="pt-ds-render-meta"><Scale p={p} /><q>{LINES[lineAt(p)]}</q></span>}
                      <span className="pt-ds-acts">
                        <a className="pt-ds-chip" href={r.href} download title={`${r.w}×${r.h}`}>JPG · {r.w}×{r.h} · {size(bytes(r.href))}</a>
                      </span>
                    </figcaption>
                  </figure>
                );
              })}
            </div>

            <h3 className="pt-ds-h3">How they are built</h3>
            <p className="pt-ds-p">Every scene is code in <code>app/_landing/journey/</code>, drawn live; nothing is a video or a baked model.</p>
            <ul className="pt-ds-facts">
              <li><b>Pipeline</b><span>One WebGL renderer and <code>SceneManager</code>. Each scene renders to a half-float target with 4× MSAA; neighbouring bands crossfade; a bright pass and two blur passes make the bloom; the present pass applies ACES, sRGB and grain and writes coverage to alpha, so the canvas is transparent over the violet field (Paper Shaders <code>GrainGradient</code>). On this page three.js loads only when the viewer below is turned on.</span></li>
              <li><b>Satellite</b><span>Landing, bands 1 and 2 (&ldquo;{LINES[0]}&rdquo;, &ldquo;{LINES[1]}&rdquo;). An isometric CAD wireframe, platinum edges over dark fills: a multi-module bus, trussed solar wings, a high-gain dish, antennae and a gridded ion engine. Scrolling freezes the spin, turns the engine to the camera and dollies in, and the engine lights: violet grid, chamber glow, plume. Follows the mouse.</span></li>
              <li><b>Catalyst lattice</b><span>Landing, band 3 (&ldquo;{LINES[2]}&rdquo;). An open platinum crystal: dark spheres with a violet Fresnel rim, faint bonds, and bright ion streaks through the channels.</span></li>
              <li><b>Atomic lattice</b><span>Landing, band 4 (&ldquo;{LINES[3]}&rdquo;). One hydrogen atom from a single shader on a plane: a noisy radial electron density mapped through the violet ramp, with grain in the density so the speckle is coloured. The shells breathe; the field clears to black around it.</span></li>
              <li><b>Quark confinement</b><span>Landing, band 5 (&ldquo;{LINES[4]}&rdquo;). A 2D physics simulation, head-on: quarks and antiquarks as glossy balls marked u and d, bound by gluon springs into baryons and mesons. A click injects a quark&ndash;antiquark pair; a pair that meets annihilates.</span></li>
              <li><b>Planck foam and cube</b><span>Landing, band 6 (&ldquo;{LINES[5]}&rdquo;, &ldquo;{LINES[6]}&rdquo;). A 2D foam lattice coarsens to one square, which becomes the front face of a wireframe cube that then turns. An orthographic camera keeps the hand-off seamless.</span></li>
              <li><b>Launch tower</b><span>The sign-in screen. Raw WebGL2, no three.js: a CAD-wireframe tower and stack with PLATINUM stencilled upright on the booster, over one exhaust cloud of 320 puffs rolling on a vortex ring. It lifts off on sign-in. Capped at 30 fps; without float render targets it is skipped.</span></li>
              <li><b>Voxel art</b><span>Features, use cases and the 404. Flat SVG from <code>app/_landing/feature-art.tsx</code>, true isometric cubes in the <code>--vox-*</code> tones; no WebGL.</span></li>
            </ul>

            <h3 className="pt-ds-h3">Live</h3>
            <SceneViewer choices={viewerChoices} />
            <ul className="pt-ds-rules">
              <li>The scenes are decoration. A browser without WebGL gets the render, never an error.</li>
              <li>Reduce motion holds every scene still. It moves only with the scroll, or with Depth here.</li>
              <li>The light theme shows the scenes inverted, as engraving on paper. The launch tower stays dark.</li>
              <li>The field is violet and so is the glow. Words on a scene are platinum, never violet.</li>
            </ul>
          </Section>

          {/* ── VOICE ── */}
          <Section id="voice" label="Voice" title="Say it plainly."
            lead="The product is Platinum. platinum.dev is its address. In a sentence it is Platinum, not PLATINUM: the capitals belong to the wordmark.">
            <div className="pt-ds-grid2">
              <div className="pt-ds-quote">
                <blockquote>{ONE_LINER}</blockquote>
                <footer><span>One line</span><Copy text={ONE_LINER} label="Copy" /></footer>
              </div>
              <div className="pt-ds-quote">
                <blockquote>{SHORT}</blockquote>
                <footer><span>Short description</span><Copy text={SHORT} label="Copy" /></footer>
              </div>
            </div>
            <div className="pt-ds-terms" role="table" aria-label="Terms">
              <div role="row"><span role="columnheader">Say</span><span role="columnheader">Not</span></div>
              <div role="row"><span role="cell">sandbox</span><span role="cell"><s>box</s>, <s>VM</s>, <s>machine</s>, <s>environment</s></span></div>
              <div role="row"><span role="cell">template</span><span role="cell"><s>blueprint</s></span></div>
              <div role="row"><span role="cell">image (a Docker or OCI image)</span><span role="cell"><s>image</s> for anything else</span></div>
            </div>
            <ul className="pt-ds-rules">
              <li>Short sentences, active voice, present tense. One idea per sentence.</li>
              <li>State numbers as published. Speed claims follow the status page, not a best run.</li>
            </ul>
          </Section>
        </main>
      </div>
      <footer className="pt-ds-foot">
        <a href="/" className="hit-area-y-3 hit-area-x-2">platinum.dev</a>
        <span>by <a href="https://kortix.com" target="_blank" rel="noopener noreferrer" className="hit-area-y-3 hit-area-x-2">Kortix</a></span>
      </footer>
    </div>
  );
}
