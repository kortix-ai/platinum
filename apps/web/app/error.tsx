'use client';

// The error page: what a reader sees when a page throws while rendering. It must render even when the page around it
// failed, so it carries no site header (the header reads the blog list on the server); it is one cell on the ground,
// like the sign-in screen, with the wordmark home, a retry, and the error's reference for support.
// Same look as the 404 (app/_site/status-page.css): the landing's cells, Inter.

import { useEffect } from 'react';
import PtLogo from '@/components/pt-logo';
import './_landing/landing.css';
import './_landing/grid.css';
import './_site/status-page.css';

export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <div className="landing-root pl-root pt-status st-alone">
      <main className="pl-cell st-cell">
        <a href="/" className="st-mark" aria-label="Platinum home"><PtLogo /></a>
        <span className="pt-eyebrow">Error</span>
        <h1 className="pt-section-h st-h1">Something <strong>went wrong.</strong></h1>
        <p className="st-lead">This page failed to load. Try again, or go back home.</p>
        <div className="st-btns">
          <button type="button" className="pt-btn-primary" onClick={() => reset()}>Try again</button>
          <a href="/" className="pt-btn-secondary">Back home</a>
        </div>
        {error.digest ? <p className="st-ref">Reference <code>{error.digest}</code></p> : null}
      </main>
    </div>
  );
}
