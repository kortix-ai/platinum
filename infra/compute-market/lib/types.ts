// One normalized bare-metal offer, whatever the vendor. Every source parser
// returns Offer[]; search filters them and score.ts ranks them.

export type Source = 'hetzner-auction' | 'hetzner' | 'ovh-eu' | 'ovh-us' | 'scaleway';
export const SOURCES: Source[] = ['hetzner-auction', 'hetzner', 'ovh-eu', 'ovh-us', 'scaleway'];

// eu / us: the Platinum regions a host can serve (eu-west, us-east).
export type Geo = 'eu' | 'us' | 'other';

export type DiskKind = 'nvme' | 'sata' | 'hdd';
export type Disk = { kind: DiskKind; gb: number; count: number };

export type Offer = {
  source: Source;
  id: string;                 // vendor id: auction server id, product id, OVH fqn, Scaleway offer id
  name: string;               // human name: "AX162-1", "ADVANCE-5", "EM-I520E-NVME", "auction #3105640"
  cpu: {
    model: string;
    sockets: number;
    cores: number | null;     // physical cores, all sockets. null = unknown model (offer is not scored)
    threads: number | null;
  };
  ramGb: number;
  ecc: boolean | null;        // null = vendor does not say
  disks: Disk[];
  priceMonthlyEur: number;    // excl. VAT, incl. one primary IPv4 where the vendor bills it separately
  setupEur: number;           // one-time fee, excl. VAT
  priceCurrency: 'EUR' | 'USD';
  priceMonthlyOriginal: number;
  fixedPrice: boolean;        // false = auction price that still drops
  location: { dc: string; country: string; geo: Geo };
  availability: string;       // vendor stock word: "now", "1H-low", "72H", "low", "available", "unknown"
  orderable: boolean;         // false = vendor says out of stock / unavailable
  url: string;                // where a human sees it
  order: Record<string, string | number | boolean>; // what order.ts needs to build the request
  notes: string[];
};

export const sumDisk = (o: Offer, kinds: DiskKind[]) =>
  o.disks.filter(d => kinds.includes(d.kind)).reduce((a, d) => a + d.gb * d.count, 0);
