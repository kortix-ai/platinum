'use client';

// Phosphor log index: filter by product (each its own phosphor), then a
// two-column wall of glyph covers.

import { useState } from 'react';
import { Announce, CoverCard, Footer, Header } from '../_chrome';
import { G, PHOSPHOR, POSTS, type Product } from '../_data';

const FILTERS: ('All' | Product)[] = ['All', 'Sandboxes', 'Volumes', 'Inference'];

export default function Log() {
  const [f, setF] = useState<'All' | Product>('All');
  const posts = f === 'All' ? POSTS : POSTS.filter((p) => p.product === f);
  return (
    <div className="ph">
      <Announce />
      <Header on="Log" />
      <section className="wrap" style={{ paddingTop: 64, ['--c' as string]: G }}>
        <div style={{ border: '1px solid var(--grat-2)' }}>
          <div style={{ padding: 'clamp(22px, 4vw, 44px)', borderBottom: '1px solid var(--grat-2)' }}>
            <div className="lbl">Log · P100</div>
            <h1 className="disp glow" style={{ fontSize: 'clamp(32px, 5vw, 64px)', margin: '16px 0 0' }}>Log.</h1>
            <p className="lede" style={{ marginTop: 14 }}>Notes from running a sandbox cloud. Every entry is a real change to Platinum; the write-ups are on their way.</p>
          </div>
          <div className="ph-logwrap" style={{ display: 'grid', gridTemplateColumns: '200px minmax(0, 1fr)' }}>
            <aside style={{ padding: 18, borderRight: '1px solid var(--grat-2)' }}>
              <div style={{ position: 'sticky', top: 80, display: 'flex', flexDirection: 'column', gap: 6 }}>
                {FILTERS.map((x) => {
                  const c = x === 'All' ? G : PHOSPHOR[x];
                  const n = x === 'All' ? POSTS.length : POSTS.filter((p) => p.product === x).length;
                  return (
                    <button key={x} onClick={() => setF(x)} className="pix" style={{ textAlign: 'left', cursor: 'pointer', padding: '7px 9px', background: f === x ? c : 'var(--glass)', color: f === x ? 'var(--tube)' : c, border: `1px solid ${f === x ? c : 'var(--grat-2)'}`, fontSize: 11 }}>
                      {x} <span style={{ opacity: 0.6 }}>{n}</span>
                    </button>
                  );
                })}
              </div>
            </aside>
            <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 340px), 1fr))', border: 0 }}>
              {posts.map((p) => <div key={p.slug} id={p.slug} style={{ scrollMarginTop: 80 }}><CoverCard p={p} /></div>)}
            </div>
          </div>
        </div>
      </section>
      <Footer />
      <style>{`@media (max-width: 760px){ .ph .ph-logwrap{grid-template-columns:1fr!important} .ph .ph-logwrap aside{border-right:0!important; border-bottom:1px solid var(--grat-2)} .ph .ph-logwrap aside > div{flex-direction:row!important; flex-wrap:wrap; position:static!important} }`}</style>
    </div>
  );
}
