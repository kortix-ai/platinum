'use client';

// The log index, full page: a title block, product filter chips on the left,
// two-column cover cards (the newest article wide), and the short changelog
// below. Covers are viewfinders over the brand plates, one light per product.

import { useState } from 'react';
import Plate from '../../brand/_kit/plate';
import { ARTICLES, TAGS, TAG_LIGHT, type Article } from './articles';
import { CHANGELOG } from './changelog';

type Filter = 'All' | (typeof TAGS)[number] | 'Changelog';

function Card({ a, wide }: { a: Article; wide?: boolean }) {
  return (
    <a href={`/blog/${a.slug}`} className={`lg-card${wide ? ' big' : ''}`} style={{ ['--light' as string]: a.light }}>
      <div className="cv">
        <Plate gen={a.gen} seed={a.seed} accent={a.light} animate={wide} cover={{ title: a.cover, kicker: a.tag }} />
      </div>
      <div className="meta">
        <span className="lg-tag"><i />{a.tag}</span>
        <span className="lg-date">{a.date} · {a.minutes} min</span>
      </div>
      <div className="t">{a.title}</div>
      <div className="d">{a.dek}</div>
    </a>
  );
}

export default function LogIndex() {
  const [f, setF] = useState<Filter>('All');
  const list = f === 'All' ? ARTICLES : f === 'Changelog' ? [] : ARTICLES.filter((a) => a.tag === f);
  const showChangelog = f === 'All' || f === 'Changelog';
  const cl = f === 'Changelog' ? CHANGELOG : CHANGELOG.slice(0, 8);

  return (
    <main className="lg-wrap">
      <div className="lg-title">
        <div>
          <div className="lg-kicker"><span>Log</span></div>
          <h1>How Platinum works.</h1>
          <p>Long-form notes on sandboxes, volumes and inference: the mechanisms, the numbers, and the trade-offs. Plus a changelog of what shipped.</p>
        </div>
        <span className="lg-date">{ARTICLES.length} articles · {CHANGELOG.length} changes</span>
      </div>
      <div className="lg-body">
        <nav className="lg-chips" aria-label="Filter the log">
          {(['All', ...TAGS, 'Changelog'] as Filter[]).map((t) => (
            <button key={t} type="button" className="lg-chip" data-on={f === t ? '1' : '0'} onClick={() => setF(t)} style={{ ['--light' as string]: TAG_LIGHT[t] }}>
              <span>{TAG_LIGHT[t] && <span className="dot" />}{t}</span>
              <span className="n">{t === 'All' ? ARTICLES.length : t === 'Changelog' ? CHANGELOG.length : ARTICLES.filter((a) => a.tag === t).length}</span>
            </button>
          ))}
        </nav>
        <div style={{ minWidth: 0 }}>
          {list.length > 0 && (
            <div className="lg-grid">
              {list.map((a, i) => <Card key={a.slug} a={a} wide={f === 'All' && i === 0} />)}
            </div>
          )}
          {showChangelog && (
            <section aria-label="Changelog">
              <div className="lg-sec"><span>Changelog</span><span style={{ color: 'var(--mute)' }}>Real changes · newest first</span></div>
              {cl.map((e) => (
                <div key={e.from} className="lg-cl" style={{ ['--light' as string]: TAG_LIGHT[e.tag] }}>
                  <span className="lg-date">{e.date}, 2026</span>
                  <span><span className="lg-tag"><i />{e.tag}</span></span>
                  <span className="tt">{e.title}</span>
                  <span className="src">{e.from.startsWith('#') ? `PR ${e.from}` : e.from}</span>
                </div>
              ))}
              {f === 'All' && CHANGELOG.length > cl.length && (
                <button type="button" className="cta-quiet" style={{ marginTop: 20, background: 'none', borderTop: 0, borderLeft: 0, borderRight: 0, cursor: 'pointer' }} onClick={() => setF('Changelog')}>
                  All {CHANGELOG.length} changes <span aria-hidden>→</span>
                </button>
              )}
            </section>
          )}
        </div>
      </div>
    </main>
  );
}
