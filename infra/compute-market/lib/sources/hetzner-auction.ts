// Hetzner Server Auction (https://www.hetzner.com/sb/).
//
// FEED: GET https://www.hetzner.com/_resources/app/data/app/live_data_sb.json
// (found with a HAR of the /sb page, 2026-11-03; cache-control max-age=60). The
// `live_data_sb_EUR.json` URL that older tools use returns 404 now.
//
// Fields this parser relies on, per element of `server[]`:
//   Id                              auction server id = Robot server market product_id
//   Hardware.CPU.Name               model; core count comes from cpu.ts
//   Hardware.CPU.CoreCount          SOCKET count (1 for an i7-7700), not cores
//   Hardware.RAM.Size               total GB (RealSize is per DIMM in MB)
//   Hardware.RAM.ecc                bool
//   Hardware.Storage.Details.{nvme,sata,hdd}  per-drive sizes in GB
//   Prices.monthly.EUR / setup.EUR  excl. VAT
//   Prices.fixed                    false = the price still drops (Timer.ReduceNextTimestamp)
//   IPPrices.monthly.EUR            primary IPv4, billed on top
//   Details.Datacenter.Name         e.g. FSN1-DC17
//   Details.OS                      ["Rescue system"] for every server: the order dist

import { getJson } from '../http';
import { lookupCpu } from '../cpu';
import type { Disk, Offer } from '../types';

export const AUCTION_URL = 'https://www.hetzner.com/_resources/app/data/app/live_data_sb.json';

const COUNTRY: Record<string, string> = { FSN: 'DE', NBG: 'DE', HEL: 'FI' };

export function parseAuction(feed: any): Offer[] {
  return (feed?.server ?? []).map((s: any): Offer => {
    const h = s.Hardware ?? {};
    const sockets = Math.max(1, Number(h.CPU?.CoreCount) || 1);
    const spec = lookupCpu(h.CPU?.Name ?? '');
    const det = h.Storage?.Details ?? {};
    const disks: Disk[] = [];
    for (const kind of ['nvme', 'sata', 'hdd'] as const) {
      const sizes: number[] = det[kind] ?? [];
      for (const gb of sizes) disks.push({ kind, gb: Number(gb), count: 1 });
    }
    const dc: string = s.Details?.Datacenter?.Name ?? '';
    const ip = Number(s.IPPrices?.monthly?.EUR ?? 0);
    const monthly = Number(s.Prices?.monthly?.EUR);
    const notes: string[] = [];
    if (!s.Prices?.fixed && s.Timer?.ReduceNextTimestamp)
      notes.push(`price drops next at ${new Date(s.Timer.ReduceNextTimestamp * 1000).toISOString()}`);
    if (!spec) notes.push(`CPU "${h.CPU?.Name}" not in cpu.ts: add it to score this offer`);
    return {
      source: 'hetzner-auction',
      id: String(s.Id),
      name: `auction #${s.Id}`,
      cpu: {
        model: h.CPU?.Name ?? 'unknown', sockets,
        cores: spec ? spec.cores * sockets : null,
        threads: spec ? spec.threads * sockets : null,
      },
      ramGb: Number(h.RAM?.Size) || 0,
      ecc: typeof h.RAM?.ecc === 'boolean' ? h.RAM.ecc : null,
      disks,
      priceMonthlyEur: monthly + ip,
      setupEur: Number(s.Prices?.setup?.EUR ?? 0),
      priceCurrency: 'EUR',
      priceMonthlyOriginal: monthly,
      fixedPrice: Boolean(s.Prices?.fixed),
      location: { dc, country: COUNTRY[dc.slice(0, 3)] ?? '?', geo: 'eu' },
      availability: 'now',
      orderable: true,
      url: `https://www.hetzner.com/sb/?search=${s.Id}`,
      order: { kind: 'hetzner-market', product_id: Number(s.Id), dist: (s.Details?.OS ?? ['Rescue system'])[0] },
      notes,
    };
  });
}

export async function fetchAuction(): Promise<Offer[]> {
  return parseAuction(await getJson(AUCTION_URL));
}
