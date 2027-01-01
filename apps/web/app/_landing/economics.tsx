'use client';

// Interactive pricing — Platinum vs the sandbox clouds. Pick a box spec
// (vCPU / RAM / disk), fleet size, and hours; every provider's monthly cost is
// computed from its published per-unit list rates, each verified against the
// vendor's own pricing page in the parallel research pass on 2026-07-23, and
// every competitor row re-read from its page on 2026-11-16 (two had moved:
// Fly Sprites halved CPU and RAM; Vercel Sandbox disk went 32 → 64 GB).
//
// BILLING MODEL (every provider treated identically — this is the whole point):
// compute (vCPU + RAM) and disk are ALL billed per running hour, the way a
// by-the-second sandbox platform actually charges. Disk is a $/GB·month figure
// prorated to the hours the sandbox is provisioned (rate ÷ 730), so a box that
// runs 1 h/mo pays ~1/730 of its disk — NOT a full month. This assumes the
// ephemeral, spin-up/tear-down usage this page is about (agent sandboxes, not
// month-long parked volumes). Prior model billed disk as a flat FULL MONTH for
// Platinum only while every competitor showed $0 disk — that asymmetry made
// Platinum look pricey at low hours (the reported bug). Fixed: real disk rates +
// real free tiers for ALL, prorated for ALL.
//
//   PROVIDER            $/vCPU·hr  $/GiB RAM·hr disk $/GB·mo   free disk   source (observed 2026-07-23)
//   Platinum            0.0324     0.0108       0.0526         —           (our list rate; billed by the second — one third under Daytona/E2B: 9 µ$/vCPU·s, 3 µ$/GiB·s, 72 µ$/GB·h)
//   E2B                 0.0504     0.0162       0 (see note)   10 GB       e2b.dev/pricing  ($0.000014/vCPU·s, $0.0000045/GiB·s ×3600)
//                       └ storage overage is UNPUBLISHED (free ≤10 GiB Hobby / 20 GiB Pro, then "on request"). Modeled $0 =
//                         conservative (never overstate a competitor's cost); 10 GB default sits inside the free allowance anyway.
//   Daytona             0.0504     0.0162       0.0788         5 GB        daytona.io/pricing  (disk meters at $0.000108/GiB·hr → ×730 = $0.0788/GB·mo)
//   Modal (Sandbox)     0.0710     0.0240       0.09           1 TiB       modal.com/pricing  ($0.00003942/core·s ÷ 2 vCPU/core ×3600; RAM $0.00000667/GiB·s ×3600;
//                       └ MUST use the Sandbox tier, ~3× the Function tier. Volumes $0.09/GiB·mo, first 1 TiB/mo free. Default region 1.0×.)
//   AWS MicroVMs        0.0997     0.0132       0.08           —           aws.amazon.com/lambda/pricing  (Lambda MicroVMs, us-east-1 ARM: $0.0000276944/vCPU·s + $0.0000036667/GB·s ×3600;
//                       └ disk = snapshot storage $0.08/GB·mo. Snapshot read $0.00155/GB + write $0.0038/GB EXCLUDED — per-event, usage-dependent.)
//   Vercel Sandbox      0.128      0.0212       0.08           64 GB       vercel.com/docs/sandbox/pricing  (Active-CPU $0.128/hr shown at 100% util — comparison-consistent;
//                       └ memory billed provisioned full-duration. 64 GB ephemeral NVMe per sandbox (SDK 3.0+ or a custom image; 32 GB only on the
//                         deprecated runtimes), observed 2026-11-16; persistence = snapshot $0.08/GB·mo. Region iad1 only.)
//   Fly Sprites         0.0385     0.021875     0.52           —           fly.io/sprites  ("CPU at $0.0385/CPU-hour, RAM at $0.021875/GB-hour", observed
//                       └ 2026-11-16, half the 07-23 $0.07 + $0.04375; metered on actual use, shown at full use like Vercel/Cloudflare; zero idle billing.
//                       └ storage = $0.02/GB·mo always-on base + $0.50/GB·mo "hot" NVMe while awake → $0.52 combined while running (upper bound: hot bills the working set only).)
//   Cloudflare Containers 0.072    0.009        0.184          —           developers.cloudflare.com/containers/pricing  (the Cloudflare Sandbox SDK runs ON Containers, so this IS the sandbox rate;
//                       └ $0.000020/vCPU·s + $0.0000025/GiB·s + $0.00000007/GB·s ×3600 (disk ×730). Active-CPU shown at 100% util. Needs Workers Paid $5/mo base. Free tiers ≈0.27 GB·mo disk — negligible.)
//
//   Researched but DELIBERATELY not shown (user call: keep the table to recognizable names; full research in the 2026-07-22
//   landscape report): Northflank $0.0667/hr, Novita $0.0936, Morph Cloud $0.10 (MCU bundles), Freestyle $0.132,
//   Together Code Sandbox $0.149, CreateOS/Blaxel/exe.dev ≈$0.166, Google Agent Engine ~$0.206 (preview), AgentCore $0.217,
//   Beam $0.227, Runloop $0.317, HopX $0.42/hr flat, Box/ascii.dev ($20/mo bundle, single 4v/8GB size @ ~$0.036/hr — the one
//   provider that undercuts Platinum, on a non-comparable model), Azure sessions + Together Code Interpreter ($0.03/session flat).
//
// GiB vs GB is treated as 1:1 (the ~7% difference is well inside the list-price
// spread and applies to every row). Base-plan fees, egress, per-request/creation
// charges, region multipliers, and free signup credits are all EXCLUDED — pure
// per-unit on-demand list rates, same basis for everyone. Excluded from the
// totals is not the same as free: Platinum bills egress at $0.04/GiB
// (pricing.egress_gib_micros), and the footnote below says so in plain text.
// apps/api/src/config.policy.test.ts pins the Platinum row, this block's
// Platinum line and the footnote to the API's prices.
//
// Competitor names live ONLY in this comparison — nowhere else on the page
// (user's rule: compare here, don't name-drop in copy). Keep this block in sync
// with the numbers below whenever a rate is touched.

import { useId, useState } from 'react';

const HOURS_PER_MONTH = 730; // avg hours/month — the divisor that prorates a $/GB·mo disk rate to a running hour

type Rates = { cpu: number; ram: number; disk: number; diskFree?: number }; // $/vCPU·hr, $/GB·hr, disk $/GB·mo, free GB
type Provider = { name: string; rates: Rates; hero?: boolean; url?: string };

// The docs' comparison pages, linked from the footnote: the homepage's only links to them, and the one block where
// competitor names may appear.
const COMPARE = [
  { label: 'E2B', href: '/docs/compare/e2b-alternative' },
  { label: 'Daytona', href: '/docs/compare/daytona-alternative' },
  { label: 'Modal', href: '/docs/compare/modal-alternative' },
  { label: 'every agent sandbox', href: '/docs/compare/agent-sandboxes' },
];

export const PROVIDERS: Provider[] = [
  { name: 'Platinum',       rates: { cpu: 0.0324, ram: 0.0108,  disk: 0.0526 }, hero: true },
  { name: 'E2B',            rates: { cpu: 0.0504, ram: 0.0162,  disk: 0,     diskFree: 10 },   url: 'https://e2b.dev/pricing' },
  { name: 'Daytona',        rates: { cpu: 0.0504, ram: 0.0162,  disk: 0.0788, diskFree: 5 },   url: 'https://www.daytona.io/pricing' },
  { name: 'Modal',          rates: { cpu: 0.0710, ram: 0.0240,  disk: 0.09,  diskFree: 1024 }, url: 'https://modal.com/pricing' },
  { name: 'AWS MicroVMs',   rates: { cpu: 0.0997, ram: 0.0132,  disk: 0.08 },                  url: 'https://aws.amazon.com/lambda/pricing/' },
  { name: 'Vercel Sandbox', rates: { cpu: 0.128,  ram: 0.0212,  disk: 0.08,  diskFree: 64 },   url: 'https://vercel.com/docs/sandbox/pricing' },
  { name: 'Fly Sprites',    rates: { cpu: 0.0385, ram: 0.021875, disk: 0.52 },                 url: 'https://fly.io/sprites' },
  { name: 'Cloudflare',     rates: { cpu: 0.072,  ram: 0.009,   disk: 0.184 },                 url: 'https://developers.cloudflare.com/containers/pricing/' },
];

export const CPU_OPTS = [1, 2, 4, 8];
export const RAM_OPTS = [1, 2, 4, 8, 16];
export const DISK_OPTS = [5, 10, 20, 50];

// Everything billed per running hour. Disk is a $/GB·mo rate prorated to the
// hours provisioned (÷ 730) so low-utilization boxes don't eat a full month of
// storage — the same basis Platinum's by-the-second billing uses.
export const monthly = (r: Rates, cpu: number, ram: number, disk: number, count: number, hours: number): number =>
  count * hours * (
    r.cpu * cpu +
    r.ram * ram +
    (r.disk / HOURS_PER_MONTH) * Math.max(0, disk - (r.diskFree ?? 0))
  );

const money = (n: number): string =>
  n >= 10000
    ? '$' + Math.round(n / 1000) + 'k'
    : '$' + n.toLocaleString('en-US', { maximumFractionDigits: n < 100 ? 2 : 0 });

function Picker({
  label, unit, opts, value, onChange,
}: {
  label: string; unit: string; opts: number[]; value: number; onChange: (v: number) => void;
}) {
  // The chosen value was only a style (data-on): a screen reader heard "2, button" for every option and never
  // which one the prices used. aria-pressed says it, and the group carries the visible label.
  const id = useId();
  return (
    <div>
      <div id={id} className="text-[10px] uppercase tracking-[0.18em] mb-2.5" style={{ color: 'var(--pt-400)' }}>{label}</div>
      <div className="flex" role="group" aria-labelledby={id}>
        {opts.map((o) => (
          <button
            key={o}
            type="button"
            onClick={() => onChange(o)}
            data-on={o === value}
            aria-pressed={o === value}
            className="pt-seg tabular-nums"
          >
            {o}{unit && <span className="pt-seg-unit">{unit}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}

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
        <span className="text-[10px] uppercase tracking-[0.18em]" style={{ color: 'var(--pt-400)' }}>{label}</span>
        <span className="pt-metal text-[18px] tabular-nums" style={{ fontWeight: 600 }}>{fmt(value)}</span>
      </div>
      <input
        type="range" min={min} max={max} value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="pt-range"
        style={{
          backgroundImage: `linear-gradient(90deg, var(--pt-300) ${pct}%, var(--pt-800) ${pct}%)`,
          backgroundRepeat: 'no-repeat',
          backgroundSize: '100% 2px',
          backgroundPosition: 'center',
        }}
        aria-label={label}
      />
    </div>
  );
}

export default function Economics() {
  const [cpu, setCpu] = useState(2);
  const [ram, setRam] = useState(4);
  const [disk, setDisk] = useState(10);
  const [count, setCount] = useState(10);
  const [hours, setHours] = useState(200);

  // hero first, competitors sorted cheapest → priciest (order shifts with the
  // spec — e.g. RAM-heavy boxes make AWS undercut Modal)
  const priced = PROVIDERS.map((p) => ({ ...p, cost: monthly(p.rates, cpu, ram, disk, count, hours) }));
  const rows = [priced[0], ...priced.slice(1).sort((a, b) => a.cost - b.cost)];
  const max = Math.max(...rows.map((r) => r.cost)) || 1;
  const pt = rows[0].cost;

  // Two cells of the landing grid (grid.css .pl-price): the spec and fleet on the left, the comparison on the right.
  return (
    <div className="pl-price">
      <div className="pl-cell pl-price-in">
        {/* spec — one sandbox */}
        <div className="pl-price-group">
          <Picker label="vCPU" unit="" opts={CPU_OPTS} value={cpu} onChange={setCpu} />
          <Picker label="RAM" unit="GB" opts={RAM_OPTS} value={ram} onChange={setRam} />
          <Picker label="Disk" unit="GB" opts={DISK_OPTS} value={disk} onChange={setDisk} />
        </div>

        {/* fleet */}
        <div className="pl-price-group">
          <Slider label="Concurrent sandboxes" value={count} min={1} max={500} onChange={setCount} fmt={(v) => (v >= 500 ? '500+' : v.toLocaleString())} />
          <Slider label="Hours / month · each" value={hours} min={1} max={730} onChange={setHours} fmt={(v) => (v >= 730 ? 'always-on' : v + ' h')} />
        </div>

        <div className="pl-price-rates text-[12px]" style={{ color: 'var(--pt-400)' }}>
          Platinum rates: <span className="tabular-nums" style={{ color: 'var(--pt-200)' }}>$0.0324</span> / vCPU·hr
          · <span className="tabular-nums" style={{ color: 'var(--pt-200)' }}>$0.0108</span> / GiB RAM·hr
          · <span className="tabular-nums" style={{ color: 'var(--pt-200)' }}>$0.0526</span> / GB disk·mo
          · <span className="tabular-nums" style={{ color: 'var(--pt-200)' }}>$0.04</span> / GiB egress
        </div>
      </div>

      <div className="pl-cell pl-price-out">
        {/* live comparison — the only place competitor names appear */}
        <div className="space-y-3.5">
          {rows.map((r) => (
            <div key={r.name} className="pt-econ-row flex items-center gap-4">
              <div className="pt-econ-name w-[124px] shrink-0 text-[14px]" style={{ color: r.hero ? 'var(--pt-100)' : 'var(--pt-300)', fontWeight: r.hero ? 600 : 400, whiteSpace: 'nowrap' }}>
                {r.url ? (
                  <a href={r.url} target="_blank" rel="noopener noreferrer" className="pt-econ-link" title={`${r.name} pricing`}>
                    {r.name}<span className="pt-econ-ext" aria-hidden>↗</span>
                  </a>
                ) : (
                  r.name
                )}
              </div>
              <div className="pt-econ-bar flex-1 h-8 relative" style={{ background: 'var(--pt-900)', boxShadow: 'inset 0 0 0 1px var(--pt-800)' }}>
                <div className="h-full" style={{
                  width: Math.max((r.cost / max) * 100, 0.5) + '%',
                  background: r.hero ? 'var(--pt-accent)' : 'var(--pt-700)',
                  transition: 'width .12s ease-out',
                }} />
                {/* pt-400, not pt-500: the longest bar's multiple sits on its pt-700 fill, where pt-500 read 4.43:1 in the
                    dark theme (WCAG AA wants 4.5:1 for 10px text; test/econ-bar-contrast.test.ts) */}
                <div className="absolute inset-y-0 right-2 flex items-center text-[10px] tabular-nums" style={{ color: r.hero ? 'var(--pt-300)' : 'var(--pt-400)' }}>
                  {`${(r.cost / pt).toFixed(1)}×`}
                </div>
              </div>
              <div className="pt-econ-cost shrink-0 text-right text-[19px] tabular-nums" style={{ minWidth: 118, letterSpacing: '-0.02em', color: r.hero ? 'var(--pt-accent)' : 'var(--pt-200)', fontWeight: r.hero ? 600 : 400, whiteSpace: 'nowrap' }}>
                {money(r.cost)}<span style={{ color: 'var(--pt-500)', fontSize: 12, letterSpacing: 0 }}>/mo</span>
              </div>
            </div>
          ))}
          <div className="pt-2 text-[10.5px]" style={{ color: 'var(--pt-500)' }}>
            Published list prices · verified Nov 2026 · compute &amp; disk billed per running hour (disk $/GB·mo prorated ÷ 730, after each vendor's free storage) ·
            AWS = Lambda MicroVMs · Vercel &amp; Cloudflare active-CPU at full util · Cloudflare = Containers · Fly = Sprites · base fees &amp; credits excluded ·
            egress left out of these totals, billed by Platinum at $0.04/GiB · <a href="/docs/billing" style={{ textDecoration: 'underline', textUnderlineOffset: 2 }}>all Platinum rates</a>
            {' · '}features side by side: {COMPARE.map((c, i) => (
              <span key={c.href}>{i > 0 && ', '}<a href={c.href} style={{ textDecoration: 'underline', textUnderlineOffset: 2 }}>{c.label}</a></span>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
