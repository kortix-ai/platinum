'use client';

// One article: breadcrumbs, title, dek, byline, a viewfinder cover, then the
// body beside a table of contents that follows the reader (sticky on wide
// screens, a collapsible list on narrow ones), and previous/next at the end.

import { useEffect, useState } from 'react';
import Plate from '../../brand/_kit/plate';
import { ARTICLES, type Article } from './articles';
import { BODIES } from './content';

// The docs page each article's 'Read the docs' opens, by tag.
const DOCS: Record<string, string> = { Sandboxes: '/docs/sandboxes', Volumes: '/docs/volumes', Inference: '/docs/inference', Pricing: '/docs/billing' };

export default function ArticleView({ a }: { a: Article }) {
  const [on, setOn] = useState(a.sections[0]?.id);
  const Body = BODIES[a.slug];
  const i = ARTICLES.findIndex((x) => x.slug === a.slug);
  const prev = ARTICLES[(i - 1 + ARTICLES.length) % ARTICLES.length];
  const next = ARTICLES[(i + 1) % ARTICLES.length];

  useEffect(() => {
    let raf = 0;
    const pick = () => {
      raf = 0;
      let cur = a.sections[0]?.id;
      for (const s of a.sections) {
        const el = document.getElementById(s.id);
        if (el && el.getBoundingClientRect().top <= 120) cur = s.id;
      }
      setOn(cur);
    };
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(pick); };
    window.addEventListener('scroll', onScroll, { passive: true });
    pick();
    return () => { window.removeEventListener('scroll', onScroll); cancelAnimationFrame(raf); };
  }, [a]);

  return (
    <main className="lg-wrap" style={{ ['--light' as string]: a.light }}>
      <header className="ar-hero">
        <div className="crumbs">
          <a href="/blog">Log</a><span>/</span><span>{a.tag}</span>
        </div>
        <h1>{a.title}</h1>
        <p className="dek">{a.dek}</p>
        <div className="byline">
          <span className="lg-tag"><i />{a.tag}</span>
          <span className="lg-date">{a.date}</span>
          <span className="lg-date">· {a.minutes} min read</span>
          <span className="lg-date">· Platinum engineering</span>
        </div>
        <div className="ar-cover">
          <Plate gen={a.gen} seed={a.seed} accent={a.light} cover={{ title: a.cover, kicker: a.tag }} />
        </div>
      </header>

      <div className="ar-layout">
        <nav className="ar-toc" aria-label="Contents">
          <div className="h">Contents</div>
          {a.sections.map((s) => <a key={s.id} href={`#${s.id}`} data-on={on === s.id ? '1' : '0'}>{s.title}</a>)}
        </nav>
        <article className="prose">
          <details className="ar-toc-inline">
            <summary>Contents</summary>
            {a.sections.map((s) => <a key={s.id} href={`#${s.id}`}>{s.title}</a>)}
          </details>
          {Body ? <Body /> : null}
        </article>
      </div>

      <div className="ar-foot">
        <div className="ar-pn">
          <a href={`/blog/${prev.slug}`}><div className="k">← Previous</div><div className="v">{prev.title}</div></a>
          <a href={`/blog/${next.slug}`}><div className="k">Next →</div><div className="v">{next.title}</div></a>
        </div>
        <div className="ar-start">
          <div className="h">Sandboxes, volumes and inference. <span>One account, one bill.</span></div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <a href="/dashboard#signup" className="btn btn-solid">Start building <span className="chev">›</span></a>
            <a href={DOCS[a.tag] ?? '/docs'} className="btn btn-ghost">Read the docs</a>
          </div>
        </div>
      </div>
    </main>
  );
}
