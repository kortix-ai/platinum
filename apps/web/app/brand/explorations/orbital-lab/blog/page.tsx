// /brand/explorations/orbital-lab/blog — the Orbital Lab log.

import type { Metadata } from 'next';
import { SiteHeader } from '../homepage';
import LogGrid from './log-grid';

export const metadata: Metadata = {
  title: 'Orbital Lab — log',
  description: 'Platinum brand exploration 01, Orbital Lab: the log.',
  robots: { index: false },
};

export default function OrbitalLabLog() {
  return (
    <div className="bb ol">
      <div className="ol-hp ol-standalone" style={{ minHeight: '100vh' }}>
        <SiteHeader />
        <div className="ol-pad" style={{ paddingBottom: 120 }}>
          <div className="ol-log-head">
            <div className="label">Log</div>
            <h1 className="tt" style={{ fontSize: 'clamp(36px, 4.6vw, 60px)', margin: '12px 0 0' }}>Notes from orbit. <span className="soft">What we changed in the sandbox cloud, and what it measured.</span></h1>
          </div>
          <LogGrid />
        </div>
      </div>
    </div>
  );
}
