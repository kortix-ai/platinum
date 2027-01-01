'use client';

// Records the scan: a named "qr_scan" event with the card id, on top of the page
// view the root layout's <Analytics /> already sends for /cm/<id>. When the page
// offers choices (cm-choices.tsx, links marked data-cm-choice), a click also sends
// a beacon to /cm/<id>/choice naming the one picked. The beacon never stands in
// the way: the link navigates on its own, the beacon is fire-and-forget. Nothing
// else: the page never navigates or opens the mail app on its own.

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

  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.('a[data-cm-choice]');
      const choice = a?.getAttribute('data-cm-choice');
      if (!choice) return;
      try { navigator.sendBeacon(`/cm/${id}/choice`, choice); } catch { /* no beacon: the click still navigates */ }
      try { track('cm_choice', { id, choice }); } catch { /* analytics blocked */ }
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, [id]);
  return null;
}
