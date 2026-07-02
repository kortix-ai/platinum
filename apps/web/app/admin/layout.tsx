import type { ReactNode } from 'react';

// Scopes the light theme (see `.pt-light` in globals.css) to the whole admin
// route — its login, loading and authed-shell states plus the always-mounted
// DialogHost — without touching the shared dark `<body>`. Landing (`/`) and docs
// (`/docs`) never carry this class, so they stay dark. Every admin modal renders
// inline (no portals), so this single wrapper reaches all of them.
export default function AdminLayout({ children }: { children: ReactNode }) {
  return <div className="pt-light">{children}</div>;
}
