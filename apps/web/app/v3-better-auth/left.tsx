'use client';

// The /v3 left column: sticky on wide screens. Its headline, line and 3D still follow the section in view on the right,
// so the left always says what the right is showing. Stills are the brand renders (public/brand/3d/preview); each one
// loads the first time its section comes up, and the first loads with the page.

import { useEffect, useState, type ReactNode } from 'react';

export type Beat = { id: string; still: string; title: string; line: string };

export default function V3Left({ beats, top, actions, foot }: { beats: Beat[]; top: ReactNode; actions: ReactNode; foot: ReactNode }) {
  const [on, setOn] = useState(0);
  const [seen, setSeen] = useState<Set<string>>(() => new Set([beats[0].still]));

  useEffect(() => {
    const els = beats.map((b) => document.getElementById(b.id)).filter((e): e is HTMLElement => !!e);
    const io = new IntersectionObserver(
      (entries) => {
        const hit = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (!hit) return;
        const i = beats.findIndex((b) => b.id === hit.target.id);
        if (i < 0) return;
        setOn(i);
        setSeen((s) => (s.has(beats[i].still) ? s : new Set(s).add(beats[i].still)));
      },
      { rootMargin: '-35% 0px -55% 0px' },
    );
    els.forEach((e) => io.observe(e));
    return () => io.disconnect();
  }, [beats]);

  const stills = [...new Set(beats.map((b) => b.still))];
  const beat = beats[on];
  return (
    <aside className="v3-left">
      <div className="v3-stills" aria-hidden>
        {stills.map((s) => seen.has(s) && (
          // eslint-disable-next-line @next/next/no-img-element
          <img key={s} src={`/brand/3d/preview/platinum-3d-${s}-1920x1200.jpg`} alt="" className={s === beat.still ? 'is-on' : undefined} />
        ))}
      </div>
      <div className="v3-left-top">{top}</div>
      <div className="v3-left-mid">
        <div className="v3-count"><span>{String(on + 1).padStart(2, '0')}</span> / {String(beats.length).padStart(2, '0')}</div>
        <div className="v3-say" key={beat.id}>
          {on === 0 ? <h1>{beat.title}</h1> : <p className="v3-h1">{beat.title}</p>}
          <p className="v3-line">{beat.line}</p>
        </div>
        {actions}
      </div>
      <div className="v3-left-foot">{foot}</div>
    </aside>
  );
}
