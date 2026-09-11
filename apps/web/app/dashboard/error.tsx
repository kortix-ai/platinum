'use client';

// Error boundary for /dashboard. Same exposure as /admin and no reported bug
// yet: one ~10000-line client SPA on a single mount, so any unhandled throw
// anywhere in it unmounts the whole thing. /admin proved on 2026-09-02 what
// that costs — see components/panel-error.tsx.
//
// This one faces CUSTOMERS, which is why it is worth adding before rather than
// after the incident.

import { PanelError } from '@/components/panel-error';

export default function DashboardError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return <PanelError surface="dashboard" error={error} reset={reset} />;
}
