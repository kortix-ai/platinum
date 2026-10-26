// Phosphor — exploration. Platinum as the terminal at mission control.
// Its own faces, scoped to this board: Sixtyfour (display, with a scanline
// axis), IBM Plex Mono (text and interface), Silkscreen (micro labels), and
// VT323 for the alternates panel only.

import type { Metadata } from 'next';
import { IBM_Plex_Mono, Silkscreen, Sixtyfour, VT323 } from 'next/font/google';
import './phosphor.css';

export const metadata: Metadata = {
  title: 'Phosphor — exploration',
  description: 'Platinum brand exploration: the terminal at mission control.',
  robots: { index: false },
};

const sixtyfour = Sixtyfour({ subsets: ['latin'], weight: 'variable', axes: ['BLED', 'SCAN'], variable: '--font-sixtyfour', display: 'swap' });
const plex = IBM_Plex_Mono({ subsets: ['latin'], weight: ['300', '400', '500'], variable: '--font-plex', display: 'swap' });
const silk = Silkscreen({ subsets: ['latin'], weight: '400', variable: '--font-silk', display: 'swap' });
const vt = VT323({ subsets: ['latin'], weight: '400', variable: '--font-vt', display: 'swap' });

export default function PhosphorLayout({ children }: { children: React.ReactNode }) {
  return <div className={`${sixtyfour.variable} ${plex.variable} ${silk.variable} ${vt.variable}`}>{children}</div>;
}
