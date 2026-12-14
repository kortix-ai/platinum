'use client';

// PRODUCTS — one tab per available product (Modal-style): a headline and line, the example code beside a mock of
// what it makes, three facts and a docs link. Content lives in workloads-data.ts; code arrives highlighted (`html`).

import { useState } from 'react';
import { WORKLOADS } from './workloads-data';

export default function Workloads({ html }: { html: Record<string, string> }) {
  const [active, setActive] = useState(WORKLOADS[0].id);
  const w = WORKLOADS.find((x) => x.id === active) ?? WORKLOADS[0];

  return (
    <div>
      <div className="mx-tabs" role="tablist" aria-label="Products">
        {WORKLOADS.map((x) => (
          <button
            key={x.id}
            type="button"
            role="tab"
            id={`wl-tab-${x.id}`}
            aria-selected={x.id === active}
            aria-controls="wl-panel"
            className="mx-tab"
            onClick={() => setActive(x.id)}
          >
            {x.name}
          </button>
        ))}
      </div>

      <div id="wl-panel" role="tabpanel" aria-labelledby={`wl-tab-${w.id}`} className="mt-10">
        <h3 className="mx-h3">{w.title}</h3>
        <p className="mx-sub mt-3" style={{ maxWidth: 620 }}>{w.sub}</p>

        <div className="mx-demo mt-8">
          <pre className="pt-code mx-demo-code">
            <code dangerouslySetInnerHTML={{ __html: html[w.id] }} />
          </pre>
          <div className="mx-card" aria-label={`${w.card.label}, ${w.card.status}`}>
            <div className="mx-card-head">
              <span className="mx-card-label">{w.card.label}</span>
              <span className="mx-card-status"><span className="mx-dot" aria-hidden />{w.card.status}</span>
            </div>
            <dl>
              {w.card.rows.map(([k, v]) => (
                <div key={k} className="mx-card-row">
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
          </div>
        </div>

        <div className="mx-features mt-8">
          {w.features.map((f) => (
            <div key={f.t}>
              <div className="mx-feature-t">{f.t}</div>
              <div className="mx-feature-d">{f.d}</div>
            </div>
          ))}
        </div>

        <a href={w.href} className="mx-link mt-8">Learn more about {w.name} <span aria-hidden>→</span></a>
      </div>
    </div>
  );
}
