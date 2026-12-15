// CREATE STORMS: how many POST /v1/sandboxes requests of each org are in flight in this process, counted from the
// request's arrival to its answer (the create route's middleware, api/sandboxes.ts). Burst vCPUs
// (config.ts sandboxBurstStormed) are not given to a create that arrives in a storm: a burst VM restores more guest
// vCPUs per create, which costs the storm's own time to first exec when a hundred arrive at once.
//
// A loop that creates one sandbox, waits for it, then creates the next is never a storm: each request has answered
// before the next arrives. Memory only, never the database: an org's entry exists while it has a request in flight.
// Per process: a storm split over several control-plane processes is counted in each of them.

const inFlight = new Map<string, number>();

export type CreateRequest = { inFlight: number; end: () => void };
const NONE: CreateRequest = { inFlight: 0, end: () => {} };

/** Notes a create request of `orgId` arriving now. inFlight: the org's create requests in flight here, this one
 *  included. Call end() when the request has answered (idempotent). */
export function noteCreateRequest(orgId: string | null | undefined): CreateRequest {
  if (!orgId) return NONE;
  const n = (inFlight.get(orgId) ?? 0) + 1;
  inFlight.set(orgId, n);
  let ended = false;
  return {
    inFlight: n,
    end: () => {
      if (ended) return;
      ended = true;
      const left = (inFlight.get(orgId) ?? 1) - 1;
      if (left > 0) inFlight.set(orgId, left); else inFlight.delete(orgId);
    },
  };
}

export function __createRequestsInFlightForTest(orgId: string): number { return inFlight.get(orgId) ?? 0; }
