// Element 78 exploration: its own faces, scoped to this route.
// Unbounded 200 for the wordmark and display numerals (wide, light),
// IBM Plex Sans 300/400 for reading, IBM Plex Mono for labels and data:
// one engineered superfamily, like the labelling on a lab instrument.

import { IBM_Plex_Mono, IBM_Plex_Sans, Unbounded } from 'next/font/google';
import './e78.css';

const wide = Unbounded({ subsets: ['latin'], weight: ['200', '300'], variable: '--e78-wide', display: 'swap' });
const sans = IBM_Plex_Sans({ subsets: ['latin'], weight: ['300', '400', '500'], variable: '--e78-sans', display: 'swap' });
const mono = IBM_Plex_Mono({ subsets: ['latin'], weight: ['400', '500'], variable: '--e78-mono', display: 'swap' });

export default function Element78Layout({ children }: { children: React.ReactNode }) {
  return <div className={`${wide.variable} ${sans.variable} ${mono.variable}`}>{children}</div>;
}
