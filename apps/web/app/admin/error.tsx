'use client';

// Error boundary for /admin. See components/panel-error.tsx for why this route
// needs one: without it, one throwing useEffect in TerminalModal took the whole
// panel down to the browser's generic "This page couldn't load" (prod,
// 2026-09-02).

import { PanelError } from '@/components/panel-error';

export default function AdminError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return <PanelError surface="admin panel" error={error} reset={reset} />;
}
