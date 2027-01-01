// CREATE STORMS: how many creates of each org are under way in this process (burst vCPUs' storm gate,
// config.ts sandboxBurstStormed). Burst vCPUs are not given to a create that arrives in a storm: a burst VM
// restores more guest vCPUs per create, which costs the storm's own time to first exec when a hundred arrive at once.
//
// Two counts, the larger decides:
//   - the org's POST /v1/sandboxes requests in flight here, from arrival to answer (the create route's middleware,
//     api/sandboxes.ts): a waiting create is in flight until its sandbox runs;
//   - the org's creates that ARRIVED here in the last STORM_WINDOW_MS, answered or not: a create that does not wait
//     answers once its command is queued, tens of ms, while its sandbox is still booting, so a storm of those
//     would hardly overlap in requests. A storm of 100 arrives within ~0.5 s (Prod us-east c100, 2026-12-14).
//
// A loop that creates one sandbox and waits for it before the next stays at 1 in flight; it counts as a storm only
// past K arrivals in the window (8 in 2 s by default: creates under 250 ms apart). Memory only, never the database: an org's entry is dropped once nothing of it is in flight or in the
// window. Per process: a storm split over several control-plane processes is counted in each of them.

export const STORM_WINDOW_MS_DEFAULT = 2_000;
let stormWindowMs = STORM_WINDOW_MS_DEFAULT;
/** Arrival times kept per org: limits.sandbox_burst_storm_creates' maximum (config.ts), so every allowed K can be reached. */
const KEEP = 1000;
const ORGS_MAX = 10_000;

type OrgCreates = { inFlight: number; arrivals: number[] };
const orgs = new Map<string, OrgCreates>();

export type CreateRequest = { inFlight: number; recent: number; storm: number; end: () => void };
const NONE: CreateRequest = { inFlight: 0, recent: 0, storm: 0, end: () => {} };

function prune(o: OrgCreates, now: number): void {
  let drop = 0;
  while (drop < o.arrivals.length && now - o.arrivals[drop]! >= stormWindowMs) drop++;
  if (drop) o.arrivals.splice(0, drop);
}

/** Notes a create of `orgId` arriving now. inFlight: its create requests in flight here, this one included; recent:
 *  its creates that arrived here in the storm window, this one included; storm: the larger. Call end() when the
 *  request has answered (idempotent). */
export function noteCreateRequest(orgId: string | null | undefined, now = performance.now()): CreateRequest {
  if (!orgId) return NONE;
  let o = orgs.get(orgId);
  if (!o && orgs.size >= ORGS_MAX) {
    for (const [id, x] of orgs) { prune(x, now); if (!x.inFlight && !x.arrivals.length) orgs.delete(id); }
  }
  if (!o) { o = { inFlight: 0, arrivals: [] }; orgs.set(orgId, o); }
  prune(o, now);
  o.inFlight++;
  o.arrivals.push(now);
  if (o.arrivals.length > KEEP) o.arrivals.splice(0, o.arrivals.length - KEEP);
  const inFlight = o.inFlight, recent = o.arrivals.length;
  let ended = false;
  return {
    inFlight, recent, storm: Math.max(inFlight, recent),
    end: () => {
      if (ended) return;
      ended = true;
      const x = orgs.get(orgId);
      if (!x) return;
      x.inFlight = Math.max(0, x.inFlight - 1);
      prune(x, performance.now());
      if (!x.inFlight && !x.arrivals.length) orgs.delete(orgId);
    },
  };
}

export function __createRequestsInFlightForTest(orgId: string): number { return orgs.get(orgId)?.inFlight ?? 0; }
export function __createStormOrgsForTest(): number { return orgs.size; }
/** Tests shorten the window so a lone create after a storm need not wait 2 s. */
export function __setStormWindowMsForTest(ms: number | null): void { stormWindowMs = ms ?? STORM_WINDOW_MS_DEFAULT; }
/** Tests start a case with no arrivals of any org on record. */
export function __resetCreateStormForTest(): void { orgs.clear(); }
