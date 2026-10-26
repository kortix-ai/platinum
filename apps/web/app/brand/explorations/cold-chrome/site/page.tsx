// /brand/explorations/cold-chrome/site — the full homepage mock for the Cold
// Chrome direction. An exploration, not live.

import type { Metadata } from 'next';
import SiteView from './view';

export const metadata: Metadata = {
  title: 'Cold Chrome homepage — exploration',
  robots: { index: false },
};

export default function ColdChromeSite() {
  return <SiteView />;
}
