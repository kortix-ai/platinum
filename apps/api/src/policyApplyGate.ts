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
// WAIT BRIEFLY, THEN SHED. A request waiting here holds no connection: the slot
// is taken before the transaction opens, so a waiter cannot add to the
// starvation or the deadlock above. What a long wait costs is the reasoning
// authSemaphore.ts established for the auth path: a request that waits 40s is
// one whose client has given up. A real apply is sub-second, though, so
// shedding the instant both slots are taken refused ordinary traffic: three
// concurrent POST /network calls (any orgs, one process) answered the third
// with 409 while the other two finished a few hundred ms later. So a request
// that finds the cap full waits, first come first served, up to WAIT_MS and
// at most MAX_WAITERS deep, and is shed with 409 only past that. A host that
// has stopped draining host_commands holds its slots for the full 15s, longer
// than WAIT_MS, so that case still sheds quickly rather than piling up.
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
// rolled back) where before only a third concurrent apply could be shed. A
// per-org share of one is a regression for any org that binds or re-polices two
// sandboxes at once, so the cap is shared again. The wait below is first come
// first served, so a per-org share is one constant away if it is needed.
import { requestPoolMax } from './db/poolSize';

const MAX_CONCURRENT = 2;
const MAX_PER_ORG = MAX_CONCURRENT;
// How long a request waits for a slot before it is shed, and how many may wait.
const WAIT_MS = 5_000;
const MAX_WAITERS = 32;

let inFlight = 0;
let shed = 0;
let waitMs = WAIT_MS;
const perOrg = new Map<string, number>();
// Waiters in arrival order. A released slot is handed to the first one whose
// org may take it, so a waiter is never overtaken by a later arrival.
const waiters: { orgId: string; admit: () => void }[] = [];

export class PolicyApplyBusyError extends Error {
  readonly code = 'policy_apply_busy';
  constructor() {
    super('another policy apply is in progress — retry in a moment');
    this.name = 'PolicyApplyBusyError';
  }
}

function admissible(orgId: string): boolean {
  return inFlight < MAX_CONCURRENT && (perOrg.get(orgId) ?? 0) < MAX_PER_ORG;
}

function take(orgId: string): void {
  inFlight++;
  perOrg.set(orgId, (perOrg.get(orgId) ?? 0) + 1);
}

function release(orgId: string): void {
  inFlight--;
  const left = (perOrg.get(orgId) ?? 1) - 1;
  if (left > 0) perOrg.set(orgId, left); else perOrg.delete(orgId);
  // Hand the freed capacity on, in arrival order. take() happens here, not in
  // the waiter, so nothing that arrives in between can claim it first.
  for (let i = 0; i < waiters.length && inFlight < MAX_CONCURRENT;) {
    const w = waiters[i]!;
    if (!admissible(w.orgId)) { i++; continue; }
    waiters.splice(i, 1);
    take(w.orgId);
    w.admit();
  }
}

/** Wait (bounded) for a slot for orgId; throw PolicyApplyBusyError past the bound. */
async function acquire(orgId: string): Promise<void> {
  // Only straight in when nobody is already waiting: a newcomer must not
  // overtake a waiter that release() has not reached yet.
  if (admissible(orgId) && !waiters.some((w) => admissible(w.orgId))) { take(orgId); return; }
  if (waiters.length >= MAX_WAITERS || waitMs <= 0) { shed++; throw new PolicyApplyBusyError(); }
  await new Promise<void>((resolve, reject) => {
    const w = {
      orgId,
      admit: () => { clearTimeout(timer); resolve(); },
    };
    const timer = setTimeout(() => {
      const i = waiters.indexOf(w);
      if (i < 0) return;   // already admitted
      waiters.splice(i, 1);
      shed++;
      reject(new PolicyApplyBusyError());
    }, waitMs);
    waiters.push(w);
  });
}

/**
 * Run fn holding one of the policy-apply slots for orgId. Waits up to WAIT_MS
 * for one when the cap is full; past that, throws PolicyApplyBusyError.
 */
export async function withPolicyApplySlot<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
  await acquire(orgId);
  try {
    return await fn();
  } finally {
    // finally, not after the await: a throw inside fn must return the slot, or
    // the cap leaks down to zero and every later apply is shed for ever.
    release(orgId);
  }
}

// ── EXIT MOVES: THEIR OWN SLOTS ──────────────────────────────────────────────
// A managed browser whose residential exit is outside its country moves to another
// (browsers/exitSession.ts), and the move is a pushEffectivePolicy: the same transaction
// held across a host round trip. Taking the slots above for it let a profile's fan-out,
// or one slow host, queue every other org's /network and secret pushes behind it, and
// shed them past the wait. So moves have their own: at most two per process, one per
// org, never one of the two above, and shed at once rather than queued (exitSession.ts
// tries a shed move again after a jittered wait). Both
// gates together must hold fewer transactions open across a host round trip than the
// request pool has connections, so a second checkout still has one to come from. The
// pool is the CLAMPED one (db/poolSize.ts requestPoolMax: db/client.ts can clamp it to
// as little as 2 against a small server), read per call: the moves get what is left
// below it after the two policy-apply slots, at most two, and none on a pool of 3 or
// less (a move is then shed, and its create fails closed). A move waits at most
// exitSession.ts PUSH_WAIT_MS for its host.
const MAX_EXIT_MOVES_PER_ORG = 1;
/** The exit-move slots this process has: two, or fewer on a small request pool. */
export function exitMoveCap(pool = requestPoolMax()): number {
  return Math.max(0, Math.min(2, pool - 1 - MAX_CONCURRENT));
}
let movesInFlight = 0;
let movesShed = 0;
const movesPerOrg = new Map<string, number>();

/** Run fn holding one of the exit-move slots for orgId, or throw PolicyApplyBusyError
 *  (pushEffectivePolicy reads that as shed). Never takes a policy-apply slot. */
export async function withExitMoveSlot<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
  const mine = movesPerOrg.get(orgId) ?? 0;
  if (movesInFlight >= exitMoveCap() || mine >= MAX_EXIT_MOVES_PER_ORG) {
    movesShed++;
    throw new PolicyApplyBusyError();
  }
  movesInFlight++;
  movesPerOrg.set(orgId, mine + 1);
  try {
    return await fn();
  } finally {
    movesInFlight--;
    const left = (movesPerOrg.get(orgId) ?? 1) - 1;
    if (left > 0) movesPerOrg.set(orgId, left); else movesPerOrg.delete(orgId);
  }
}

/** For tests. */
export function exitMoveCounters(): { inFlight: number; shed: number; max: number; maxPerOrg: number } {
  return { inFlight: movesInFlight, shed: movesShed, max: exitMoveCap(), maxPerOrg: MAX_EXIT_MOVES_PER_ORG };
}

/** For /metrics and tests. */
export function policyApplyCounters(): { inFlight: number; shed: number; max: number; maxPerOrg: number; orgs: number; waiting: number; waitMs: number } {
  return { inFlight, shed, max: MAX_CONCURRENT, maxPerOrg: MAX_PER_ORG, orgs: perOrg.size, waiting: waiters.length, waitMs: WAIT_MS };
}

export function __resetPolicyGateForTest(opts: { waitMs?: number } = {}): void {
  inFlight = 0;
  shed = 0;
  perOrg.clear();
  waiters.length = 0;
  waitMs = opts.waitMs ?? WAIT_MS;
  movesInFlight = 0;
  movesShed = 0;
  movesPerOrg.clear();
}
