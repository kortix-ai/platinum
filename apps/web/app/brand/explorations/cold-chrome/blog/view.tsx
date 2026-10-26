'use client';

// The Cold Chrome log: filter chips on the left, two columns of covers.

import { useState } from 'react';
import MetalCanvas from '../metal-canvas';
import { Bar, Footer, Header } from '../parts';
import { POSTS, coverRender } from '../art';

const TAGS = ['All', ...Array.from(new Set(POSTS.map((p) => p.tag)))];

export default function BlogView() {
  const [tag, setTag] = useState('All');
  const shown = POSTS.filter((p) => tag === 'All' || p.tag === tag);
  return (
    <div className="bb cc">
      <Bar />
      <Header active="Log" />
      <div className="wrap">
        <div className="blog-head">
          <div className="label">Log</div>
          <h1 className="h-display">Notes from running<br /><span className="chrome-type">a sandbox cloud.</span></h1>
        </div>
        <div className="blog-body">
          <div className="chips">
            {TAGS.map((t) => (
              <button key={t} type="button" className="chip" data-on={tag === t ? '1' : undefined} onClick={() => setTag(t)}>
                {t}<span className="c">{t === 'All' ? POSTS.length : POSTS.filter((p) => p.tag === t).length}</span>
              </button>
            ))}
          </div>
          <div className="post-grid">
            {shown.map((p) => (
              <a key={p.slug} id={p.slug} href={`#${p.slug}`} className="post">
                <div className="plate" style={{ position: 'relative' }}><MetalCanvas render={coverRender(p)} animate deps={[p.slug]} /></div>
                <div className="m"><span className="tag">{p.tag}</span><span className="meta">{p.date}</span></div>
                <div className="t">{p.title}<div style={{ fontSize: 13, color: 'var(--mute)', marginTop: 6 }}>{p.dek} <span className="mono" style={{ fontSize: 11 }}>{p.from}</span></div></div>
              </a>
            ))}
          </div>
        </div>
      </div>
      <Footer />
    </div>
  );
}
