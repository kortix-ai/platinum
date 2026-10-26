// /brand/explorations/element-78/blog — the log in the Element 78 direction:
// every entry a numbered sample with a specimen-label cover.

import type { Metadata } from 'next';
import { Announce, Footer, Header } from '../_parts/chrome78';
import LogGrid from './log-grid';

export const metadata: Metadata = {
  title: 'Element 78 — log',
  description: 'The Platinum log in the Element 78 exploration.',
  robots: { index: false },
};

export default function Element78Log() {
  return (
    <div className="e78">
      <Announce />
      <Header on="Log" />
      <div className="wrap">
        <div style={{ padding: '64px 0 40px', borderBottom: '1px solid var(--hair)', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', gap: 24, flexWrap: 'wrap' }}>
          <div>
            <div className="lbl">Log · samples</div>
            <h1 className="display" style={{ fontSize: 'clamp(34px, 4.6vw, 60px)', margin: '14px 0 0' }}>Samples from a sandbox cloud.</h1>
            <p className="lede" style={{ marginTop: 14 }}>Every entry is a real change to Platinum, numbered like a specimen. The write-ups are on their way.</p>
          </div>
          <span className="lbl lbl-m">PT-78/015 — PT-78/024</span>
        </div>
        <LogGrid />
      </div>
      <Footer />
    </div>
  );
}
