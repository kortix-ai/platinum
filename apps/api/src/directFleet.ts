// THE FLEET'S ADDRESSES, AS THIS CONTROL PLANE SEES ITS HOSTS CONNECT (direct-listener-rules.sh).
//
// A host's direct listener exempts fleet addresses from its per-address connection cap (every
// tenant on a host egresses through the host's one address) and gives each its own bucket. The
// list must not be something a host, or anyone with a bootstrap token, can simply claim: a row's
// self-reported public_ip is that (a register with phase=installing writes any IPv4 under a new
// id). So it is the address each host's AUTHENTICATED heartbeat arrives from (clientIp, our own
// proxy's view of the peer; hostSelfGuard: a live key bound to that host id), recorded here, and
// listed only for hosts that are ready, draining or quarantined and were heard from in the last
// SEEN_FRESH_MS. A host reaching the control plane over a private network is seen at a private
// address, which is never listed: its tenants keep the per-address cap.
//
// The trust boundary is the same as scheduling's: a host's own key can move it to ready
// (POST /internal/hosts/:id/state), and a ready host is given sandboxes and reaches this list
// alike. Whoever holds a live host key, and so can take tenants' sandboxes, can also have its one
// observed address counted in the fleet's bucket instead of the per-address cap; nothing more.

import { sql } from 'drizzle-orm';
import { BlockList, isIPv4 } from 'node:net';
import { db } from './db/client';

export const SEEN_KEY_PREFIX = 'edge.direct.seen.';
export const SEEN_FRESH_MS = 15 * 60_000;
/** One write per host this often at most, while its address stays the same. */
const WRITE_EVERY_MS = 5 * 60_000;
const LISTED_STATES = ['ready', 'draining', 'quarantined'];

const NOT_PUBLIC = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]] as const) {
  NOT_PUBLIC.addSubnet(net, bits, 'ipv4');
}
/** A public, routable IPv4 address (an IPv4-mapped IPv6 one as its IPv4), or null. */
export function publicIPv4(ip: string, opts: { allowDocumentation?: boolean } = {}): string | null {
  const a = ip.trim().replace(/^::ffff:/i, '');
  if (!isIPv4(a)) return null;
  if (opts.allowDocumentation && /^(192\.0\.2|198\.51\.100|203\.0\.113)\./.test(a)) return a;
  return NOT_PUBLIC.check(a, 'ipv4') ? null : a;
}

const written = new Map<string, { ip: string; at: number }>();
export function __resetFleetForTest(): void { written.clear(); }

/** The host's authenticated heartbeat came from `ip` (api/hosts.ts). Never throws. */
export async function noteHostAddress(hostId: string, ip: string, opts: { now?: number; allowDocumentation?: boolean } = {}): Promise<void> {
  const now = opts.now ?? Date.now();
  const a = publicIPv4(ip, opts);
  if (!a) return;
  const w = written.get(hostId);
  if (w && w.ip === a && now - w.at < WRITE_EVERY_MS) return;
  written.set(hostId, { ip: a, at: now });
  try {
    await db.execute(sql`
      INSERT INTO region_state (key, value, updated_by, updated_at)
      VALUES (${SEEN_KEY_PREFIX + hostId}, ${JSON.stringify({ ip: a, at: new Date(now).toISOString() })}::jsonb, 'host-heartbeat', now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`);
  } catch (e) {
    written.delete(hostId);
    console.warn(`[direct-fleet] ${hostId}: address not recorded: ${(e as Error).message.slice(0, 120)}`);
  }
}

/** The addresses to exempt: listed hosts heard from lately, as seen (GET /internal/hosts/self/direct-fleet). */
export async function fleetAddresses(): Promise<string[]> {
  const r = await db.execute(sql`
    SELECT DISTINCT rs.value->>'ip' AS ip
      FROM hosts h
      JOIN region_state rs ON rs.key = ${SEEN_KEY_PREFIX}::text || h.id
     WHERE h.state IN (${sql.join(LISTED_STATES.map((s) => sql`${s}`), sql`, `)})
       AND rs.updated_at > now() - ${sql.raw(`interval '${SEEN_FRESH_MS} milliseconds'`)}`);
  const rows = (Array.isArray(r) ? r : (r as { rows?: any[] }).rows ?? []) as { ip: string | null }[];
  return [...new Set(rows.map((x) => x.ip ?? '').filter((ip) => isIPv4(ip)))].sort();
}
