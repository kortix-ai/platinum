// /brand/explorations/ground-control/site — the Ground Control homepage mock.

import type { Metadata } from 'next';
import Home from './home';

export const metadata: Metadata = { title: 'Ground Control homepage — exploration', robots: { index: false } };

export default function GroundControlSite() {
  return <Home />;
}
