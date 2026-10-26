// /brand/explorations/orbital-lab/site — the Orbital Lab homepage, full page.

import type { Metadata } from 'next';
import Homepage from '../homepage';

export const metadata: Metadata = {
  title: 'Orbital Lab — homepage',
  description: 'Platinum brand exploration 01, Orbital Lab: the homepage.',
  robots: { index: false },
};

export default function OrbitalLabSite() {
  return (
    <div className="bb ol">
      <Homepage standalone />
    </div>
  );
}
