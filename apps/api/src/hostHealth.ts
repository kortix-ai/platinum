// CP->host reachability probe. Closes the blind spot that let a network-
// partitioned host keep receiving sandboxes: a host's heartbeat proves host->CP
// works, but exec/files travel CP->host:18048 (the vsock-rpc proxy). A host can
// be `ready` + heartbeating while the CP cannot reach it — sandboxes placed
// there have dead exec/files (the waw-3 partition, 2026-06-02). So every cycle
// the (leader) CP probes the exact proxy path and records hosts.metadata
// .proxy_reachable; the scheduler/status exclude hosts where it is false. Self-
// healing: when the path recovers, the next probe flips it back and the host
// returns to the pool — no manual cordon/uncordon.

import { db } from './db/client';
import { hosts } from './db/schema';
import { sql } from 'drizzle-orm';
import { probeHostProxy, lastHostProbeError } from './invmAgent';
import { recordHostEvent } from './hostEvents';
import { isKnownDatacenter, myDatacenters } from './regions';

// Warn ONCE per unmapped datacenter: a host whose region isn't in the public
// region registry (src/regions.ts) is invisible to public-region placement.
// Flags a newly-added DC that someone forgot to map, loudly, in the CP log.
const _warnedUnmappedDcs = new Set<string>();

const PROBE_INTERVAL_MS = 30_000;
let started = false;

export function startHostReachabilityProbe(): void {
  if (started) return;
  started = true;
  console.log('[host-health] CP->host:18048 reachability probe starting (every 30s)');
  (async () => {
    while (true) {
      try { await probeAllHosts(); } catch (e: any) { console.warn(`[host-health] probe cycle err: ${e?.message ?? e}`); }
      await Bun.sleep(PROBE_INTERVAL_MS);
    }
  })();
}

async function probeAllHosts(): Promise<void> {
  // Region scope: a regional CP probes only ITS region's hosts. probeHostProxy
  // dials the host's internal_ip (region-local, private-network) — a US CP probing
  // an EU host would mark it proxy_reachable=false and the scheduler would drop
  // the whole remote region. null = single-region CP → probe all (no-op today).
  const dcs = myDatacenters();
  const rows = (await db.execute(sql`
    SELECT id, public_ip, internal_ip, region, COALESCE(proxy_reachable, true) AS prev
      FROM ${hosts}
     WHERE state <> 'gone'
       AND ${dcs ? sql`region = ANY(ARRAY[${sql.join(dcs.map((d) => sql`${d}`), sql`, `)}]::text[])` : sql`true`}
  `)) as Array<{ id: string; public_ip: string; internal_ip: string | null; region: string; prev: boolean }>;

  for (const h of rows) {
    if (h.region && !isKnownDatacenter(h.region) && !_warnedUnmappedDcs.has(h.region)) {
      _warnedUnmappedDcs.add(h.region);
      console.warn(`[regions] datacenter '${h.region}' (host ${h.id}) is not mapped to any public region in src/regions.ts — public-region placement will SKIP it. Add it to a region's datacenters.`);
    }
  }

  await Promise.all(rows.map(async (h) => {
    if (!h.public_ip) return;
    const reachable = await probeHostProxy(h.public_ip, 4000, h.internal_ip);
    // Dedicated CP-owned columns — never touched by the heartbeat's metadata write.
    await db.execute(sql`
      UPDATE ${hosts} SET proxy_reachable = ${reachable}, proxy_checked_at = now() WHERE id = ${h.id}
    `).catch((e: any) => console.warn(`[host-health] update ${h.id}: ${e?.message ?? e}`));
    // Loud on transition so an operator sees the partition (and its recovery).
    if (h.prev !== reachable) {
      recordHostEvent({
        hostId: h.id,
        kind: reachable ? 'proxy_reachable' : 'proxy_unreachable',
        severity: reachable ? 'info' : 'error',
        message: reachable
          ? 'CP->host:18048 reachable again — host returns to scheduling'
          // FAA: include the probe failure reason so a silent exclusion explains
          // itself (e.g. "self-signed certificate" = the host's :18048 cert isn't
          // CA:TRUE / not in the CP's trust bundle) instead of a generic message.
          : `CP cannot reach host vsock-rpc proxy (:18048) — excluded from scheduling (exec/files would fail)${lastHostProbeError.get(h.public_ip) ? ` — ${lastHostProbeError.get(h.public_ip)}` : ''}`,
      });
    }
  }));
}
