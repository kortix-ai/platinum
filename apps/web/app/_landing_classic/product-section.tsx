// One product's section on the home page (Modal-style): eyebrow, headline and line, the example code beside a mock of
// what it makes, three facts and a docs link. Content lives in workloads-data.ts; code arrives highlighted (`html`).

import type { Workload } from './workloads-data';

export default function ProductSection({ w, html }: { w: Workload; html: string }) {
  return (
    <section id={w.id} className="px-6 sm:px-10 lg:px-14 py-20 pt-frame-t" style={{ scrollMarginTop: 60 }}>
      <div className="mx-eyebrow mb-4"><b>●</b>&nbsp; {w.name}</div>
      <h2 className="mx-h2" style={{ maxWidth: 760 }}>{w.title}</h2>
      <p className="mx-sub mt-4" style={{ maxWidth: 640 }}>{w.sub}</p>

      <div className="mx-demo mt-10">
        <pre className="pt-code mx-demo-code">
          <code dangerouslySetInnerHTML={{ __html: html }} />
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

      <div className="mx-features mt-10">
        {w.features.map((f) => (
          <div key={f.t}>
            <div className="mx-feature-t">{f.t}</div>
            <div className="mx-feature-d">{f.d}</div>
          </div>
        ))}
      </div>

      <a href={w.href} className="mx-link mt-10">Learn more about {w.name} <span aria-hidden>→</span></a>
    </section>
  );
}
