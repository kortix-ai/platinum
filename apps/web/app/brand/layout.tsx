// The brand system's own faces, scoped to /brand until the switch-over.
// Unbounded is the logo and readout face. The type pairings the book can switch
// between (see the `data-type` tokens in _kit/brand.css) load here: Geist +
// Geist Mono, IBM Plex Sans + Mono, Inter Tight; JetBrains Mono and Inter
// still come from the root layout. The wordmark is drawn, not typeset.
// Syncopate, Unbounded and Michroma load only for the wordmark comparison.

import { Geist, Geist_Mono, IBM_Plex_Mono, IBM_Plex_Sans, Inter_Tight, Michroma, Syncopate, Unbounded } from 'next/font/google';
import Tweaks from './_kit/tweaks';
import './_kit/brand.css';

const geist = Geist({ subsets: ['latin'], variable: '--font-geist', display: 'swap' });
const geistMono = Geist_Mono({ subsets: ['latin'], variable: '--font-geist-mono', display: 'swap' });
const plexSans = IBM_Plex_Sans({ subsets: ['latin'], weight: ['300', '400', '500'], variable: '--font-plex-sans', display: 'swap' });
const plexMono = IBM_Plex_Mono({ subsets: ['latin'], weight: ['400', '500'], variable: '--font-plex-mono', display: 'swap' });
const interTight = Inter_Tight({ subsets: ['latin'], weight: ['300', '400', '500'], variable: '--font-inter-tight', display: 'swap' });
const michroma = Michroma({ subsets: ['latin'], weight: '400', variable: '--font-michroma', display: 'swap' });
const syncopate = Syncopate({ subsets: ['latin'], weight: '400', variable: '--font-syncopate', display: 'swap' });
const unbounded = Unbounded({ subsets: ['latin'], weight: ['300', '400'], variable: '--font-unbounded', display: 'swap' });

const VARS = [geist, geistMono, plexSans, plexMono, interTight, michroma, syncopate, unbounded].map((f) => f.variable).join(' ');

export default function BrandLayout({ children }: { children: React.ReactNode }) {
  return <div className={VARS}>{children}<Tweaks /></div>;
}
