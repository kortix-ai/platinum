// Fumadocs shell for the whole docs site (guides + API reference — one tree).
// Route group so the layout stays scoped; docs.css cannot leak into
// dashboard/admin. Light/dark both supported — platinum has a night finish
// and a showroom finish (see docs.css).
import { DocsLayout } from 'fumadocs-ui/layouts/docs';
import { RootProvider } from 'fumadocs-ui/provider/next';
import { ThemeSwitch } from 'fumadocs-ui/layouts/shared/slots/theme-switch';
import { IBM_Plex_Sans } from 'next/font/google';
import { source } from '@/lib/source';
import { AskAI } from '@/components/ask-ai';
import type { ReactNode } from 'react';
import './docs.css';

const plex = IBM_Plex_Sans({
  subsets: ['latin'],
  weight: ['400', '500', '600'],
  variable: '--font-plex',
});

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <div className={`${plex.variable} pt-docs-root`}>
      <RootProvider>
        <DocsLayout
          tree={source.pageTree}
          nav={{
            title: (
              <span className="pt-docs-brand">
                <span className="pt-docs-brand-el">Pt</span>
                PLATINUM
              </span>
            ),
          }}
          sidebar={{
            tabs: [
              { title: 'Guides', description: 'How-to & concepts', url: '/docs/quickstart' },
              { title: 'API Reference', description: 'Every endpoint, live', url: '/docs/api' },
            ],
          }}
          // Default lives in the sidebar footer; we surface our own top-right.
          themeSwitch={{ enabled: false }}
        >
          {children}
        </DocsLayout>
        <div className="pt-theme-corner">
          <ThemeSwitch mode="light-dark" />
        </div>
        <AskAI />
      </RootProvider>
    </div>
  );
}
