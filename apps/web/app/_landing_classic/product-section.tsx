// One product's section on the home page (Modal-style): eyebrow, headline and line, an illustration of what the product
// is for (product-art.tsx), three facts and a docs link. Content lives in workloads-data.ts.

import ProductArt from './product-art';
import type { Workload } from './workloads-data';

export default function ProductSection({ w }: { w: Workload }) {
  return (
    <section id={w.id} className="px-6 sm:px-10 lg:px-14 py-20 pt-frame-t" style={{ scrollMarginTop: 60 }}>
      <div className="mx-eyebrow mb-4"><b>●</b>&nbsp; {w.name}</div>
      <h2 className="mx-h2" style={{ maxWidth: 760 }}>{w.title}</h2>
      <p className="mx-sub mt-4" style={{ maxWidth: 640 }}>{w.sub}</p>

      <div className="mt-10">
        <ProductArt id={w.id} />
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
