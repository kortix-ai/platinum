// The landing's numbers, plain: four figures in the accent with a label under each, a hairline, and one sentence
// on where they come from. The band is full width and frameless; its content sits in the page's content column.
// Every figure is one the page already states (the p50, the pricing table, docs/billing.md, the storage test).
// Static server markup.

const STATS = [
  { v: '0.6 s', k: 'Create to running, p50' },
  { v: '35.7%', k: 'Less per vCPU-hour' },
  { v: '1 s', k: 'Billing granularity' },
  { v: '3/3', k: 'Host losses survived' },
];

export default function Stats() {
  return (
    <section className="pl-row-full pl-stx" aria-label="Platinum in numbers">
      <div className="pl-stx-in">
        <dl className="pl-stx-nums">
          {STATS.map((s) => (
            <div key={s.k}>
              <dd className="tabular-nums">{s.v}</dd>
              <dt>{s.k}</dt>
            </div>
          ))}
        </dl>
        <p className="pl-stx-note">
          Every number here is measured in production or computed from published prices.
        </p>
      </div>
    </section>
  );
}
