// Orbital Lab exploration: adds Inter Tight (headlines) on top of the brand
// layout's Doto and the root layout's JetBrains Mono.

import { Inter_Tight } from 'next/font/google';
import './orbital.css';

const interTight = Inter_Tight({ subsets: ['latin'], weight: ['300', '400', '500', '600'], variable: '--font-intertight', display: 'swap' });

export default function OrbitalLabLayout({ children }: { children: React.ReactNode }) {
  return <div className={interTight.variable}>{children}</div>;
}
