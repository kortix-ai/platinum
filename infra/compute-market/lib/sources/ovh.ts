// OVHcloud dedicated servers, EU and US: Advance / Scale / High Grade
// (catalog `baremetalServers`) and the eco lines Kimsufi / So you Start / Rise
// (catalog `eco`). Public, no authentication.
//
//   EU catalog  https://eu.api.ovh.com/1.0/order/catalog/public/{baremetalServers,eco}?ovhSubsidiary=FR      (EUR)
//   US catalog  https://api.us.ovhcloud.com/1.0/order/catalog/public/{baremetalServers,eco}?ovhSubsidiary=US (USD)
//   stock       https://{eu.api.ovh.com,api.us.ovhcloud.com}/1.0/dedicated/server/datacenter/availabilities
//
// Fields this parser relies on:
//   plans[].planCode, invoiceName, product        the server ("24adv05-v3", "ADVANCE-5 | AMD EPYC 8224P")
//   plans[].addonFamilies[] {name, mandatory, addons[], default}
//                                                 memory / storage are the choices; other mandatory
//                                                 families (bandwidth, vrack, system-storage) use their default
//   plans[].pricings[] / addons[].pricings[]      mode "default" (no commitment): phase 1 interval 1 = monthly,
//                                                 capacities ["installation"] = setup. price is ×1e8, excl. tax
//   products[].blobs.technical.server.cpu         {model, cores, threads, number}: cores and threads are PER SOCKET
//   products[].blobs.technical.memory             {size GB, ecc}
//   products[].blobs.technical.storage.disks[]    {number, capacity GB, technology SSD|HDD, interface NVMe|SATA|SAS}
//   availabilities[] {planCode, memory, storage, datacenters[{datacenter, availability}]}
//                                                 availability: 1H-high, 1H-low, 72H, ..., unavailable, unknown, comingSoon

import { getJson } from '../http';
import type { Disk, Geo, Offer, Source } from '../types';

export const OVH = {
  'ovh-eu': { api: 'https://eu.api.ovh.com/1.0', sub: 'FR', currency: 'EUR' as const, manager: 'https://www.ovhcloud.com/en/bare-metal/' },
  'ovh-us': { api: 'https://api.us.ovhcloud.com/1.0', sub: 'US', currency: 'USD' as const, manager: 'https://us.ovhcloud.com/bare-metal/' },
};

// Datacenter code → [country, geo, human name]. EU catalog sells EU + Canada,
// US catalog sells Vint Hill + Hillsboro; anything else is "other".
export const OVH_DC: Record<string, [string, Geo, string]> = {
  gra: ['FR', 'eu', 'Gravelines'], rbx: ['FR', 'eu', 'Roubaix'], sbg: ['FR', 'eu', 'Strasbourg'],
  'eu-west-par-a': ['FR', 'eu', 'Paris'], 'eu-west-par-b': ['FR', 'eu', 'Paris'], 'eu-west-par-c': ['FR', 'eu', 'Paris'],
  fra: ['DE', 'eu', 'Frankfurt'], waw: ['PL', 'eu', 'Warsaw'], lon: ['GB', 'eu', 'London'],
  vin: ['US', 'us', 'Vint Hill'], hil: ['US', 'us', 'Hillsboro'],
  bhs: ['CA', 'other', 'Beauharnois'], 'ca-east-tor-a': ['CA', 'other', 'Toronto'],
  sgp: ['SG', 'other', 'Singapore'], syd: ['AU', 'other', 'Sydney'], ynm: ['IN', 'other', 'Mumbai'],
};

// Orderable = OVH promises delivery within 72 h ("1H-low", "1H-high", "24H", "72H").
// Longer values exist ("240H", "1440H" = 60 days): listed with --all-stock only.
export const ORDERABLE = (a: string) => { const m = /^(\d+)H/.exec(a); return !!m && Number(m[1]) <= 72; };

type Price = { monthly: number; setup: number };
function price(pricings: any[] = []): Price {
  const d = pricings.filter(p => p.mode === 'default' && (p.commitment ?? 0) === 0);
  const monthly = d.find(p => p.phase === 1 && p.interval === 1 && p.intervalUnit === 'month');
  const setup = d.filter(p => (p.capacities ?? []).includes('installation'));
  return {
    monthly: monthly ? monthly.price / 1e8 : NaN,
    setup: setup.reduce((a, p) => a + p.price / 1e8, 0),
  };
}

function disksOf(tech: any): Disk[] {
  return (tech?.storage?.disks ?? []).map((d: any): Disk => ({
    kind: d.technology === 'HDD' ? 'hdd' : d.interface === 'NVMe' ? 'nvme' : 'sata',
    gb: Number(d.capacity) || 0,
    count: Number(d.number) || 1,
  }));
}

export type OvhCatalog = { name: 'eco' | 'baremetalServers'; data: any };

// The same planCode can sit in both catalogs at different prices (2026-11-03:
// ADVANCE-5 24adv05-v3 = €289.99 in `eco`, €394.99 in `baremetalServers`). The
// order goes through the cart endpoint of its catalog, so the catalog is part
// of the offer id.
export function parseOvh(source: Extract<Source, 'ovh-eu' | 'ovh-us'>, catalogs: OvhCatalog[], availability: any[], usdEur: number): Offer[] {
  const cfg = OVH[source];
  const wantGeo: Geo = source === 'ovh-us' ? 'us' : 'eu';
  const stock = new Map<string, Record<string, string>>();
  for (const a of availability ?? []) {
    const k = `${a.planCode}|${a.memory}|${a.storage}`;
    const m = stock.get(k) ?? {};
    for (const dc of a.datacenters ?? []) if (!m[dc.datacenter] || ORDERABLE(dc.availability)) m[dc.datacenter] = dc.availability;
    stock.set(k, m);
  }
  const out: Offer[] = [];
  for (const { name: catalog, data: cat } of catalogs) {
    const products = new Map<string, any>((cat?.products ?? []).map((p: any) => [p.name, p]));
    const addons = new Map<string, any>((cat?.addons ?? []).map((a: any) => [a.planCode, a]));
    const tech = (name: string) => products.get(name)?.blobs?.technical;
    for (const plan of cat?.plans ?? []) {
      const cpu = tech(plan.product)?.server?.cpu;
      if (!cpu) continue;
      const fams = plan.addonFamilies ?? [];
      const mem = fams.find((f: any) => f.name === 'memory');
      const sto = fams.find((f: any) => f.name === 'storage');
      if (!mem || !sto) continue;
      const fixed = fams.filter((f: any) => f.mandatory && !['memory', 'storage'].includes(f.name) && f.default);
      const base = price(plan.pricings);
      if (!Number.isFinite(base.monthly)) continue;
      const fixedPrice = fixed.reduce((a: Price, f: any) => {
        const p = price(addons.get(f.default)?.pricings);
        return { monthly: a.monthly + (p.monthly || 0), setup: a.setup + p.setup };
      }, { monthly: 0, setup: 0 });
      const sockets = Number(cpu.number) || 1;
      const dcs: string[] = plan.configurations?.find((c: any) => c.name === 'dedicated_datacenter')?.values ?? [];
      for (const memCode of mem.addons) {
        const memA = addons.get(memCode); const memT = memA && tech(memA.product)?.memory;
        if (!memT) continue;
        for (const stoCode of sto.addons) {
          const stoA = addons.get(stoCode); const stoT = stoA && tech(stoA.product);
          if (!stoT?.storage) continue;
          const pm = price(memA.pricings), ps = price(stoA.pricings);
          const monthly = base.monthly + fixedPrice.monthly + (pm.monthly || 0) + (ps.monthly || 0);
          const setup = base.setup + fixedPrice.setup + pm.setup + ps.setup;
          const st = stock.get(`${plan.planCode}|${memA.product}|${stoA.product}`) ?? {};
          for (const dc of dcs) {
            const [country, geo, city] = OVH_DC[dc] ?? ['?', 'other', dc];
            if (geo !== wantGeo) continue;
            const avail = st[dc] ?? 'unknown';
            const fx = cfg.currency === 'USD' ? usdEur : 1;
            out.push({
              source,
              id: `${catalog}:${plan.planCode}.${memA.product}.${stoA.product}@${dc}`,
              name: String(plan.invoiceName ?? plan.planCode).split('|')[0].trim(),
              cpu: {
                model: `${cpu.brand ?? ''} ${cpu.model}`.trim(), sockets,
                cores: (Number(cpu.cores) || 0) * sockets || null,
                threads: (Number(cpu.threads) || 0) * sockets || null,
              },
              ramGb: Number(memT.size) || 0,
              ecc: typeof memT.ecc === 'boolean' ? memT.ecc : null,
              disks: disksOf(stoT),
              priceMonthlyEur: monthly * fx,
              setupEur: setup * fx,
              priceCurrency: cfg.currency,
              priceMonthlyOriginal: monthly,
              fixedPrice: true,
              location: { dc: `${dc} (${city})`, country, geo },
              availability: avail,
              orderable: ORDERABLE(avail),
              url: cfg.manager,
              order: { kind: source, catalog, planCode: plan.planCode, memory: memCode, storage: stoCode, datacenter: dc, subsidiary: cfg.sub },
              notes: cfg.currency === 'USD' ? [`USD ${monthly.toFixed(2)}/month at ${usdEur} EUR/USD`] : [],
            });
          }
        }
      }
    }
  }
  return out;
}

export async function fetchOvh(source: 'ovh-eu' | 'ovh-us', usdEur: number): Promise<Offer[]> {
  const cfg = OVH[source];
  const [bm, eco, avail] = await Promise.all([
    getJson(`${cfg.api}/order/catalog/public/baremetalServers?ovhSubsidiary=${cfg.sub}`, {}, 120_000),
    getJson(`${cfg.api}/order/catalog/public/eco?ovhSubsidiary=${cfg.sub}`, {}, 120_000),
    getJson(`${cfg.api}/dedicated/server/datacenter/availabilities`, {}, 120_000),
  ]);
  return parseOvh(source, [{ name: 'baremetalServers', data: bm }, { name: 'eco', data: eco }], avail as any[], usdEur);
}
