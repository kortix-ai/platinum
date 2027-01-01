// Runners: the mining-pool blocklist (mining-pools.txt): parsing, matching
// what a sample says a runner VM connected to, and the addresses to deny on
// its egress policy.
//
// The guard matches the egress a producer reports (abuseResponse.ts
// onEgressSample): each host's flow sampler, through egressFlows.ts, reports
// the destination addresses and ports of a runner VM's new connections, so
// a pool is matched by address or stratum port, never by name. Blocking does
// not need that: the controller adds poolDenyCidrs() to a runner VM's egress
// deny list when it creates it; the sampler still sees a denied attempt. Both
// are partial (a miner can dial an unlisted address or go through a proxy).
import { readFileSync } from 'node:fs';
import { lookup } from 'node:dns/promises';
import { join } from 'node:path';

export type Blocklist = { hosts: Set<string>; suffixes: string[]; ports: Set<number> };
export type Egress = { host?: string | null; ip?: string | null; port?: number | null };
export type EgressHit = { host: string | null; ip: string | null; port: number | null; match: 'host' | 'ip' | 'port' };

export function parseBlocklist(text: string): Blocklist {
  const out: Blocklist = { hosts: new Set(), suffixes: [], ports: new Set() };
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*/, '').trim().toLowerCase();
    if (!line) continue;
    const port = /^port\s+(\d{1,5})$/.exec(line);
    if (port) { out.ports.add(Number(port[1])); continue; }
    if (line.startsWith('*.')) out.suffixes.push(line.slice(2));
    else out.hosts.add(line.replace(/:\d+$/, ''));
  }
  return out;
}

let cached: Blocklist | null = null;
export const blocklist = (): Blocklist =>
  (cached ??= parseBlocklist(readFileSync(join(import.meta.dir, 'mining-pools.txt'), 'utf8')));

export function hostListed(host: string, list: Blocklist = blocklist()): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return list.hosts.has(h) || list.suffixes.some(s => h === s || h.endsWith(`.${s}`));
}

/**
 * Connections to the blocklist: a listed host, an address it resolved to
 * (`addrs`, from resolvePools), or a stratum port. Host and address hits are
 * conclusive; a port alone is only worth a look.
 */
export function egressHits(egress: readonly Egress[], addrs: ReadonlySet<string> = poolAddrs, list: Blocklist = blocklist()): EgressHit[] {
  const hits: EgressHit[] = [];
  for (const e of egress) {
    const base = { host: e.host ?? null, ip: e.ip ?? null, port: e.port ?? null };
    if (e.host && hostListed(e.host, list)) hits.push({ ...base, match: 'host' });
    else if (e.ip && addrs.has(e.ip)) hits.push({ ...base, match: 'ip' });
    else if (e.port && list.ports.has(e.port)) hits.push({ ...base, match: 'port' });
  }
  return hits;
}

// ─── firewall addresses ───────────────────────────────────────────────────

export type Resolver = (host: string) => Promise<string[]>;
let resolver: Resolver = async host => (await lookup(host, { all: true, family: 4 })).map(a => a.address);
/** Tests: resolve without DNS. */
export const setResolver = (r: Resolver) => { resolver = r; };

let poolAddrs = new Set<string>();
/** The IPv4 addresses the listed (non-wildcard) hosts resolved to last time. */
export const poolAddresses = (): ReadonlySet<string> => poolAddrs;
/** The pools' addresses as /32 CIDRs, for a runner VM's egress deny list. */
export const poolDenyCidrs = (): string[] => [...poolAddrs].map(a => (a.includes('/') ? a : `${a}/32`));
/** Tests: forget the resolved addresses and the parsed list. */
export const resetBlocklist = () => { poolAddrs = new Set(); cached = null; };

/** Resolve every listed host; a host that does not resolve is skipped. Returns how many addresses. */
export async function resolvePools(list: Blocklist = blocklist()): Promise<number> {
  const next = new Set<string>();
  await Promise.all([...list.hosts].map(async h => {
    try { for (const a of await resolver(h)) next.add(a); } catch { /* gone or flaky DNS: next refresh */ }
  }));
  // Keep the last good set rather than open the firewall on a DNS outage.
  if (next.size) poolAddrs = next;
  return poolAddrs.size;
}
