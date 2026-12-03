// Fumadocs shell for the whole docs site (guides + API reference — one tree).
// Route group so the layout stays scoped; docs.css cannot leak into
// dashboard/admin. Light/dark both supported — platinum has a night finish
// and a showroom finish (see docs.css).
import { DocsLayout } from 'fumadocs-ui/layouts/docs';
import { RootProvider } from 'fumadocs-ui/provider/next';
import { source } from '@/lib/source';
import { AUTOMATION_POLICY } from '@/lib/agent-discovery';
import { AskAI } from '@/components/ask-ai';
import { DocsThemeToggle } from '@/components/docs-theme-toggle';
import { DocsSidebarShortcut } from '@/components/docs-sidebar-shortcut';
import PtLogo from '@/components/pt-logo';
import type { ReactNode } from 'react';
import './docs.css';

// Every page outside the API reference, and /docs itself: the "Documentation" tab's pages.
const DOCS_URLS = new Set(['/docs', ...source.getPages().map((p) => p.url).filter((u) => !u.startsWith('/docs/api') && !u.startsWith('/docs/self-hosting'))]);

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <div className="pt-docs-root">
      {/* storageKey pt-theme = the ONE global theme preference — shared with
          the landing toggle and the dashboard/admin SPAs (layout.tsx boot). */}
      <RootProvider theme={{ storageKey: 'pt-theme', defaultTheme: 'dark', enableSystem: false }}>
        <DocsLayout
          tree={source.pageTree}
          nav={{
            title: (
              <PtLogo suffix="DOCS" />
            ),
          }}
          sidebar={{
            // The switcher at the top of the sidebar names the half of the docs a page is in. Fumadocs shows it
            // only on a page one of its tabs matches, and a tab matched its url and the pages under it: the first
            // tab was /docs/quickstart, so the switcher showed on Quickstart and the API pages and was gone from
            // every other guide. DOCS_URLS lists every guide, so it shows on all of them.
            tabs: [
              { title: 'Documentation', description: 'Concepts, guides & SDKs', url: '/docs', urls: DOCS_URLS },
              { title: 'API reference', description: 'Every endpoint, live', url: '/docs/api' },
              { title: 'Self-hosting', description: 'Run Platinum on your own servers', url: '/docs/self-hosting' },
            ],
            // The foot of the sidebar, on desktop and in the phone's menu drawer alike: the automation policy as one
            // quiet line (it used to be a strip above every page), then the theme buttons and the X link.
            footer: (
              <>
                <p className="pt-foot-note" aria-label="Automation guidance">
                  {AUTOMATION_POLICY}{' '}
                  <a href="/automation.md">Automation guidance</a>.
                </p>
                <DocsThemeToggle />
              </>
            ),
          }}
          // Fumadocs' own round switch is replaced by DocsThemeToggle in the sidebar footer.
          themeSwitch={{ enabled: false }}
        >
          {children}
        </DocsLayout>
        {/* ⌘B / Ctrl+B folds and opens the sidebar; outside the layout grid, it renders nothing */}
        <DocsSidebarShortcut />
        <AskAI />
      </RootProvider>
    </div>
  );
}
