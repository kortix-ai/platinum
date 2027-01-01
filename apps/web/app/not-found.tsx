// 404 — the root not-found, which Next also serves for any unmatched URL.
// Inside the site's shared header and footer, on the landing's cell grid (2026-11-30): one cell, the message in the
// middle, Inter like the landing. The art is the voxel "404" whose zero is missing (NotFoundArt).
// Minimal by design: one illustration, one line, two ways out.

import './_landing/landing.css';
import './_site/status-page.css';
import { NotFoundArt } from './_landing/feature-art';
import { SiteShell } from './_site/site-chrome';

export const metadata = { title: 'Page not found' };

export default function NotFound() {
  return (
    <SiteShell grid className="pt-status">
      {/* one full-width cell: no gutter cells either side (the owner's call, 2026-11-30) */}
      <div className="pl-row-full">
        <div className="st-cell">
          <div className="st-art pt-nf-art"><NotFoundArt /></div>
          <span className="pt-eyebrow">Error 404</span>
          <h1 className="pt-section-h st-h1">Page <strong>not found.</strong></h1>
          <p className="st-lead">This URL does not match a page on Platinum.</p>
          <div className="st-btns">
            <a href="/" className="pt-btn-primary">Back home</a>
            <a href="/docs" className="pt-btn-secondary">Read the docs</a>
          </div>
        </div>
      </div>
    </SiteShell>
  );
}
