// /brand/explorations/orbital-lab — brand exploration 01, "Orbital Lab":
// the research-lab grammar (indexed tabs, hairline cells, FIG. plates, big
// mono covers, a spectrum of signal accents) carried by Platinum's space
// subjects. A direction board, not live.

import type { Metadata } from 'next';
import Board from './board';

export const metadata: Metadata = {
  title: 'Orbital Lab — exploration',
  description: 'Platinum brand exploration 01: Orbital Lab.',
  robots: { index: false },
};

export default function OrbitalLabPage() {
  return <Board />;
}
