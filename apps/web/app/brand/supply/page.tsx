import Link from 'next/link';
import { PRODUCTS, SOLD_OUT, usd } from './products';
import { ProductImage } from './mockups';

// The shop: a short title block for the drop, then every product on the
// same studio sweep, four across, name and price beneath. Everything is sold out.

export default function SupplyPage() {
  return (
    <main className="sh">
      <div className="sh-intro">
        <span className="sh-kicker">Platinum Supply · <a href="/brand/supply/designs" style={{ color: "inherit", borderBottom: "1px solid currentColor" }}>All designs</a></span>
        <h1 className="sh-h">Supply for the AI agent cloud.</h1>
        {SOLD_OUT && <p className="sh-status"><span className="sh-dot" />Sold out. The next drop is in the works.</p>}
      </div>
      <div className="sh-grid">
        {PRODUCTS.map((p, i) => (
          <Link key={p.slug} href={`/brand/supply/${p.slug}`} className="sh-card">
            <div className="sh-tile">
              <ProductImage slug={p.slug} viewId={p.tile ?? p.views[0].id} priority={i < 4} />
              {SOLD_OUT ? <span className="sh-tag">Sold out</span> : i === 0 && <span className="sh-tag">New</span>}
            </div>
            <div className="sh-name">{p.name}</div>
            <div className="sh-price" data-sold={SOLD_OUT ? 1 : 0}>{usd(p.price)}</div>
          </Link>
        ))}
      </div>
      <style>{SHOP_CSS}</style>
    </main>
  );
}

const SHOP_CSS = `
.bb .sh { padding: 0 clamp(16px, 4vw, 56px); }
.bb .sh-intro { max-width: 1440px; margin: 0 auto; padding: 72px 0 56px; display: grid; justify-items: center; text-align: center; gap: 16px; }
.bb .sh-kicker { font: 400 11px var(--mono); letter-spacing: .14em; text-transform: uppercase; color: var(--mute); }
.bb .sh-h { margin: 0; font: 400 clamp(30px, 4vw, 52px)/1.04 var(--display); letter-spacing: -0.035em; color: var(--paper); }
.bb .sh-status { margin: 4px 0 0; display: inline-flex; align-items: center; gap: 10px; font: 400 12px var(--mono); color: var(--dim); }
.bb .sh-dot { width: 7px; height: 7px; background: #ff5b35; }
.bb .sh-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 48px 20px; max-width: 1440px; margin: 0 auto; }
@media (max-width: 1100px) { .bb .sh-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
@media (max-width: 760px) { .bb .sh-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 32px 10px; } .bb .sh-intro { padding: 40px 0 32px; } }
.bb .sh-card { display: block; }
.bb .sh-tile { position: relative; aspect-ratio: 1 / 1; overflow: hidden; background: #e2e2df; }
.bb .sh-tile > div:first-child { transition: transform .7s cubic-bezier(.2,.7,.2,1); }
.bb .sh-card:hover .sh-tile > div:first-child { transform: scale(1.025); }
.bb .sh-tag { position: absolute; top: 10px; left: 10px; padding: 3px 7px; background: #0b0b0d; color: #ededf0; font: 400 10px var(--mono); letter-spacing: .12em; text-transform: uppercase; }
.bb .sh-name { margin-top: 14px; font: 400 14px var(--sans); letter-spacing: -0.01em; color: var(--paper); }
.bb .sh-price { margin-top: 4px; font: 400 12px var(--mono); color: var(--dim); }
.bb .sh-price[data-sold='1'] { color: var(--mute); text-decoration: line-through; text-decoration-color: rgba(255,255,255,.3); }
`;
