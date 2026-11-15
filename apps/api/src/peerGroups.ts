// Peer groups — which sandboxes on a host the control plane authorises to talk
// to each other on the guest bridge. See infra/celld/PEERING.md.
//
// This is the CP half of the l2iso peer allowlist. The datapath drops every
// pt-* -> pt-* frame; the ONLY thing that lifts that drop for a pair is an
// element the host-agent installs from a group computed HERE. So this file is
// the entire membership policy, and it is deliberately the narrowest one that
// makes a cross-microVM celld ensemble possible:
//
//     same org  ·  same worker  ·  runtime = 'cell'  ·  state running or stopping  ·  same host
//
// Nothing else. There is no "same template", no opt-in flag, and no cross-host
// case: a group only ever authorises traffic that stays on one bridge, because
// that is the only traffic the bridge drop is blocking.
//
// SAME WORKER because a celld fleet is a bucket root, and a Worker is a folder:
// the org root (worker NULL) or workers/<name> under it. Nodes find each other
// in their own root's fleet/ and nowhere else, so two cells of one org serving
// different Workers can never form an ensemble — peering them authorised
// traffic with no purpose. Worse, it misled the host's stop: cell_stop.go hands
// off when the cell has a peer, and a handoff with no fleet peer to take it
// sits out celld's 15 s no-progress window on every stop instead of the 0.24 s
// preserve.
//
// The wire carries SANDBOX IDS, never TAP names or IPs. The agent resolves
// those from its own vms map, so a stale or wrong answer from here can never
// name an interface the agent has not itself bound anti-spoof to. That keeps
// the CP's job to "who may peer" and the agent's to "what that means in nft".
// No top-level db/drizzle import ON PURPOSE. buildPeerGroups below is the whole
// membership policy and it is a pure function; keeping this module importable
// without a database is what lets that policy be tested directly, the same way
// runtimes.ts stays dependency-free. The one query lives behind a dynamic
// import inside refresh(), which is the same shape hosts.ts already uses for
// recordHostEvent.

// Members per group. celld's log tier is write-ALL / ack-ALL (no quorum), so
// every extra member is another chance to be slow — more peers is strictly
// worse for the thing peering exists to provide. A realistic ensemble is 2-3;
// 8 is headroom, and it also bounds the nft element count, which grows n^2:
// 8 members = 56 ordered pairs per layer, 32 groups = 1792 elements worst case.
export const PEER_GROUP_MAX_MEMBERS = 8;
// A host's groups are bounded by what they COST the agent, not by a count.
// The agent drops whole groups past maxPeerElemsPerHost = 8192 elements, a
// group of n costing 2·n·(n−1) (l2iso.go peerElemCost); the CP spends at most
// half of that, so a stale or mis-resolved beat never reaches the agent's
// ceiling. A flat 32 groups meant the 33rd multi-cell Worker on a host lost
// its peering (bucket acks, ~5 → ~165 ms), and every Worker's first cell goes
// to the roomiest cell host, so that host reached it first. With the budget:
// 512 two-cell Workers (4 each), or 36 at the 8-member cap (112 each).
export const PEER_GROUP_ELEMENT_BUDGET = 4096;
// And a count, to bound the heartbeat answer that carries them.
export const PEER_GROUP_MAX_GROUPS  = 512;
/** What one group of n members costs the agent (l2iso.go peerElemCost). */
export const peerElemCost = (n: number) => 2 * n * (n - 1);

// How long one fleet-wide read is reused. Staleness here can only delay a
// GRANT, never a revocation: the agent deletes a TAP's peer elements inline in
// releaseTapBindings when the sandbox goes away, and re-reconciles every 60s.
export const PEER_GROUP_CACHE_MS = 10_000;

export interface PeerGroupWire {
  id: string;          // the fleet: org id, + /workers/<name> for a Worker's cells — opaque to the agent, used only in its logs
  sandboxes: string[];
}

export interface PeerMemberRow { id: string; orgId: string | null; worker?: string | null }

/**
 * The fleet a cell's celld joins — its bucket root, which is what the host
 * gives it (cellWorkerBucket in the host-agent). Worker names are [a-z0-9-] and
 * org ids carry no '/', so two different fleets can never share a key.
 */
export function peerFleetKey(orgId: string, worker: string | null | undefined): string {
  return worker ? `${orgId}/workers/${worker}` : orgId;
}

// buildPeerGroups is the whole policy, as a pure function so it can be tested
// without a database.
//
// Sorting is not cosmetic. Truncation at PEER_GROUP_MAX_MEMBERS must pick the
// SAME members every beat: an unstable order would hand the agent a different
// membership every 5s, and each change rewrites nft elements — a peering that
// churns is worse than one that never forms, because celld reacts to a peer
// disappearing by reconfiguring its ensemble.
export function buildPeerGroups(rows: ReadonlyArray<PeerMemberRow>): PeerGroupWire[] {
  const byFleet = new Map<string, string[]>();
  for (const r of rows) {
    if (!r?.id || !r?.orgId) continue;
    const key = peerFleetKey(r.orgId, r.worker);
    const cur = byFleet.get(key);
    if (cur) cur.push(r.id);
    else byFleet.set(key, [r.id]);
  }
  const out: PeerGroupWire[] = [];
  for (const [fleet, ids] of byFleet) {
    const members = Array.from(new Set(ids)).sort();
    // A group of one authorises nothing — the agent's DesiredPeerElems drops it
    // anyway (no self-pairs). Don't put it on the wire and don't spend one of
    // the group slots on it.
    if (members.length < 2) continue;
    out.push({ id: fleet, sandboxes: members.slice(0, PEER_GROUP_MAX_MEMBERS) });
  }
  const byId = (a: PeerGroupWire, b: PeerGroupWire) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  out.sort(byId);
  const total = out.reduce((n, g) => n + peerElemCost(g.sandboxes.length), 0);
  if (out.length <= PEER_GROUP_MAX_GROUPS && total <= PEER_GROUP_ELEMENT_BUDGET) return out;
  // Over the cap, groups are taken ROUND-ROBIN ACROSS ORGS (each org's own in
  // id order), not the first N by id. By id alone, an org whose id sorts early
  // could fill a host's cap with two-cell Workers and push every later org's
  // fleet off the wire, onto bucket acks (2026-11-15 abuse audit). Still a pure
  // function of the input, so the same groups win every beat.
  const byOrg = new Map<string, PeerGroupWire[]>();
  for (const g of out) {
    const org = g.id.split('/')[0];   // peerFleetKey: an org id never contains '/'
    const cur = byOrg.get(org);
    if (cur) cur.push(g);
    else byOrg.set(org, [g]);
  }
  const lists = [...byOrg.values()];
  const picked: PeerGroupWire[] = [];
  let spent = 0;
  for (let round = 0; picked.length < PEER_GROUP_MAX_GROUPS; round++) {
    let any = false;
    for (const l of lists) {
      if (round >= l.length) continue;
      any = true;
      const g = l[round];
      const cost = peerElemCost(g.sandboxes.length);
      if (spent + cost > PEER_GROUP_ELEMENT_BUDGET) continue;   // too big for what is left; a smaller one may fit
      picked.push(g);
      spent += cost;
      if (picked.length === PEER_GROUP_MAX_GROUPS) break;
    }
    if (!any) break;
  }
  return picked.sort(byId);
}

// One read for the WHOLE fleet, not one per host. The heartbeat runs every 5s
// per host, and the precedent next door (warmCandidates in api/hosts.ts) is
// that an uncached per-beat query became 52% of all DB time. This one is
// fleet-wide and cached, so its cost is a single filtered read every 10s no
// matter how many hosts beat — and on a fleet with no cell sandboxes at all,
// which is every fleet today, it returns zero rows.
let cache: { at: number; byHost: Map<string, PeerGroupWire[]> } | null = null;

export function resetPeerGroupCache(): void { cache = null; }

async function refresh(): Promise<Map<string, PeerGroupWire[]>> {
  const [{ sql }, { db }, { sandboxes }] = await Promise.all([
    import('drizzle-orm'), import('./db/client'), import('./db/schema'),
  ]);
  const rows = (await db.execute(sql`
    SELECT id, host_id, org_id, worker
      FROM ${sandboxes}
     WHERE deleted_at IS NULL
       -- 'stopping' too: a stopping cell's celld is alive and HANDING OFF to
       -- its peers until the host reports it stopped (which drops this cache,
       -- api/hosts.ts). With 'running' alone, the heartbeat that delivered the
       -- stop could carry a group without it, and the agent withdrew its
       -- peering as the handoff began: celld then sat out its 15 s
       -- no-progress window (Dev 2026-11-15: "+0/-4 pairs" in the same second
       -- as op=sandbox.stop, "handoff stop finished in 15.503s", the Worker's
       -- objects unwritable 11.5 s).
       AND state IN ('running', 'stopping')
       AND runtime = 'cell'
       AND host_id IS NOT NULL
     LIMIT 5000
  `)) as any[];
  const perHost = new Map<string, PeerMemberRow[]>();
  for (const r of rows) {
    const h = r.host_id as string;
    const m = { id: r.id as string, orgId: (r.org_id ?? null) as string | null, worker: (r.worker ?? null) as string | null };
    const cur = perHost.get(h);
    if (cur) cur.push(m);
    else perHost.set(h, [m]);
  }
  const byHost = new Map<string, PeerGroupWire[]>();
  for (const [h, members] of perHost) {
    const groups = buildPeerGroups(members);
    if (groups.length) byHost.set(h, groups);
  }
  return byHost;
}

export async function peerGroupsForHost(hostId: string): Promise<PeerGroupWire[]> {
  if (!cache || Date.now() - cache.at >= PEER_GROUP_CACHE_MS) {
    try {
      cache = { at: Date.now(), byHost: await refresh() };
    } catch (e: any) {
      // Fail CLOSED, and say so out loud. An empty answer withdraws every peer
      // element on the next agent tick, which costs an org its ensemble until
      // the read recovers. That is the correct direction for an allowlist: the
      // alternative is holding a hole open on a CP that cannot see the fleet.
      console.warn(`[peer-groups] read failed, sending no groups (peering withdraws): ${e?.message ?? e}`);
      return [];
    }
  }
  return cache.byHost.get(hostId) ?? [];
}
