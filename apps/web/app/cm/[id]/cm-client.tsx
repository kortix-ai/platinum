'use client';

// Records the scan (a named event with the card id, on top of the page view the
// root layout's <Analytics /> already sends for /cm/<id>), then opens the drafted
// email. The redirect waits ≤ 400 ms so the event leaves first; if the browser has
// no mail handler, the page's own button and link stay on screen.

import { useEffect } from 'react';
import { track } from '@vercel/analytics';

export const OPEN_DELAY_MS = 400;

export default function CmClient({ id, mailto }: { id: string; mailto: string }) {
  useEffect(() => {
    try {
      track('qr_scan', { id });
    } catch {
      // analytics blocked: the page view (if any) still counts; open the email anyway
    }
    const t = window.setTimeout(() => {
      window.location.href = mailto;
    }, OPEN_DELAY_MS);
    return () => window.clearTimeout(t);
  }, [id, mailto]);
  return null;
}
