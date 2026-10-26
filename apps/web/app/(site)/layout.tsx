// The site's faces: Geist for headlines and text, IBM Plex Mono for labels,
// tabs and code, Unbounded for the logo and readouts. JetBrains Mono and Inter still come from
// the root layout for the docs and dashboard. brand.css carries the plate and
// kit styles the site's visuals share with /brand. Plex Sans, Geist Mono,
// Unbounded and Michroma load for the Tweaks panel's alternatives.

import { Geist, Geist_Mono, IBM_Plex_Mono, IBM_Plex_Sans, Michroma, Unbounded } from 'next/font/google';
import Tweaks from '../brand/_kit/tweaks';
import '../brand/_kit/brand.css';

const geist = Geist({ subsets: ['latin'], variable: '--font-geist', display: 'swap' });
const geistMono = Geist_Mono({ subsets: ['latin'], variable: '--font-geist-mono', display: 'swap' });
const plexMono = IBM_Plex_Mono({ subsets: ['latin'], weight: ['400', '500'], variable: '--font-plex-mono', display: 'swap' });
const plexSans = IBM_Plex_Sans({ subsets: ['latin'], weight: ['300', '400', '500'], variable: '--font-plex-sans', display: 'swap' });
const michroma = Michroma({ subsets: ['latin'], weight: '400', variable: '--font-michroma', display: 'swap' });
const unbounded = Unbounded({ subsets: ['latin'], weight: ['300', '400'], variable: '--font-unbounded', display: 'swap' });

const VARS = [geist, geistMono, plexMono, plexSans, michroma, unbounded].map((f) => f.variable).join(' ');

export default function SiteLayout({ children }: { children: React.ReactNode }) {
  return <div className={VARS}>{children}<Tweaks /></div>;
}
