'use client';

// Interactive economics — Platinum vs the sandbox field, plus Platinum's own
// rate card. Two sliders (concurrent sandboxes × hours/month) drive a live
// monthly-cost comparison and a "you keep" figure. All $/hr are for a
// 2 vCPU · 4 GB unit, on-demand, published list pricing (Jul 2026),
// normalized to a running hour. Verified against each vendor's pricing page.
//
//   Platinum  $0.0168/vCPU·hr + $0.0054/GiB·hr                       → 0.0552
//   E2B       $0.000014/vCPU·s + $0.0000045/GiB·s                    → 0.1656
//   Daytona   $0.0504/vCPU·hr + $0.0162/GiB·hr                       → 0.1656
//   Modal     sandbox tier $0.00003942/core·s (1 core = 2 vCPU)
//             + $0.00000667/GiB·s                                    → 0.2380  (excl. ≥1.25× region multiplier)
//
// Competitor names live ONLY in this comparison table — nowhere else on the
// page (user's rule: compare here, don't name-drop in copy).

import { useState } from 'react';

// Ordered cheapest → priciest. Direct sandbox competitors only (Fly/Fargate are
// generic container hosts, not sandbox SDKs — dropped).
const PROVIDERS: { name: string; rate: number; hero?: boolean }[] = [
  { name: 'Platinum', rate: 0.0552, hero: true },
  { name: 'E2B', rate: 0.1656 },
  { name: 'Daytona', rate: 0.1656 },
  { name: 'Modal', rate: 0.2380 },
];

// The field's floor — cheapest non-Platinum rate above. The "you keep" figure
// is plain arithmetic against it, so it never needs a name.
const FIELD_FLOOR = 0.1656;

// Platinum's own rates — billed per second, shown per hour (disk per month).
const RATE_CARD = [
  { v: '$0.0168', u: 'vCPU · hr' },
  { v: '$0.0054', u: 'GB RAM · hr' },
  { v: '$0.026', u: 'GB disk · mo' },
];

const money = (n: number): string =>
  n >= 10000
    ? '$' + Math.round(n / 1000) + 'k'
    : '$' + n.toLocaleString('en-US', { maximumFractionDigits: n < 100 ? 2 : 0 });

function Slider({
  label, value, min, max, onChange, fmt,
}: {
  label: string; value: number; min: number; max: number;
  onChange: (v: number) => void; fmt: (v: number) => string;
}) {
  const pct = ((value - min) / (max - min)) * 100;
  return (
    <div>
      <div className="flex items-baseline justify-between mb-3">
        <span className="text-[10.5px] uppercase tracking-[0.18em]" style={{ color: 'var(--pt-500)' }}>{label}</span>
        <span className="pt-metal text-[16px] tabular-nums" style={{ fontWeight: 600 }}>{fmt(value)}</span>
      </div>
      <input
        type="range" min={min} max={max} value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="pt-range"
        style={{ background: `linear-gradient(90deg, var(--pt-400) ${pct}%, var(--pt-800) ${pct}%)` }}
        aria-label={label}
      />
    </div>
  );
}

export default function Economics() {
  const [count, setCount] = useState(50);
  const [hours, setHours] = useState(200);

  const rows = PROVIDERS.map((p) => ({ ...p, cost: count * hours * p.rate }));
  const max = Math.max(...rows.map((r) => r.cost)) || 1;
  const keep = count * hours * (FIELD_FLOOR - PROVIDERS[0].rate);

  return (
    <div style={{ maxWidth: 880 }}>
      <div className="pt-frame pt-corners">
        <span className="pt-tick-bl" aria-hidden />
        <span className="pt-tick-br" aria-hidden />

        {/* controls */}
        <div className="grid sm:grid-cols-2 gap-x-12 gap-y-7 px-6 py-7 pt-frame-b">
          <Slider label="Concurrent sandboxes" value={count} min={1} max={500} onChange={setCount} fmt={(v) => v.toLocaleString()} />
          <Slider label="Hours / month · each" value={hours} min={1} max={730} onChange={setHours} fmt={(v) => (v >= 730 ? 'always-on' : v + ' h')} />
        </div>

        {/* live comparison — the only place competitor names appear */}
        <div className="px-6 py-7 space-y-4">
          {rows.map((r) => (
            <div key={r.name} className="pt-econ-row flex items-center gap-4">
              <div className="pt-econ-name w-[104px] shrink-0">
                <div className="text-[12.5px] leading-tight" style={{ color: r.hero ? 'var(--pt-100)' : 'var(--pt-400)' }}>{r.name}</div>
                <div className="text-[9.5px] tabular-nums mt-0.5" style={{ color: 'var(--pt-600)' }}>${r.rate.toFixed(4)}/h</div>
              </div>
              <div className="pt-econ-bar flex-1 h-6" style={{ background: 'var(--pt-900)' }}>
                <div className="h-full" style={{ width: (r.cost / max) * 100 + '%', minWidth: 2, background: r.hero ? 'linear-gradient(90deg, var(--pt-200), var(--pt-500))' : 'var(--pt-800)', transition: 'width .12s ease-out' }} />
              </div>
              <div className="pt-econ-cost w-[92px] shrink-0 text-right text-[13px] tabular-nums" style={{ color: r.hero ? 'var(--pt-100)' : 'var(--pt-400)', fontWeight: r.hero ? 600 : 400, whiteSpace: 'nowrap' }}>
                {money(r.cost)}<span style={{ color: 'var(--pt-600)', fontSize: 10 }}>/mo</span>
              </div>
            </div>
          ))}
          <div className="pt-2 text-[10px]" style={{ color: 'var(--pt-700)' }}>
            Per 2 vCPU · 4 GB unit · on-demand list pricing · Jul 2026
          </div>
        </div>

        {/* the takeaway — arithmetic on the table above, no name needed */}
        <div className="pt-keep px-6 py-5 pt-frame-t flex items-end justify-between gap-6">
          <div>
            <div className="pt-label" style={{ fontSize: 10 }}>You keep</div>
            <div className="text-[10.5px] mt-1.5" style={{ color: 'var(--pt-600)' }}>vs the next-cheapest published rate</div>
          </div>
          <div className="pt-metal text-[30px] sm:text-[36px] leading-none tabular-nums" style={{ fontWeight: 600, whiteSpace: 'nowrap' }}>
            {money(keep)}<span style={{ fontSize: 13, fontWeight: 400 }}>/mo</span>
          </div>
        </div>
      </div>

      {/* Platinum's own rate card */}
      <div className="pt-frame pt-frame-t" style={{ marginTop: -1 }}>
        <div className="px-6 py-3.5 pt-frame-b flex items-baseline justify-between">
          <span className="pt-label" style={{ fontSize: 10 }}>Platinum rates</span>
          <span className="text-[10.5px]" style={{ color: 'var(--pt-600)' }}>prepaid credits</span>
        </div>
        <div className="pt-rates grid grid-cols-3">
          {RATE_CARD.map((r, i) => (
            <div key={r.u} className={'px-6 py-5 ' + (i > 0 ? 'pt-frame-l' : '')}>
              <div className="pt-rate-v pt-metal text-[19px] tabular-nums" style={{ fontWeight: 600 }}>{r.v}</div>
              <div className="text-[10.5px] mt-1" style={{ color: 'var(--pt-500)' }}>{r.u}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
