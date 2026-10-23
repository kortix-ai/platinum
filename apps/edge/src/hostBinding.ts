// A ROUTE FROM THE EDGE'S OWN DATABASE MUST NAME A SANDBOX ON THIS HOST.
//
// A route is (sandbox → internal IP), and the edge dials that IP on its own
// bridge. Internal IPs are per host: each host-agent hands out guest addresses
// from 10.42.0.0/16 itself (IP_OFFSET/IP_SLICE_SIZE give EU prod hosts disjoint
// slices for NEW addresses, but a guest keeps its address when it is restored
// or moved to another host). On 2026-10-23, 4 of EU prod's 102 running and
// 321 of its 1,420 stopped sandboxes held an address from another host's slice.
// So "10.42.x.y" means a different VM on every host, and only the host the
// sandbox is placed on (`sandboxes.host_id`) can dial it.
//
// The control plane only ever sends a request to the sandbox's own host
// (sandboxProxy.ts: hosts.public_ip of sandboxes.host_id), and a CP route hint
// is signed for that host. The edge's database fallback had no such check: a
// request for a sandbox on host A sent to host B's :80 was resolved from
// Postgres and dialled on B — to nothing, or to whichever tenant B gave that
// address. Measured 2026-10-23 on EU prod: two other hosts' edges resolved a
// sandbox placed on .122 (`port-not-exposed` for its unexposed port 1, where
// a made-up id is `no-such-sandbox`). EU edges have no hint secret, so this
// fallback is how they route every request.
//
// The edge learns its id from EDGE_HOST_ID, written by render-edge-env.sh from
// the same sources the agent registers with (host.env HOST_ID, else the
// HOST_ID_FILE). A legacy edge env carries HOST_ID instead. With neither, the
// check cannot run, which the edge says at startup; it then routes as before.

export type HostCheckMode = 'off' | 'audit' | 'enforce';

/** EDGE_HOST_CHECK, the break-glass. Unset is enforce (when the id is known):
 *  the CP never routes a request to another host, so a mismatch is never a
 *  legitimate request. An unrecognised value is enforce, flagged. */
export function parseHostCheckMode(raw: string | undefined): { mode: HostCheckMode; ok: boolean } {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === '' || v === 'enforce') return { mode: 'enforce', ok: true };
  if (v === 'off' || v === 'audit') return { mode: v, ok: true };
  return { mode: 'enforce', ok: false };
}

/** This host's id: EDGE_HOST_ID, else the legacy HOST_ID. Null when unknown. */
export function resolveEdgeHostId(env: Record<string, string | undefined>): string | null {
  for (const k of ['EDGE_HOST_ID', 'HOST_ID'] as const) {
    const v = (env[k] ?? '').trim();
    if (v && v !== 'self' && /^[A-Za-z0-9_-]+$/.test(v)) return v;
  }
  return null;
}

/**
 * `here` when the row's host is this edge's host, `elsewhere` when it is not
 * (another host, or no host at all), `unknown` when this edge does not know
 * its own id. Host ids are ULIDs; compared case-insensitively, as the
 * sandboxes lookup compares ids.
 */
export function hostBindingOf(routeHostId: string | null | undefined, edgeHostId: string | null): 'here' | 'elsewhere' | 'unknown' {
  if (!edgeHostId) return 'unknown';
  return (routeHostId ?? '').toLowerCase() === edgeHostId.toLowerCase() ? 'here' : 'elsewhere';
}
