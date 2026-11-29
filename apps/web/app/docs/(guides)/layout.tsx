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
            tabs: [
              { title: 'Guides', description: 'How-to & concepts', url: '/docs/quickstart' },
              { title: 'API Reference', description: 'Every endpoint, live', url: '/docs/api' },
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
