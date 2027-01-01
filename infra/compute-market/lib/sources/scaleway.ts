// Scaleway Elastic Metal. Needs an API secret key (X-Auth-Token), read from
// SCW_SECRET_KEY. Elastic Metal is EU only (no US zone).
//
//   GET https://api.scaleway.com/baremetal/v1/zones/{zone}/offers?subscription_period={hourly|monthly}&page_size=100
//
// The API returns hourly offers unless subscription_period=monthly is passed.
// Fields this parser relies on, per offers[]:
//   id, name, stock (available | low | empty), enable, subscription_period
//   price_per_month / price_per_hour / fee   {units, nanos}, EUR, excl. VAT. fee = one-time (monthly offers: one month)
//   cpus[] {name, core_count, thread_count}  one entry per socket
//   memories[].capacity                      bytes, decimal: 384e9 for a 384 GiB host, so GB = capacity / 1e9
//   disks[] {type NVMe|SSD|SATA|HDD, capacity bytes}
//
// Live 2026-11-03: EM-I520E-NVME (EPYC 8434P, 384 GB, 2 × 3.84 TB NVMe) is
// €569.99/month + €569.99 fee on the monthly plan, or €1.562/h on the hourly one.

import { getJson } from '../http';
import type { Disk, Offer } from '../types';

// Every zone that lists Elastic Metal offers (GET /baremetal/v1/zones/<z>/offers,
// 2026-11-04). nl-ams-2 is the prod fleet's own zone: it was missing, so `deals`
// reported no stock there while node-7's EM-I620E was orderable.
export const SCW_ZONES = ['fr-par-1', 'fr-par-2', 'nl-ams-1', 'nl-ams-2', 'pl-waw-2', 'pl-waw-3'];
const COUNTRY: Record<string, string> = { fr: 'FR', nl: 'NL', pl: 'PL' };
const HOURS_PER_MONTH = 730;

const money = (m: any) => (m ? Number(m.units ?? 0) + Number(m.nanos ?? 0) / 1e9 : 0);

export function parseScaleway(zone: string, feed: any): Offer[] {
  return (feed?.offers ?? []).filter((o: any) => o.enable !== false).map((o: any): Offer => {
    const monthlyPlan = o.subscription_period === 'monthly';
    const monthly = monthlyPlan ? money(o.price_per_month) : money(o.price_per_hour) * HOURS_PER_MONTH;
    const cpus = o.cpus ?? [];
    const disks: Disk[] = (o.disks ?? []).map((d: any): Disk => ({
      // eMMC (type MMC, RISC-V lab offers) counts as no usable data disk.
      kind: d.type === 'NVMe' ? 'nvme' : d.type === 'SSD' || d.type === 'SATA' ? 'sata' : 'hdd',
      gb: Math.round(Number(d.capacity) / 1e9), count: 1,
    }));
    return {
      source: 'scaleway',
      id: `${o.name}:${monthlyPlan ? 'monthly' : 'hourly'}@${zone}`,
      name: o.name,
      cpu: {
        model: cpus[0]?.name ?? 'unknown', sockets: Math.max(1, cpus.length),
        cores: cpus.reduce((a: number, c: any) => a + (Number(c.core_count) || 0), 0) || null,
        threads: cpus.reduce((a: number, c: any) => a + (Number(c.thread_count) || 0), 0) || null,
      },
      ramGb: Math.round((o.memories ?? []).reduce((a: number, m: any) => a + Number(m.capacity || 0), 0) / 1e9),
      // Elastic Metal memories[] carries `is_ecc` on every current offer.
      ecc: (o.memories ?? []).length ? (o.memories ?? []).every((m: any) => m.is_ecc !== false) : null,
      disks,
      priceMonthlyEur: monthly,
      setupEur: money(o.fee),
      priceCurrency: 'EUR',
      priceMonthlyOriginal: monthly,
      fixedPrice: true,
      location: { dc: zone, country: COUNTRY[zone.slice(0, 2)] ?? '?', geo: 'eu' },
      availability: o.stock ?? 'unknown',
      orderable: o.stock === 'available' || o.stock === 'low',
      url: 'https://www.scaleway.com/en/elastic-metal/',
      order: { kind: 'scaleway', zone, offer_id: o.id, offer_name: o.name, subscription_period: o.subscription_period },
      notes: monthlyPlan ? [] : [`hourly plan: €${money(o.price_per_hour)}/h × ${HOURS_PER_MONTH} h`],
    };
  });
}

export async function fetchScaleway(secretKey: string): Promise<Offer[]> {
  const jobs = SCW_ZONES.flatMap(zone => (['hourly', 'monthly'] as const).map(period => ({ zone, period })));
  const res = await Promise.all(jobs.map(async ({ zone, period }) => {
    const feed = await getJson(
      `https://api.scaleway.com/baremetal/v1/zones/${zone}/offers?subscription_period=${period}&page_size=100`,
      { headers: { 'X-Auth-Token': secretKey } });
    return parseScaleway(zone, feed);
  }));
  return res.flat();
}
