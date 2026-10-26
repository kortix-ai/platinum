// Ground Control: Platinum as a space program run from a graphics-standards
// manual. Its own faces: Syncopate for the wordmark, Space Grotesk for text,
// Space Mono for readouts and checklists.

import type { Metadata } from 'next';
import { Space_Grotesk, Space_Mono, Syncopate } from 'next/font/google';
import './gc.css';

const grotesk = Space_Grotesk({ subsets: ['latin'], weight: ['300', '400', '500', '600'], variable: '--gc-grotesk', display: 'swap' });
const mono = Space_Mono({ subsets: ['latin'], weight: ['400', '700'], variable: '--gc-mono', display: 'swap' });
const wide = Syncopate({ subsets: ['latin'], weight: ['400', '700'], variable: '--gc-wide', display: 'swap' });

export const metadata: Metadata = {
  title: 'Ground Control — exploration',
  description: 'Brand exploration: Platinum as a space program, from a graphics-standards manual.',
  robots: { index: false },
};

export default function GroundControlLayout({ children }: { children: React.ReactNode }) {
  return <div className={`${grotesk.variable} ${mono.variable} ${wide.variable}`}>{children}</div>;
}
