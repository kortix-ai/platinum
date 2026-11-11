'use client';

// Records the scan: a named "qr_scan" event with the card id, on top of the page
// view the root layout's <Analytics /> already sends for /cm/<id>. Nothing else:
// the page never navigates or opens the mail app on its own.

import { useEffect } from 'react';
import { track } from '@vercel/analytics';
import { ensureAnalyticsQueue } from '@/lib/cm-links';

export default function CmClient({ id }: { id: string }) {
  useEffect(() => {
    try {
      ensureAnalyticsQueue(window as unknown as Parameters<typeof ensureAnalyticsQueue>[0]);
      track('qr_scan', { id });
    } catch {
      // analytics blocked: the page view (if any) still counts
    }
  }, [id]);
  return null;
}
