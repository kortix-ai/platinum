'use client';

// The Orbital Lab log: product-line chips on the left, big mono covers in a
// two-column grid, the newest entry full width.

import { useState } from 'react';
import LabCover from '../lab-cover';
import { LINES, POSTS } from '../system';

const LINE_OF: Record<string, string> = {
  Security: 'Sandboxes', Isolation: 'Sandboxes', Scheduler: 'Sandboxes', Sandboxes: 'Sandboxes', Infrastructure: 'Volumes',
  Volumes: 'Volumes', Inference: 'Inference', Fleet: 'Fleet',
};

export default function LogGrid() {
  const [line, setLine] = useState<string | null>(null);
  const shown = POSTS.filter((p) => !line || LINE_OF[p.kicker ?? ''] === line);
  return (
    <div className="ol-log-body">
      <div className="ol-chips">
        <button className="ol-chip" data-on={line === null ? '1' : '0'} onClick={() => setLine(null)}>All<span className="c">{POSTS.length}</span></button>
        {LINES.map((l) => (
          <button key={l.k} className="ol-chip" data-on={line === l.k ? '1' : '0'} style={{ ['--a' as string]: l.a }} onClick={() => setLine(l.k)}>
            <span style={{ color: l.a }}>■</span> {l.k}<span className="c">{POSTS.filter((p) => LINE_OF[p.kicker ?? ''] === l.k).length}</span>
          </button>
        ))}
      </div>
      <div className="ol-log-grid">
        {shown.map((p, i) => (
          <article key={p.title} id={p.src.replace(/\W/g, '')} className={`ol-post${i === 0 ? ' wide' : ''}`}>
            <div className="plate" style={{ aspectRatio: i === 0 ? '2.2 / 1' : '16 / 9' }}><LabCover spec={p} /></div>
            <div className="m"><span className="tag" style={{ color: p.accent }}>{p.kicker}</span><span className="meta">{p.date}</span></div>
            <div className="t" style={i === 0 ? { fontSize: 20 } : undefined}>{p.headline}</div>
            <div className="meta" style={{ padding: '0 14px 18px', color: 'var(--mute)' }}>{p.src}</div>
          </article>
        ))}
      </div>
    </div>
  );
}
