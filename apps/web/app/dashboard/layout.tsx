// The dashboard's own layout: only the full-size browser view's early reads (live-prime.ts PRIME_SCRIPT), inline
// in the HTML so they start while the dashboard's code is still loading. The script does nothing at any other
// address. Everything else of the dashboard is its page (page.tsx).
import { PRIME_SCRIPT } from './live-prime';

export default function DashboardLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: PRIME_SCRIPT }} />
      {children}
    </>
  );
}
