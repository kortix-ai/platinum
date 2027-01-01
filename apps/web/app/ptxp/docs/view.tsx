// One docs page: the PTXP header with its private-beta badge, the pages, and
// the page rendered by the app's own safe Markdown view (../app/markdown.tsx).
// Server-rendered from ./pages.ts; no client code.
import { Markdown } from '../app/markdown';
import { PtxpLogo } from '../app/mark';
import { AgentLinkButton } from '../app/agent-link';
import { linkTopics, PAGES, type DocPage } from './pages';

const TOKENS = `
.ptxp-docs{--x-bg:#0a0a0c;--x-panel:#0e0e11;--x-sunk:#08080a;--x-line:#1e1e22;--x-fg:#e8e8ec;--x-dim:#a8a8af;--x-mut:#6e6e76;--x-accent:#6ebeff}
@media (prefers-color-scheme: light){.ptxp-docs{--x-bg:#ffffff;--x-panel:#fbfbfc;--x-sunk:#f6f6f8;--x-line:#e4e4e8;--x-fg:#18181b;--x-dim:#4a4a52;--x-mut:#6d6d75;--x-accent:#1f6fb5}}
`;

export function BetaBadge() {
  return (
    <span className="inline-flex items-center border border-[var(--x-accent)] px-2 py-0.5 text-[10px] uppercase tracking-[0.18em] text-[var(--x-accent)]" title="Enabled per organization by Platinum">
      Private beta
    </span>
  );
}

export function DocsView({ doc }: { doc: DocPage }) {
  return (
    <div className="ptxp-docs min-h-[100dvh] bg-[var(--x-bg)] text-[var(--x-fg)]">
      <style dangerouslySetInnerHTML={{ __html: TOKENS }} />
      <header className="border-b border-[var(--x-line)]">
        <div className="mx-auto flex h-14 max-w-5xl items-center gap-4 px-4 sm:px-6">
          <a href="/ptxp/docs" className="shrink-0 text-[var(--x-fg)]" aria-label="PTXP docs"><PtxpLogo suffix="docs" /></a>
          <BetaBadge />
          <AgentLinkButton className="ml-auto" />
          <a href="/ptxp/app" className="shrink-0 text-[11px] text-[var(--x-mut)] hover:text-[var(--x-fg)]">Open the app →</a>
        </div>
      </header>
      <div className="mx-auto grid max-w-5xl gap-8 px-4 py-8 sm:px-6 md:grid-cols-[12rem_1fr]">
        <nav aria-label="Pages" className="text-[12px]">
          <ul className="space-y-1">
            {PAGES.map((p) => (
              <li key={p.slug}>
                <a href={`/ptxp/docs/${p.slug}`} aria-current={p.slug === doc.slug ? 'page' : undefined}
                  className={p.slug === doc.slug ? 'text-[var(--x-fg)]' : 'text-[var(--x-mut)] hover:text-[var(--x-fg)]'}>
                  {p.slug === 'move' ? 'For agents: move this work' : p.title}
                </a>
              </li>
            ))}
          </ul>
          <p className="mt-6 text-[11px] leading-relaxed text-[var(--x-mut)]">
            Also in the terminal: <code>ptxp docs</code>. This page as Markdown: <a className="underline" href={`/ptxp/docs/${doc.slug}.md`}>{doc.slug}.md</a>
          </p>
        </nav>
        <main className="min-w-0 max-w-3xl">
          <Markdown text={linkTopics(doc.markdown)} />
        </main>
      </div>
    </div>
  );
}
