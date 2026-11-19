// Chrome shared by /blog and /blog/<slug>: the site header (brand menu, Docs, Contact, theme) and footer, on the
// landing's tokens. A component, not app/blog/layout.tsx: with no post /blog renders the site 404, which brings
// its own header, and a layout would wrap that in a second one.
import '../_landing/landing.css';
import './blog.css';
import BrandMenu from '@/components/brand-menu';
import ThemeToggle from '../_landing/theme-toggle';
import { BLOG_RSS_PATH } from '@/lib/blog-routes';
import type { ReactNode } from 'react';

export function BlogShell({ children }: { children: ReactNode }) {
  return (
    <div className="landing-root pt-blog">
      <header className="pt-blog-top">
        <div>
          <BrandMenu style={{ color: 'var(--pt-100)' }} />
          <nav className="pt-blog-nav" aria-label="Site">
            <a href="/docs">Docs</a>
            <a href="/contact" className="pt-blog-nav-wide">Contact</a>
            <ThemeToggle />
          </nav>
        </div>
      </header>
      <main className="pt-blog-wrap">{children}</main>
      <footer className="pt-blog-foot">
        <div>
          <span>© 2026 Kortix AI Corp</span>
          <nav aria-label="Footer">
            <a href={BLOG_RSS_PATH}>RSS</a>
            <a href="/privacy">Privacy</a>
            <a href="/terms">Terms</a>
          </nav>
        </div>
      </footer>
    </div>
  );
}
