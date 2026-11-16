// Concurrency cap for the two policy-apply paths, so they can never eat the
// request pool — or deadlock it.
//
// applyNetworkPolicy (api/sandboxes.ts) and pushEffectivePolicy (api/secrets.ts)
// are the only two callers in the tree that hold a TRANSACTION open across a
// host round trip: they take pg_advisory_xact_lock, enqueue a command, and then
// wait up to 15s inside the transaction for the host to run it. Every other long
// wait (snapshot/fork 180s) polls on the pool and releases between
// polls.
//
// Two things follow, and the second is fatal:
//
//   STARVATION. postgres.js moves a transaction's connection into `reserved` for
//   its whole life. Prod runs PT_DB_POOL_MAX=8, so eight concurrent applies own
//   the entire request pool for 15s — including the /internal/hosts endpoints the
//   applies are waiting on, which guarantees the full timeout.
//
//   DEADLOCK. enqueueHostCommand is called INSIDE the transaction without `tx`,
//   so it asks the same pool for a SECOND connection while the first is
//   reserved. Once every connection is held by a transaction that needs another
//   one to finish, nothing completes. statement_timeout cannot break it — no
//   statement is running — and max_lifetime cannot either, because postgres.js
//   skips lifetime expiry on a reserved connection. Reproduced against real
//   Postgres: pool 4, four concurrent applies, zero completed.
//
// The trigger is ordinary. armWhenRunning (secrets.ts) is fire-and-forget per
// sandbox with no cap: binding one org secret to eight booting sandboxes opens
// eight independent transactions the moment each box reaches `running`. It is
// invisible while the fleet is healthy — a real nftables apply is sub-100ms —
// and bites the moment one host stops draining host_commands: a roll, an agent
// restart, a saturated host. That turns ONE slow host into a fleet-wide
// control-plane stall.
//
// CAP 2, strictly below the pool, makes the deadlock unreachable: at most two
// connections can ever be held by these paths, so a second checkout always has
// somewhere to come from. It also bounds the starvation to a quarter of the pool.
//
// SHED, don't queue — the reasoning authSemaphore.ts already established for the
// auth path: a request that waits 40s for a slot is one whose client has given
// up, while still holding its connection. 409 is honest and immediately
// retryable, and the caller did nothing wrong.
//
// This wraps the ENTIRE entry point, not just the wait. The second checkout
// happens inside the transaction, so a gate around the inner part would not
// bound it.
//
// ONE SLOT PER ORG. The two slots were one counter for every org, so a single
// org could hold both: two of its applies against a host that has stopped
// draining host_commands sit out the 15 s wait, it sends the next two as they
// return, and every other org's /network, /egress-policy and secret pushes are
// shed with 409 the whole time.
// A cap of ONE per org (2026-11-15) shed the second of two concurrent applies
// in the same org, which the shared cap had admitted: on the lane, three
// concurrent secret binds in one org got a 503 policy_apply_failed (the bind
// rolled back) where before only a third concurrent apply could be shed. Shed,
// not queued (see above), so a per-org share of one is a regression for any org
// that binds or re-polices two sandboxes at once. Back to the shared cap until
// a fair queue exists; callers still pass the org, so a per-org share is one
// constant away.
const MAX_CONCURRENT = 2;
const MAX_PER_ORG = MAX_CONCURRENT;

let inFlight = 0;
let shed = 0;
const perOrg = new Map<string, number>();

export class PolicyApplyBusyError extends Error {
  readonly code = 'policy_apply_busy';
  constructor() {
    super('another policy apply is in progress — retry in a moment');
    this.name = 'PolicyApplyBusyError';
  }
}

/** Run fn holding one of the policy-apply slots for orgId, or throw PolicyApplyBusyError. */
export async function withPolicyApplySlot<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
  const mine = perOrg.get(orgId) ?? 0;
  if (inFlight >= MAX_CONCURRENT || mine >= MAX_PER_ORG) {
    shed++;
    throw new PolicyApplyBusyError();
  }
  inFlight++;
  perOrg.set(orgId, mine + 1);
  try {
    return await fn();
  } finally {
    // finally, not after the await: a throw inside fn must return the slot, or
    // the cap leaks down to zero and every later apply is shed for ever.
    inFlight--;
    const left = (perOrg.get(orgId) ?? 1) - 1;
    if (left > 0) perOrg.set(orgId, left); else perOrg.delete(orgId);
  }
}

/** For /metrics and tests. */
export function policyApplyCounters(): { inFlight: number; shed: number; max: number; maxPerOrg: number; orgs: number } {
  return { inFlight, shed, max: MAX_CONCURRENT, maxPerOrg: MAX_PER_ORG, orgs: perOrg.size };
}

export function __resetPolicyGateForTest(): void {
  inFlight = 0;
  shed = 0;
  perOrg.clear();
}
