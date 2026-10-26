'use client';

// "One cloud, three products": a card per product (its light, index, one
// line, three points) that jumps to the product's section. Shared by both
// homepage variants; jumps go through jumpTo so Lenis keeps the scroll in
// the split variant.

import { jumpTo } from './site-header';
import { PRODUCTS } from './products';

export default function ProductCards() {
  return (
    <div className="ps-cards3">
      {PRODUCTS.map((p) => (
        <a key={p.id} href={`#${p.id}`} className="ps-card3" style={{ ['--light' as string]: p.light }}
          onClick={(e) => { e.preventDefault(); jumpTo(`#${p.id}`); }}>
          <div className="top">
            <span className="sq" aria-hidden />
            <span className="ix">{p.ix}</span>
          </div>
          <div className="nm">{p.name}</div>
          <div className="ln">{p.line}</div>
          <ul>{p.card.points.map((pt) => <li key={pt}>{pt}</li>)}</ul>
          <span className="go">Explore {p.name.toLowerCase()} <span aria-hidden>→</span></span>
        </a>
      ))}
    </div>
  );
}
