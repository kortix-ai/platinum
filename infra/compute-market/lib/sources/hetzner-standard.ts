// Hetzner standard ("shelf") dedicated servers: AX, EX, SX, DX, GEX lines.
//
// Three public JSON endpoints, all found with a HAR of
// https://www.hetzner.com/dedicated-rootserver/ and the AX162 configurator (2026-11-03):
//
// 1. LIST  https://www.hetzner.com/_resources/app/data/app/live_data_en_EUR.json
//    server[].name                    "AX162"
//    server[].cpuData.{cpu,cores,threads}   cores/threads are totals
//    server[].product.instantAvailable
// 2. TYPES https://www.hetzner.com/_resources/app/data/product/<name>_en.json
//    Variations.Items[]: one fixed server type each ("AX162-3")
//      .ProductID                     "ROBOT_1726": the price key
//      .Items[] Type RAM {Size GB, IsECC} / Drive {Amount, Size, SizeUnit TB|GB, DriveType NVMe|SSD|SATA (= HDD)}
//      .Locations[].Datacenter        FSN1 / NBG1 / HEL1
//    IP.ProductID                     "ROBOT_1266": primary IPv4, €1.70/month
// 3. PRICE https://website-price-api.hetzner.com/api/v1/products/<ProductID>
//    locations[] {datacenter, active, prices.monthly.EUR, prices.setup.EUR}: strings, excl. VAT.
//    The configurator shows exactly these (AX162-1 in HEL1: €612.30 + €1.70 IPv4 = €614.00, setup €304.00).

import { getJson, pool } from '../http';
import type { Disk, DiskKind, Offer } from '../types';

const BASE = 'https://www.hetzner.com/_resources/app/data';
export const LIST_URL = `${BASE}/app/live_data_en_EUR.json`;
export const typesUrl = (name: string) => `${BASE}/product/${encodeURIComponent(name)}_en.json`;
export const priceUrl = (pid: string) => `https://website-price-api.hetzner.com/api/v1/products/${encodeURIComponent(pid)}`;

const COUNTRY: Record<string, string> = { FSN1: 'DE', NBG1: 'DE', HEL1: 'FI' };
const IPV4_EUR = 1.7;

type ListEntry = { name: string; cpu: string; cores: number; threads: number; instant: boolean; link: string };

export function parseList(feed: any): ListEntry[] {
  return (feed?.server ?? []).map((s: any) => ({
    name: s.name,
    cpu: String(s.cpuData?.cpu ?? 'unknown').replace(/[™®]/g, '').replace(/\s+/g, ' ').trim(),
    cores: Number(s.cpuData?.cores) || 0,
    threads: Number(s.cpuData?.threads) || 0,
    instant: Boolean(s.product?.instantAvailable),
    link: s.product?.link ?? 'https://www.hetzner.com/dedicated-rootserver/',
  }));
}

const tb = (size: number, unit: string) => (unit === 'TB' ? size * 1000 : size);

export function parseTypes(entry: ListEntry, types: any, prices: Record<string, any>): Offer[] {
  const out: Offer[] = [];
  for (const v of types?.Variations?.Items ?? []) {
    const ram = (v.Items ?? []).filter((i: any) => i.Type === 'RAM');
    const ramGb = ram.reduce((a: number, r: any) => a + Number(r.Size) * (Number(r.Amount) || 1), 0);
    const ecc = ram.length ? ram.every((r: any) => r.IsECC) : null;
    const disks: Disk[] = (v.Items ?? []).filter((i: any) => i.Type === 'Drive').map((d: any) => ({
      // DriveType "SATA" is a spinning disk here: SX65-2 lists 4 × 16 TB "SATA"
      // while the list feed's filterData counts the same drives as HDD.
      kind: (({ NVMe: 'nvme', SSD: 'sata' } as Record<string, DiskKind>)[d.DriveType] ?? 'hdd'),
      gb: tb(Number(d.Size), d.SizeUnit), count: Number(d.Amount) || 1,
    }));
    // Every type has a regular price and may have an "LTD" (limited) price:
    // Variations.Items[].Limited {Enabled, ProductID}. On 2026-11-03 AX162-2-LTD
    // cost €320.70 against €844.00, but Robot showed most LTD tiers as "Not
    // available" and the public feeds carry no LTD stock. LTD rows are therefore
    // out of stock here (listed with --all-stock) until Robot shows them orderable.
    const tiers: [string, string, boolean][] = [[v.ProductID, v.Name, false]];
    if (v.Limited?.Enabled && v.Limited?.ProductID) tiers.push([v.Limited.ProductID, `${v.Name}-LTD`, true]);
    for (const [pid, name, ltd] of tiers) {
      for (const loc of prices[pid]?.locations ?? []) {
        if (!loc.active) continue;
        const monthly = Number(loc.prices?.monthly?.EUR);
        if (!Number.isFinite(monthly)) continue;
        out.push({
          source: 'hetzner',
          id: `${name}@${loc.datacenter}`,
          name,
          cpu: { model: entry.cpu, sockets: 1, cores: entry.cores || null, threads: entry.threads || null },
          ramGb, ecc, disks,
          priceMonthlyEur: monthly + IPV4_EUR,
          setupEur: Number(loc.prices?.setup?.EUR ?? 0),
          priceCurrency: 'EUR',
          priceMonthlyOriginal: monthly,
          fixedPrice: true,
          location: { dc: loc.datacenter, country: COUNTRY[loc.datacenter] ?? String(loc.countryCode ?? '?').toUpperCase(), geo: 'eu' },
          // CheckAvailability true = Hetzner checks stock per order; false = stock item.
          availability: ltd ? 'ltd-check-robot' : v.CheckAvailability ? 'check' : entry.instant ? 'instant' : 'days',
          orderable: !ltd,
          url: entry.link,
          order: { kind: 'hetzner-standard', product_name: name, website_product_id: pid, location: loc.datacenter },
          notes: ltd ? ['LTD tier: stock is visible only in Robot (logged in); most LTD tiers showed "Not available" on 2026-11-03'] : [],
        });
      }
    }
  }
  return out;
}

export async function fetchStandard(): Promise<Offer[]> {
  const list = parseList(await getJson(LIST_URL));
  const perProduct = await pool(list, 4, async (entry) => {
    try {
      const types = await getJson(typesUrl(entry.name));
      const pids: string[] = (types?.Variations?.Items ?? []).flatMap((v: any) =>
        [v.ProductID, v.Limited?.Enabled ? v.Limited.ProductID : null].filter(Boolean));
      const prices: Record<string, any> = {};
      await pool(pids, 4, async (pid) => { prices[pid] = await getJson(priceUrl(pid)).catch(() => null); });
      return parseTypes(entry, types, prices);
    } catch (e) {
      process.stderr.write(`hetzner: ${entry.name} skipped: ${(e as Error).message}\n`);
      return [];
    }
  });
  return perProduct.flat();
}
