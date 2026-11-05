// Parsers and the score, against feeds recorded live on 2026-11-03 and trimmed.
import { describe, expect, test } from 'bun:test';
import { parseAuction } from '../lib/sources/hetzner-auction';
import { parseList, parseTypes } from '../lib/sources/hetzner-standard';
import { ORDERABLE, parseOvh } from '../lib/sources/ovh';
import { parseScaleway } from '../lib/sources/scaleway';
import { DEFAULT_PARAMS, baselineEurPerSlot, capacity, rank, scoreOffer } from '../lib/score';
import { lookupCpu, oldCpu } from '../lib/cpu';
import type { Offer } from '../lib/types';

const fx = (n: string) => Bun.file(`${import.meta.dir}/fixtures/${n}`).json();

describe('baseline = the prod eu-west host', () => {
  test('EPYC 8434P 48c, 384 GB, 7.68 TB NVMe: 240 slots, CPU-bound, cpu_total 240 like prod', () => {
    const c = capacity({ cores: 48, ramGb: 384, ssdGb: 7680, sataOnly: false });
    expect(c.cpuSlots).toBe(240);          // prod hosts report cpu_total 240
    expect(c.ramSlots).toBe(245);          // 386303 MB × 1.3 / 2048
    expect(c.slots).toBe(240);
    expect(c.bottleneck).toBe('cpu');
    expect(baselineEurPerSlot()).toBeCloseTo(606 / 240, 6);
  });
});

describe('hetzner auction', () => {
  test('parses specs, prices (+ IPv4), datacenter, socket count is not cores', async () => {
    const offers = parseAuction(await fx('hetzner-auction.json'));
    expect(offers).toHaveLength(6);
    const i7 = offers.find(o => o.cpu.model === 'Intel Core i7-7700')!;
    expect(i7.cpu.cores).toBe(4);               // CoreCount 1 in the feed = sockets
    expect(i7.ecc).toBe(false);
    expect(i7.priceMonthlyEur).toBeCloseTo(i7.priceMonthlyOriginal + 1.7, 6);
    expect(i7.location.dc).toMatch(/^(FSN|NBG|HEL)1-DC\d+$/);
    expect(i7.order).toMatchObject({ kind: 'hetzner-market', dist: 'Rescue system' });
    const epyc = offers.find(o => o.cpu.model === 'AMD EPYC 7502P')!;
    expect(epyc.cpu.cores).toBe(32);
    expect(epyc.disks.every(d => ['nvme', 'sata', 'hdd'].includes(d.kind))).toBe(true);
  });

  test('HDD-only and unknown CPUs are disqualified, old CPUs penalised', async () => {
    const offers = parseAuction(await fx('hetzner-auction.json'));
    const hddOnly = offers.find(o => o.disks.length && o.disks.every(d => d.kind === 'hdd'));
    if (hddOnly) expect(scoreOffer(hddOnly).disqualified).toBe('no SSD: HDD only');
    const e5 = offers.find(o => o.cpu.model === 'Intel Xeon E5-1650V3')!;
    expect(scoreOffer(e5).penalties.join()).toContain('old CPU');
    const unknown = { ...e5, cpu: { ...e5.cpu, model: 'Intel Pentium 4', cores: null, threads: null } };
    expect(scoreOffer(unknown).disqualified).toContain('unknown CPU');
  });
});

describe('hetzner standard', () => {
  test('AX162: four server types × datacenters at the configurator price', async () => {
    const [entry] = parseList(await fx('hetzner-list.json'));
    expect(entry).toMatchObject({ name: 'AX162', cores: 48, threads: 96 });
    const offers = parseTypes(entry, await fx('hetzner-ax162-types.json'), await fx('hetzner-ax162-prices.json'));
    const ax1 = offers.find(o => o.id === 'AX162-1@HEL1')!;
    // configurator, 2026-11-03: €612.30 + €1.70 IPv4 = €614.00 per month, €304.00 setup
    expect(ax1.priceMonthlyEur).toBeCloseTo(614.0, 2);
    expect(ax1.setupEur).toBe(304);
    expect(ax1.ramGb).toBe(128);
    expect(ax1.disks).toEqual([{ kind: 'nvme', gb: 3840, count: 2 }]);
    const ax3 = offers.find(o => o.name === 'AX162-3')!;
    expect(ax3.ramGb).toBe(512);
    expect(scoreOffer(ax3).cpuSlots).toBe(240);
    // LTD tier: own price, never in stock without a Robot check
    const ltd = offers.find(o => o.name === 'AX162-2-LTD')!;
    expect(ltd.priceMonthlyEur).toBeLessThan(offers.find(o => o.name === 'AX162-2')!.priceMonthlyEur);
    expect(ltd.orderable).toBe(false);
  });
});

describe('ovh', () => {
  test('ADVANCE-5: plan + memory + storage + mandatory defaults, EU datacenters only, stock joined', async () => {
    const offers = parseOvh('ovh-eu', [{ name: 'eco', data: await fx('ovh-eu-catalog.json') }], await fx('ovh-eu-availability.json'), 1);
    expect(offers.length).toBeGreaterThan(0);
    expect(offers.every(o => o.location.geo === 'eu')).toBe(true); // bhs (Canada) dropped
    const o = offers.find(x => x.id === 'eco:24adv05-v3.ram-192g-ecc-4800.softraid-4x960nvme-pcie-gen4@gra')!;
    expect(o.cpu).toMatchObject({ cores: 24, threads: 48 });
    expect(o.ramGb).toBe(192);
    expect(o.disks).toEqual([{ kind: 'nvme', gb: 960, count: 4 }]);
    // 289.99 base + 210.00 for 192 GB + 78.00 for 4 × 960 GB (default is 2 × 960) + 0 bandwidth/vrack defaults
    expect(o.priceMonthlyEur).toBeCloseTo(577.99, 2);
    expect(o.setupEur).toBeCloseTo(289.99, 2);
    expect(['1H-low', '1H-high', '72H', 'unavailable', 'unknown', 'comingSoon']).toContain(o.availability);
    expect([ORDERABLE('1H-low'), ORDERABLE('72H'), ORDERABLE('1440H'), ORDERABLE('unavailable')]).toEqual([true, true, false, false]);
  });
});

describe('scaleway', () => {
  test('monthly EM-I520E-NVME = the prod host shape at €569.99 + €569.99 fee', async () => {
    const offers = parseScaleway('fr-par-2', await fx('scaleway-fr-par-2-monthly.json'));
    const i520 = offers.find(o => o.name === 'EM-I520E-NVME')!;
    expect(i520.cpu).toMatchObject({ model: 'AMD EPYC 8434P', cores: 48, threads: 96 });
    expect(i520.ramGb).toBe(384);
    expect(i520.priceMonthlyEur).toBeCloseTo(569.99, 2);
    expect(i520.setupEur).toBeCloseTo(569.99, 2);
    expect(scoreOffer(i520).slots).toBe(240);
    const emmc = offers.find(o => o.name === 'EM-A116X-SSD');
    if (emmc) expect(emmc.disks.some(d => d.kind !== 'hdd')).toBe(true);
  });
});

describe('ranking', () => {
  const mk = (over: Partial<Offer>): Offer => ({
    source: 'hetzner', id: 'x', name: 'x', cpu: { model: 'AMD EPYC 9454P', sockets: 1, cores: 48, threads: 96 },
    ramGb: 384, ecc: true, disks: [{ kind: 'nvme', gb: 3840, count: 2 }], priceMonthlyEur: 606, setupEur: 0,
    priceCurrency: 'EUR', priceMonthlyOriginal: 606, fixedPrice: true, location: { dc: 'FSN1', country: 'DE', geo: 'eu' },
    availability: 'now', orderable: true, url: '', order: { kind: 'hetzner-standard' }, notes: [], ...over,
  });

  test('same shape at the baseline price scores 0%; half the price +50%; setup is amortized', () => {
    expect(scoreOffer(mk({})).beatsBaselinePct).toBeCloseTo(0, 6);
    expect(scoreOffer(mk({ priceMonthlyEur: 303 })).beatsBaselinePct).toBeCloseTo(50, 6);
    const withSetup = scoreOffer(mk({ setupEur: 1200 }));
    expect(withSetup.effectiveMonthlyEur).toBeCloseTo(706, 6);
  });

  test('RAM-bound: 128 GB on 48 cores sells 81 slots, not 240', () => {
    const s = scoreOffer(mk({ ramGb: 128 }));
    expect(s.bottleneck).toBe('ram');
    expect(s.slots).toBe(81);
  });

  test('penalties multiply and change the order; out of stock sorts last', () => {
    const good = mk({ id: 'good', priceMonthlyEur: 500 });
    const noEcc = mk({ id: 'noecc', priceMonthlyEur: 480, ecc: false });         // 480 × 1.1 = 528 > 500
    const sold = mk({ id: 'sold', priceMonthlyEur: 100, orderable: false });
    expect(rank([noEcc, sold, good]).map(r => r.offer.id)).toEqual(['good', 'noecc', 'sold']);
  });

  test('cpu table and old-CPU rules', () => {
    expect(lookupCpu('Intel Xeon E5-1650V3')).toEqual({ cores: 6, threads: 12 });
    expect(lookupCpu('AMD EPYC™ 9454P')).toEqual({ cores: 48, threads: 96 });
    expect(oldCpu('AMD Ryzen 7 1700X')).toBe('pre-Zen2 Ryzen');
    expect(oldCpu('AMD EPYC 7401P')).toBe('EPYC Naples (Zen1)');
    expect(oldCpu('Intel Xeon-E 2288G')).toContain('pre-Cascade Lake');
    expect(oldCpu('AMD EPYC 7502P')).toBeNull();
    expect(oldCpu('Intel Xeon Silver 4214')).toBeNull();
    expect(oldCpu('Intel Core i5-13500')).toBeNull();
    expect(DEFAULT_PARAMS.vcpuPerCore).toBe(5);
  });
});

// CPU quality: Marko, 2026-11-03: "consider CPU quality, ram, NVME etc."
import { corePerf } from '../lib/cpu';

test('per-core performance: the baseline core is 1.0, older cores are slower, newer ones faster', () => {
  expect(corePerf('AMD EPYC 8434P')?.factor).toBe(1.0);
  expect(corePerf('AMD EPYC 8534P')?.factor).toBe(1.0);
  expect(corePerf('AMD EPYC 9454P')?.factor).toBeGreaterThan(1);
  expect(corePerf('AMD EPYC TURIN 9555')?.factor).toBeGreaterThan(1.15);
  // Dense parts trade per-core speed for core count.
  expect(corePerf('AMD EPYC TURIN 9965')?.factor).toBe(1.05);
  expect(corePerf('AMD EPYC 9754')?.factor).toBe(1.0);
  expect(corePerf('Intel Xeon Silver 4214')?.factor).toBe(0.65);
  expect(corePerf('Intel Xeon E5-1650V3')?.factor).toBeLessThan(0.6);
  expect(corePerf('Some Unknown CPU 1')).toBeNull();
});

test('a cheap offer on slow cores and slow DDR4 loses its lead over a modern box', () => {
  const base = { source: 'ovh-us', name: 'x', ecc: true, setupEur: 0, orderable: true, location: 'hil', stock: '1H' } as any;
  const silver = scoreOffer({ ...base, id: 'eco:24sys052-us.ram-192g-ecc-2400.softraid-2x1920nvme@hil', cpu: { model: 'Intel Xeon Silver 4214', sockets: 2, cores: 24, threads: 48 }, ramGb: 192, disks: [{ kind: 'nvme', count: 2, gb: 1920 }], priceMonthlyEur: 204.17 });
  const siena = scoreOffer({ ...base, id: 'EM-I620E-NVME', cpu: { model: 'AMD EPYC 8534P', sockets: 1, cores: 64, threads: 128 }, ramGb: 576, disks: [{ kind: 'nvme', count: 2, gb: 3840 }], priceMonthlyEur: 679.99 });
  expect(silver.penalties.some((p) => p.startsWith('slower cores'))).toBe(true);
  expect(silver.penalties.some((p) => p.startsWith('slow DDR4'))).toBe(true);
  expect(siena.penalties).toEqual([]);
  expect(siena.adjEurPerSlot!).toBeLessThan(silver.adjEurPerSlot!);
});
