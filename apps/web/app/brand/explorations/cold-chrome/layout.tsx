// Cold Chrome exploration: Geist for display and body, Geist Mono for specs.
// The /brand layout above already provides Michroma and Syncopate for the
// wordmark alternates.

import { Geist, Geist_Mono } from 'next/font/google';
import './chrome.css';
import './skin.css';

const geist = Geist({ subsets: ['latin'], weight: 'variable', variable: '--font-geist', display: 'swap' });
const geistMono = Geist_Mono({ subsets: ['latin'], weight: 'variable', variable: '--font-geist-mono', display: 'swap' });

export default function ColdChromeLayout({ children }: { children: React.ReactNode }) {
  return <div className={`${geist.variable} ${geistMono.variable}`}>{children}</div>;
}
