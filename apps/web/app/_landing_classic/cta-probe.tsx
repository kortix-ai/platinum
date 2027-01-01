'use client';

// One client-side probe from the original landing page: /api/auth/get-session → if signed in, swap the
// nav's "Sign in" to "Dashboard". The left pane's Copy prompt stays: it helps a signed-in visitor too. (It also un-hid an empty #hero-signup link when signups were open: an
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
      })
      .catch(() => {});
  }, []);

  return null;
}
