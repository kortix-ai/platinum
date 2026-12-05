// /live#<cdp_url>: a browser's live view for a live link (POST /v1/browsers/:id/live-url,
// docs/browsers.md "Live view"). Made to sit in another site's iframe: next.config.ts lets any
// site frame this path, because the link in the fragment is the only access and no server sees
// it. The page connects nowhere but the link's own socket (live-page.tsx).
import type { Metadata } from 'next';
import LivePage from './live-page';
import './live.css';

export const metadata: Metadata = {
  title: { absolute: 'Platinum live view' },
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};

export default function Page() {
  return <LivePage />;
}
