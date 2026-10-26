'use client';

// The log grid with its area filter: left column of chips, two-up covers.

import { useState } from 'react';
import { AREAS, ENTRIES, type Area } from '../_parts/posts78';
import { Cover } from '../_parts/ui78';

export default function LogGrid() {
  const [on, setOn] = useState<Area | 'All'>('All');
  const shown = on === 'All' ? ENTRIES : ENTRIES.filter((e) => e.area === on);
  return (
    <div className="e78-log" style={{ display: 'grid', gridTemplateColumns: '200px minmax(0, 1fr)', gap: 24, paddingTop: 28 }}>
      <div className="e78-chips" style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 6, position: 'sticky', top: 84, alignSelf: 'start' }}>
        {(['All', ...AREAS] as const).map((a) => (
          <button key={a} className="fchip" data-on={on === a ? '1' : '0'} onClick={() => setOn(a)}>
            {a} <span style={{ color: 'var(--mute)' }}>{a === 'All' ? ENTRIES.length : ENTRIES.filter((e) => e.area === a).length}</span>
          </button>
        ))}
      </div>
      <div className="posts two">
        {shown.map((e) => (
          <article key={e.cat} id={e.cat} className="post">
            <Cover draw={e.draw} accent={e.accent} seed={e.seed} title={e.title} cat={e.cat} tag={e.area} date={e.date.toUpperCase()} />
            <div className="m"><span className="chip" style={{ borderColor: e.accent, color: e.accent }}>{e.area}</span><span className="lbl lbl-m">{e.date}</span></div>
            <div className="t">{e.title}</div>
            <div className="lbl lbl-m" style={{ padding: '0 14px 18px', marginTop: -12 }}>{e.cat} · from {e.from}</div>
          </article>
        ))}
      </div>
      <style>{`@media (max-width: 999px){ .e78 .e78-log{grid-template-columns:1fr!important} .e78 .e78-chips{flex-direction:row!important; flex-wrap:wrap; position:static!important} }`}</style>
    </div>
  );
}
