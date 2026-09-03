'use client';

// Admin route is a tiny stub that dynamic-imports the real app with ssr:false.
//
// The original reason was that ./admin-app did `import { Terminal } from 'xterm'`
// at module top level and xterm touches `self` at evaluation time, crashing Node
// SSR with `ReferenceError: self is not defined`. That import is GONE — the
// terminal moved to components/sandbox-terminal.tsx, which loads xterm from the
// CDN inside an effect — so that specific crash no longer applies.
//
// ssr:false STAYS anyway, and deliberately: admin is a ~6500-line client-only
// SPA behind Google OAuth that is never indexed, so server rendering it buys
// nothing and only adds `typeof window` hazards to every initialiser in it (see
// the SSR caveat in AGENTS.md). Keeping the stub is the cheap side of that trade.

import dynamic from 'next/dynamic';

const AdminApp = dynamic(() => import('./admin-app'), { ssr: false });

export default function Page() {
  return <AdminApp />;
}
