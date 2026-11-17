'use client';

// One client-side probe from the original landing page: /api/auth/get-session → if signed in, swap the
// "Get Started" CTAs to "Dashboard". (It also un-hid an empty #hero-signup link when signups were open: an
// unnamed link in the tab order, axe link-name, so both went.)
// Edits DOM by id (same selectors the static page used) so the server-rendered
// markup stays in app/page.tsx unchanged.

import { useEffect } from 'react';

export default function LandingCtaProbe() {
  useEffect(() => {
    fetch('/api/auth/get-session', { credentials: 'include' })
      .then(r => (r.ok ? r.json() : null))
      .then(s => {
        if (!s?.user) return;
        const navCta = document.getElementById('nav-cta') as HTMLAnchorElement | null;
        if (navCta) { navCta.textContent = 'Dashboard →'; navCta.href = '/dashboard'; }
        const heroCta = document.getElementById('hero-cta-primary') as HTMLAnchorElement | null;
        if (heroCta) { heroCta.textContent = 'Open dashboard'; heroCta.href = '/dashboard'; }
      })
      .catch(() => {});
  }, []);

  return null;
}
