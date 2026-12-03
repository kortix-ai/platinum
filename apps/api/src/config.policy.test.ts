// Published prices are the prices the meters charge.
//
// Platinum's rates are quoted as TEXT in places no import can reach: the
// landing pricing table and its footnote (apps/web/app/_landing/economics.tsx),
// the FAQ (faq.tsx, mirrored into the FAQPage JSON-LD), the SoftwareApplication
// offer (page.tsx), the site metadata (layout.tsx), the ptxp page
// (ptxp/_public/content.ts) and the public billing page (docs/billing.md). Each
// was copied by hand from this package, and they drifted: billing.md said
// snapshots were free while snapshotMetering.ts billed them, egress, template
// builds and volumes were billed with no published rate, and sandboxes.md said
// an archived sandbox billed nothing. This file reads every one of those files,
// parses the numbers out of the sentences that quote them, and fails when one
// differs from what the code charges.
//
// Where the code's prices come from:
//   BILLING_POLICY (constants)   cpu, ram, disk, archived disk, credit packs,
//                                custom amount, auto top-up rails, grace window
//   PROJECTED_POLICY             volume price
//   REGISTRY defaults            egress, residential proxy, template build,
//                                user snapshot
// The REGISTRY prices are operator settings. An operator who changes one at
// runtime must change the published text too; this test pins the shipped default.
//
// Every pattern must match at least once, so a reworded sentence fails here
// instead of passing by matching nothing. Every match must equal the code, so a
// second, stale copy of a price in the same file fails too.
//
// Run: `bun test src/config.policy.test.ts`
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { K, REGISTRY, cfgJson, cfgNumber, projectedPolicyValue } from './config';
import { chargeMicros } from './meterCharge';

const ROOT = join(import.meta.dir, '..', '..', '..');
const FILES = {
  economics: 'apps/web/app/_landing/economics.tsx',
  faq: 'apps/web/app/_landing/faq.tsx',
  page: 'apps/web/app/page.tsx',
  layout: 'apps/web/app/layout.tsx',
  ptxp: 'apps/web/app/ptxp/_public/content.ts',
  terms: 'apps/web/app/terms/page.tsx',
  billing: 'docs/billing.md',
  sandboxes: 'docs/sandboxes.md',
} as const;
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');
/** JSX and markdown wrap prose across lines; sentences are matched on one line. */
const flat = (s: string): string => s.replace(/\s+/g, ' ');

/** A published number: `0.0324`, `8`, `2,000`. A sentence's closing period is never part of it. */
const N = String.raw`(\d+(?:,\d{3})*(?:\.\d+)?)`;
const re = (source: string): RegExp => new RegExp(source.replaceAll('#', N), 'g');
const num = (s: string): number => Number(s.replace(/,/g, ''));

const GIB = 1024 ** 3;
/** The month every published per-month price uses (economics.tsx HOURS_PER_MONTH, billing.md). */
const HOURS_PER_MONTH = 730;
/** µ$ (always a whole number here) to dollars. Integer ÷ 1e6 is the double nearest the decimal, as Number('0.0324') is. */
const usd = (micros: number): number => micros / 1_000_000;
/** A per-hour price as the per-month figure it is published at: four decimals. */
const perMonth = (perHour: number): number => Math.round(perHour * HOURS_PER_MONTH * 1e4) / 1e4;

function shipped(key: string): number {
  const d = REGISTRY[key]?.default;
  if (typeof d !== 'number' || !Number.isFinite(d)) throw new Error(`${key}: no numeric REGISTRY default`);
  return d;
}

// What one unit costs, computed the way each meter computes a charge. The four
// settled meters go through chargeMicros, so the unit each one is published in
// (per GiB, per build-minute, per GiB-hour) is checked along with the number.
const CODE = {
  cpuHour: usd(cfgNumber(K.CPU_PRICE) * 3600),
  ramHour: usd(cfgNumber(K.RAM_PRICE) * 3600),
  diskHour: usd(cfgNumber(K.STORAGE_PRICE)),
  archivedHour: usd(cfgNumber(K.ARCHIVED_STORAGE_PRICE)),
  // 1 GiB held for 1 hour = 3600 GiB-seconds of size class 'storage'.
  snapshotHour: usd(chargeMicros(3600, shipped(K.SNAPSHOT_PRICE), 'storage')),
  volumeHour: usd(Number(projectedPolicyValue(K.VOLUME_PRICE))),
  // Legacy volume snapshots: a projected price that no current resource bills at.
  volumeSnapshotHour: usd(Number(projectedPolicyValue('billing.volume_snapshot_gib_hour_micros'))),
  // PROPOSED, pending founder sign-off: the registry default the volume meter
  // settles scratch at when no operator row exists (volumeMetering.ts rateFallback).
  scratchHour: usd(shipped('pricing.scratch_gb_hour_micros')),
  egressGib: usd(chargeMicros(GIB, shipped(K.EGRESS_PRICE), 'egress_bytes')),
  residentialGib: usd(chargeMicros(GIB, shipped(K.RESIDENTIAL_PRICE), 'residential_bytes')),
  // Published per IP-month; the meter charges each claimed hour at 1/730 of it (isp_ip_hours).
  ispIpMonth: usd(chargeMicros(730, shipped(K.ISP_IP_PRICE), 'isp_ip_hours')),
  ispGib: usd(chargeMicros(GIB, shipped(K.ISP_GIB_PRICE), 'isp_bytes')),
  // One build-minute = 60 build seconds.
  buildMinute: usd(chargeMicros(60, shipped(K.BUILD_MINUTE_PRICE), 'build_seconds')),
};

/** Every capture tuple of `pattern` in `text`. None at all is a failure. */
function quotes(where: string, text: string, pattern: RegExp): string[][] {
  const hits = [...text.matchAll(pattern)].map((m) => m.slice(1));
  if (hits.length === 0) throw new Error(`${where}: nothing matches ${pattern} — the sentence that quotes this price changed; update the pattern with it`);
  return hits;
}

/** Every number `pattern` captures (group `group`) in `text` equals `truth`. */
function expectQuoted(where: string, text: string, pattern: RegExp, truth: number, group = 0): void {
  for (const hit of quotes(where, text, pattern)) {
    // The label rides along so a failure names the file and the sentence.
    expect({ where, pattern: String(pattern), published: num(hit[group]) })
      .toEqual({ where, pattern: String(pattern), published: truth });
  }
}

describe('the code has a price for everything this test pins', () => {
  test('every source price is a positive number', () => {
    for (const [name, v] of Object.entries(CODE)) {
      expect({ name, ok: typeof v === 'number' && Number.isFinite(v) && v > 0 }).toEqual({ name, ok: true });
    }
  });
});

describe('landing: apps/web/app/_landing/economics.tsx', () => {
  const src = read(FILES.economics);
  const at = FILES.economics;

  test('the Platinum row the calculator prices with', () => {
    const [[cpu, ram, disk]] = quotes(at, src, /name: 'Platinum',\s*rates: \{ cpu: ([\d.]+), ram: ([\d.]+),\s*disk: ([\d.]+) \}/g);
    expect({ cpu: num(cpu), ram: num(ram), disk: num(disk) })
      .toEqual({ cpu: CODE.cpuHour, ram: CODE.ramHour, disk: perMonth(CODE.diskHour) });
    // The calculator prorates that per-month disk rate over this many hours.
    expectQuoted(at, src, /const HOURS_PER_MONTH = (\d+);/g, HOURS_PER_MONTH);
  });

  test('the source-comment rate table and its µ$ derivation', () => {
    const [[cpu, ram, disk]] = quotes(at, src, /^\/\/\s+Platinum\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s/gm);
    expect({ cpu: num(cpu), ram: num(ram), disk: num(disk) })
      .toEqual({ cpu: CODE.cpuHour, ram: CODE.ramHour, disk: perMonth(CODE.diskHour) });
    const [[cpuMicros, ramMicros, diskMicros]] = quotes(at, src, /(\d+) µ\$\/vCPU·s, (\d+) µ\$\/GiB·s, (\d+) µ\$\/GB·h/g);
    expect({ cpu: num(cpuMicros), ram: num(ramMicros), disk: num(diskMicros) })
      .toEqual({ cpu: cfgNumber(K.CPU_PRICE), ram: cfgNumber(K.RAM_PRICE), disk: cfgNumber(K.STORAGE_PRICE) });
  });

  test('the visible rates line and footnote, egress included', () => {
    expectQuoted(at, src, re(String.raw`\$#</span> / vCPU·hr`), CODE.cpuHour);
    expectQuoted(at, src, re(String.raw`\$#</span> / GiB RAM·hr`), CODE.ramHour);
    expectQuoted(at, src, re(String.raw`\$#</span> / GB disk·mo`), perMonth(CODE.diskHour));
    expectQuoted(at, src, re(String.raw`\$#</span> / GiB egress`), CODE.egressGib);
    // Egress is left out of the comparison totals; the footnote must still say it is billed, and at what.
    const text = flat(src);
    expectQuoted(at, text, re(String.raw`egress left out of these totals, billed by Platinum at \$#/GiB`), CODE.egressGib);
    expectQuoted(at, text, re(String.raw`Platinum bills egress at \$#/GiB`), CODE.egressGib);
  });
});

describe('landing: apps/web/app/_landing/faq.tsx (also the FAQPage JSON-LD)', () => {
  const src = read(FILES.faq);
  const at = FILES.faq;

  test('compute, disk and egress rates', () => {
    expectQuoted(at, src, re(String.raw`\$# per vCPU-hour`), CODE.cpuHour);
    expectQuoted(at, src, re(String.raw`\$# per GiB of RAM-hour`), CODE.ramHour);
    expectQuoted(at, src, re(String.raw`\$# per GB-month`), perMonth(CODE.diskHour));
    expectQuoted(at, src, re(String.raw`Egress to the internet is \$# per GiB`), CODE.egressGib);
  });

});

describe('apps/web/app/page.tsx SoftwareApplication offer (JSON-LD)', () => {
  const src = read(FILES.page);
  const at = FILES.page;

  test('price and rates', () => {
    expectQuoted(at, src, re(String.raw`price: '#'`), CODE.cpuHour);
    expectQuoted(at, src, re(String.raw`\$# per vCPU-hour`), CODE.cpuHour);
    expectQuoted(at, src, re(String.raw`\$# per GiB RAM-hour`), CODE.ramHour);
    expectQuoted(at, src, re(String.raw`Egress \$# per GiB`), CODE.egressGib);
  });
});

describe('apps/web/app/ptxp/_public/content.ts', () => {
  const src = read(FILES.ptxp);
  const at = FILES.ptxp;

  test('compute rates and the worked example', () => {
    expectQuoted(at, src, re(String.raw`\$# per vCPU-hour`), CODE.cpuHour);
    expectQuoted(at, src, re(String.raw`\$# per GiB of RAM-hour`), CODE.ramHour);
    for (const [cpu, ram, total] of quotes(at, src, re(String.raw`# vCPU / # GB box is \$# per running hour`))) {
      const truth = Math.round((num(cpu) * CODE.cpuHour + num(ram) * CODE.ramHour) * 1e4) / 1e4;
      expect({ at, example: `${cpu} vCPU / ${ram} GB`, published: num(total) })
        .toEqual({ at, example: `${cpu} vCPU / ${ram} GB`, published: truth });
    }
  });
});

describe('docs/billing.md', () => {
  const src = read(FILES.billing);
  const text = flat(src);
  const at = FILES.billing;

  test('the "What is billed" table lists every meter at the code price, and nothing else', () => {
    const section = src.split('\n## What is billed\n')[1]?.split(/\n#{2,3} /)[0];
    if (!section) throw new Error(`${at}: no "## What is billed" section`);
    const rows = section.split('\n')
      .filter((l) => l.startsWith('| '))
      .map((l) => l.split('|').slice(1, -1).map((c) => c.trim()));
    // Drop the header row; the separator row starts with '|-' and was never kept.
    const body = rows.filter(([label]) => label !== 'Meter');
    type Rate = { price: number; unit: string; month?: { price: number; unit: string } };
    const want: Record<string, Rate | 'per model'> = {
      'vCPU': { price: CODE.cpuHour, unit: 'vCPU-hour' },
      'RAM': { price: CODE.ramHour, unit: 'GiB-hour' },
      'Disk': { price: CODE.diskHour, unit: 'GB-hour', month: { price: perMonth(CODE.diskHour), unit: 'GB-month' } },
      'Archived disk': { price: CODE.archivedHour, unit: 'GB-hour', month: { price: perMonth(CODE.archivedHour), unit: 'GB-month' } },
      'Snapshots': { price: CODE.snapshotHour, unit: 'GiB-hour', month: { price: perMonth(CODE.snapshotHour), unit: 'GiB-month' } },
      'Volumes': { price: CODE.volumeHour, unit: 'GiB-hour', month: { price: perMonth(CODE.volumeHour), unit: 'GiB-month' } },
      // Billed by the volume meter at the volume rate (volumeMetering.ts RATE_KEY).
      'Worker storage': { price: CODE.volumeHour, unit: 'GiB-hour', month: { price: perMonth(CODE.volumeHour), unit: 'GiB-month' } },
      'Scratch disks': { price: CODE.scratchHour, unit: 'GiB-hour', month: { price: perMonth(CODE.scratchHour), unit: 'GiB-month' } },
      'Legacy volume snapshots': { price: CODE.volumeSnapshotHour, unit: 'GiB-hour', month: { price: perMonth(CODE.volumeSnapshotHour), unit: 'GiB-month' } },
      'Egress': { price: CODE.egressGib, unit: 'GiB' },
      'Residential proxy': { price: CODE.residentialGib, unit: 'GiB' },
      'ISP IPs': { price: CODE.ispIpMonth, unit: 'IP-month' },
      'ISP proxy traffic': { price: CODE.ispGib, unit: 'GiB' },
      'Template builds': { price: CODE.buildMinute, unit: 'build-minute' },
      // Priced per model in inferenceModels.ts; inference.md is its home.
      'Inference': 'per model',
    };
    // A new row must be pinned here before it can ship.
    expect(body.map(([label]) => label).sort()).toEqual(Object.keys(want).sort());
    const cell = new RegExp(String.raw`^\$${N} per (\S+)(?: \(\$${N} per (\S+)\))?$`);
    for (const [label, price] of body) {
      const w = want[label];
      if (w === 'per model') { expect({ label, price }).toEqual({ label, price: 'per model' }); continue; }
      const m = price.match(cell);
      if (!m) throw new Error(`${at}: the ${label} price "${price}" is not "$X per unit" or "$X per unit ($Y per unit-month)"`);
      const got: Rate = { price: num(m[1]), unit: m[2] };
      if (m[3] !== undefined) got.month = { price: num(m[3]), unit: m[4] };
      expect({ label, ...got }).toEqual({ label, ...w });
    }
  });

  test('a new org starts at $0', () => {
    expect(text).toContain('A new org starts at $0. Add credits before you create a sandbox.');
  });

  test('credit packs and the custom amount', () => {
    const [[packs, min, max]] = quotes(at, text, re(String.raw`credit pack of (\$.+?), or enter a custom amount from \$# to \$#\.`));
    const published = [...packs.matchAll(re(String.raw`\$#`))].map((m) => num(m[1]));
    const code = cfgJson<{ usd: number }[]>(K.CREDIT_PACKS).map((p) => p.usd);
    expect(published).toEqual(code);
    const custom = cfgJson<{ enabled: boolean; min_usd: number; max_usd: number }>(K.CUSTOM_AMOUNT);
    expect({ enabled: true, min: num(min), max: num(max) }).toEqual({ enabled: custom.enabled, min: custom.min_usd, max: custom.max_usd });
  });

  test('the auto top-up rails', () => {
    expectQuoted(at, text, re(String.raw`\| Target \| At least \$# above the threshold \|`), cfgNumber(K.TOPUP_MIN_GAP_USD));
    const [[lo, hi]] = quotes(at, text, re(String.raw`\| One charge \| \$# to \$# \|`));
    expect({ lo: num(lo), hi: num(hi) }).toEqual({ lo: cfgNumber(K.TOPUP_MIN_USD), hi: cfgNumber(K.TOPUP_MAX_USD) });
    const [[attempts, cap]] = quotes(at, text, re(String.raw`\| Any 24 hours \| At most # attempts and \$# charged \|`));
    expect({ attempts: num(attempts), cap: num(cap) })
      .toEqual({ attempts: cfgNumber(K.TOPUP_MAX_ATTEMPTS), cap: cfgNumber(K.TOPUP_DAILY_CAP_USD) });
    expectQuoted(at, text, re(String.raw`\| Between attempts \| At least # minutes \|`), cfgNumber(K.TOPUP_COOLDOWN_MIN));
  });

  test('the zero-balance grace window', () => {
    expectQuoted(at, text, re(String.raw`#-minute grace period`), cfgNumber(K.NEGATIVE_GRACE_MINUTES));
  });

  test('the residential proxy charge in the events example is what the meter would charge', () => {
    for (const [quantity, unit, amount] of quotes(at, src, re(String.raw`"size_class":"residential_bytes","quantity":#,"unit_price_micros":#,"amount_micros":#`))) {
      expect({ unit: num(unit), amount: num(amount) }).toEqual({
        unit: shipped(K.RESIDENTIAL_PRICE),
        amount: chargeMicros(num(quantity), shipped(K.RESIDENTIAL_PRICE), 'residential_bytes'),
      });
    }
  });
});

describe('claims the code contradicts stay gone', () => {
  // A sentence ends at . ! or ?, optionally followed by the quote and comma
  // that close a string literal in the .tsx sources.
  const sentences = (s: string) => flat(s).split(/(?<=[.!?]['"`]?,?)\s/);

  test('no published page calls snapshots free (snapshotMetering.ts bills user snapshots)', () => {
    for (const file of [FILES.billing, FILES.faq, FILES.sandboxes]) {
      const bad = sentences(read(file)).filter((s) => /\bsnapshots?\b/i.test(s) && /\bfree\b/i.test(s));
      expect({ file, bad }).toEqual({ file, bad: [] });
    }
  });

  test('no published page says an archived sandbox bills nothing (pricing.archived_storage_gb_hour_micros)', () => {
    for (const file of [FILES.billing, FILES.sandboxes]) {
      const bad = sentences(read(file)).filter((s) => /archived/i.test(s) && /\b(?:bills? nothing|is free|costs? nothing)\b/i.test(s));
      expect({ file, bad }).toEqual({ file, bad: [] });
    }
  });

  test('"half the rate" for an archived sandbox is still half', () => {
    const halves = [
      ...quotes(FILES.billing, flat(read(FILES.billing)), /(halve its disk rate)/g),
      ...quotes(FILES.sandboxes, flat(read(FILES.sandboxes)), /`archived` bills (disk at half the rate)/g),
    ];
    expect(halves.length).toBeGreaterThan(0);
    expect(cfgNumber(K.ARCHIVED_STORAGE_PRICE) * 2).toBe(cfgNumber(K.STORAGE_PRICE));
  });

  // Users pay; free credit is given with a promo code, never by default. The
  // shipped trial is $0 (billing.trial_credit_usd), so no page may promise one.
  test('no page promises free credit, and none ships by default', () => {
    expect(shipped(K.TRIAL_CREDIT_USD)).toBe(0);
    for (const file of [FILES.billing, FILES.faq, FILES.page, FILES.layout]) {
      expect({ file, stale: flat(read(file)).match(/free credit|credit at signup|trial credit|New signups get|New accounts get/i)?.[0] ?? null })
        .toEqual({ file, stale: null });
    }
  });

  test('the terms describe prepaid credits, not subscriptions, and refunds on request', () => {
    const terms = flat(read(FILES.terms));
    expect(terms).not.toMatch(/subscription/i);
    expect(terms).toContain('against prepaid credits');
    expect(terms).toContain('Refunds are handled on request');
  });
});
