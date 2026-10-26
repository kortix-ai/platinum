'use client';

// Competitive pricing, kept to two questions: how big is each sandbox, and
// how many run at once. Each runs 160 h a month with a 10 GB disk (said in one
// line under the total); every provider's bill comes from its own published
// per-unit list rates. Six well-known clouds, Daytona among them.
//
// BASIS (identical for everyone, as on the live page): vCPU, RAM and disk all
// billed per running hour; CPU at 100% utilisation (so active-CPU billers are
// not flattered); disk $/GB·month prorated ÷ 730; base-plan fees, egress,
// per-request charges, included allowances and free credits excluded.
//
// Rows are copied from app/_landing/economics.tsx (researched 2026-07-23)
// and must stay in sync with it.
//
// CLAIM CHECK: at every size offered here Platinum is cheaper than every
// provider listed (2026-10-22: closest is E2B at ~1.5×). Re-run the check
// before adding a size or a provider: very RAM-heavy shapes (above ~23 GB of
// RAM per vCPU) favour Cloudflare's cheaper memory.

import { useMemo, useState } from 'react';

const H = 730; // hours in an average month: prorates a $/GB·month disk rate per running hour

type Rates = { cpu: number; ram: number; disk: number; diskFree?: number };
type Provider = { name: string; rates?: Rates; price?: (cpu: number, ram: number, disk: number) => number; url?: string; note: string; us?: boolean };

const perHour = (r: Rates, cpu: number, ram: number, disk: number) =>
  r.cpu * cpu + r.ram * ram + (r.disk / H) * Math.max(0, disk - (r.diskFree ?? 0));

const PROVIDERS: Provider[] = [
  { name: 'Platinum', us: true, rates: { cpu: 0.0324, ram: 0.0108, disk: 0.0526 }, note: '9 µ$/vCPU·s, 3 µ$/GiB·s, 72 µ$/GB·h, billed by the second.' },
  { name: 'E2B', rates: { cpu: 0.0504, ram: 0.0162, disk: 0, diskFree: 10 }, url: 'https://e2b.dev/pricing',
    note: 'Storage beyond the free 10 GiB is unpublished; modelled at $0.' },
  { name: 'Daytona', rates: { cpu: 0.0504, ram: 0.0162, disk: 0.0788, diskFree: 5 }, url: 'https://www.daytona.io/pricing',
    note: 'Disk metered at $0.000108/GiB·h.' },
  { name: 'Modal', rates: { cpu: 0.071, ram: 0.024, disk: 0.09, diskFree: 1024 }, url: 'https://modal.com/pricing',
    note: 'Sandbox tier (about 3× the Function tier); first 1 TiB of volumes free.' },
  { name: 'AWS MicroVMs', rates: { cpu: 0.0997, ram: 0.0132, disk: 0.08 }, url: 'https://aws.amazon.com/lambda/pricing/',
    note: 'Lambda MicroVMs, us-east-1 ARM; disk is snapshot storage; per-event snapshot reads and writes excluded.' },
  { name: 'Vercel Sandbox', rates: { cpu: 0.128, ram: 0.0212, disk: 0.08, diskFree: 32 }, url: 'https://vercel.com/docs/sandbox/pricing',
    note: 'Active CPU at 100% utilisation; memory billed for the full duration; 32 GB disk included.' },
  { name: 'Cloudflare', rates: { cpu: 0.072, ram: 0.009, disk: 0.184 }, url: 'https://developers.cloudflare.com/containers/pricing/',
    note: 'Containers (what the Sandbox SDK runs on); active CPU at 100%; Workers Paid base fee excluded.' },
];

// Four standard sizes (≤ 4 GB RAM per vCPU) and one disk: inside the range
// where the claim check below holds.
const SIZES = [{ cpu: 1, ram: 2 }, { cpu: 2, ram: 4 }, { cpu: 4, ram: 8 }, { cpu: 8, ram: 16 }];
const DISK = 10;
const HOURS = 160;

const usd = (n: number) => (n >= 100 ? '$' + Math.round(n).toLocaleString('en-US') : '$' + n.toFixed(2));
const fleetFromSlider = (x: number) => {
  const v = Math.pow(10, x);
  const mag = Math.pow(10, Math.max(0, Math.floor(Math.log10(v)) - 1));
  return Math.max(1, Math.round(v / mag) * mag);
};

export default function FleetPricing() {
  const [size, setSize] = useState(SIZES[1]);
  const [slider, setSlider] = useState(3);
  const fleet = fleetFromSlider(slider);

  const rows = useMemo(() => PROVIDERS.map((p) => {
    const h = p.price ? p.price(size.cpu, size.ram, DISK) : perHour(p.rates!, size.cpu, size.ram, DISK);
    return { p, h, month: h * fleet * HOURS };
  }).sort((a, b) => a.month - b.month), [size, fleet]);
  const ours = rows.find((r) => r.p.us)!;
  const next = rows.find((r) => !r.p.us)!;
  const max = rows[rows.length - 1].month;

  return (
    <div className="fp">
      <div className="fp-l">
        <div className="fp-seg">
          <span className="fp-k">Each sandbox</span>
          <div className="fp-opts">
            {SIZES.map((o) => (
              <button key={o.cpu} type="button" data-on={o === size ? '1' : '0'} onClick={() => setSize(o)}>{o.cpu} vCPU · {o.ram} GB</button>
            ))}
          </div>
        </div>
        <div className="fp-seg">
          <span className="fp-k">Running at once <b>{fleet.toLocaleString('en-US')}</b></span>
          <input className="fp-range" type="range" min={0} max={5} step={0.01} value={slider}
            onChange={(e) => setSlider(Number(e.target.value))} aria-label="Sandboxes running at once" />
          <div className="fp-ticks"><span>1</span><span>10</span><span>100</span><span>1k</span><span>10k</span><span>100k</span></div>
        </div>

        <div className="fp-total">
          <span className="doto">{usd(ours.month)}</span><span className="per">/ month on Platinum</span>
        </div>
        <div className="fp-save">
          <b>{Math.round((1 - ours.month / next.month) * 100)}% cheaper</b> than the next cheapest ({next.p.name}, {usd(next.month)})
        </div>
        <div className="fp-formula">
          {HOURS} h a month each · {DISK} GB disk · 9 µ$/vCPU·s · 3 µ$/GiB·s · billed by the second
        </div>
      </div>

      <div className="fp-r">
        <div className="fp-bars" role="list" aria-label="Monthly cost by provider">
          {rows.map((r) => (
            <div key={r.p.name} className="fp-bar" data-us={r.p.us ? '1' : '0'} role="listitem">
              <span className="nm">{r.p.name}</span>
              <span className="track"><span className="fill" style={{ width: `${Math.max(1.2, (r.month / max) * 100)}%` }} /></span>
              <span className="v">{usd(r.month)}</span>
              <span className="x">{r.p.us ? '—' : `−${Math.round((1 - ours.month / r.month) * 100)}%`}</span>
            </div>
          ))}
        </div>
        <details className="fp-src">
          <summary>How we compare · sources</summary>
          <p>
            Each provider&apos;s own published list rates, on one basis: vCPU, RAM and disk billed per running hour, CPU at 100%
            utilisation, disk prorated from $/GB·month. Base fees, included allowances, egress and free credits excluded.
            Platinum is cheaper than every provider listed, at every size here.
          </p>
          <ol>
            {PROVIDERS.filter((p) => !p.us).map((p) => (
              <li key={p.name}><a href={p.url} target="_blank" rel="noreferrer">{p.name}</a>: {p.note}</li>
            ))}
          </ol>
          <p>Rates observed 2026-07-23 on each provider’s pricing page.</p>
        </details>
      </div>
    </div>
  );
}
