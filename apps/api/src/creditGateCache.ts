// The credit gate's ADMIT cache for a create, clone or fork of an org with the
// setting spawnFewerRoundTrips (config.ts flags.spawn_fewer_round_trips; off by
// default). The gate itself, and every caller without the setting, stay in
// billingGate.ts, unchanged.
//
// No static runtime import: billingGate is loaded on the first query. The
// suspension and tombstone memos (orgSuspension.ts, orgTombstone.ts) call
// forgetCreditGate, and their importers, unit tests with partial module mocks
// among them, must not pull the gate's own dependencies in with them.
import type { GateBlockReason } from './billingGate';
import { importOnce } from './importOnce';

// ./billingGate, imported on the first gate read and once (importOnce.ts): every read of an org's gate asked import().
const billingGateModule = importOnce(() => import('./billingGate'));

// ── THE ADMIT CACHE (org setting spawnFewerRoundTrips; off by default) ─────────
//
// WHY. The gate is one database round trip, ~20 ms on prod (the CP in Amsterdam,
// the database in Frankfurt), and a create whose template is cached has nothing
// else to overlap it with: prod 2026-12-05 [create-timing] p_credit 20-24 ms on
// every such create. An org that creates steadily asks the same question many
// times a second and gets the same answer.
//
// WHAT IT KEEPS. Only an ADMIT that the lookup itself produced. A refusal is
// never kept (the next create asks again, so an org that pays is admitted at
// once), and neither is the fail-open null of a failed lookup.
//
// THE BOUND, END TO END. An answer is aged from the moment its query was SENT,
// never from when a request received it: gateAt() hands every caller that time
// (askedAt), and POST /v1/sandboxes reuses an early answer at its p_credit gate
// only while it is younger than CREDIT_GATE_REUSE_MS (= this bound) from there.
// So a create, clone or fork is admitted by a database answer at most
// CREDIT_GATE_CACHE_MS old, which is the same 2 s a create already reused its
// own early answer for. Once a kept admit is half that old, the next call that
// uses it also sends a fresh query in the background; a refusal from that query
// removes the admit at once. An org that runs out, is suspended (postpaid orgs
// included: for them suspension is the only refusal) or is deleted is therefore
// refused within CREDIT_GATE_CACHE_MS of the change on every control plane (each
// keeps its own), and at once on the one that wrote the suspension, tombstone or
// postpaid change: those writers call forgetCreditGate (orgSuspension.ts
// invalidateOrgSuspension, orgTombstone.ts invalidateOrgTombstone, admin.ts's
// postpaid route). forget leaves a marker, so an admit whose query was sent
// before it can never come back. The reaper's grace window covers the
// gate-then-debit race exactly as it does for any answer that old. An answer is
// applied only if no newer one has been: a slow admit never overwrites a newer
// refusal.
//
// Callers use it only for an org with the setting (spawnFewerRoundTripsEnabled,
// read once by the route) and call creditGateBlockReason, unchanged, for every
// other org.
export const CREDIT_GATE_CACHE_MS = 2_000;
const CREDIT_GATE_CACHE_MAX_ORGS = 10_000;

export function createCreditGateCache(
  ask: (orgId: string) => Promise<{ reason: GateBlockReason | null; looked: boolean }> = (orgId) => billingGateModule().then((g) => g.creditGateAnswer(orgId)),
  now: () => number = () => performance.now(),
  wall: () => number = () => Date.now(),
) {
  // Per org: when the newest APPLIED answer's query was sent (or forget ran), and whether it admitted.
  const last = new Map<string, { sentAt: number; admit: boolean; refreshing: boolean }>();
  const query = async (orgId: string): Promise<{ reason: GateBlockReason | null; sentAt: number }> => {
    const sentAt = now();
    let a: { reason: GateBlockReason | null; looked: boolean };
    try { a = await ask(orgId); }
    catch (e) { const cur = last.get(orgId); if (cur) cur.refreshing = false; throw e; }
    const cur = last.get(orgId);
    if (!cur || cur.sentAt <= sentAt) {
      if (last.size >= CREDIT_GATE_CACHE_MAX_ORGS && !cur) {
        for (const [k, v] of last) if (now() - v.sentAt >= CREDIT_GATE_CACHE_MS) last.delete(k);
      }
      // A failed lookup applies as "not an admit": nothing may be reused from it.
      last.set(orgId, { sentAt, admit: a.looked && a.reason === null, refreshing: false });
    } else if (cur) cur.refreshing = false;
    return { reason: a.reason, sentAt };
  };
  /** The answer, and the wall-clock time (ms) its query was sent. */
  async function gateAt(orgId: string): Promise<{ reason: GateBlockReason | null; askedAt: number }> {
    const cur = last.get(orgId);
    const age = cur ? now() - cur.sentAt : Infinity;
    if (cur?.admit && age < CREDIT_GATE_CACHE_MS) {
      if (age >= CREDIT_GATE_CACHE_MS / 2 && !cur.refreshing) {
        cur.refreshing = true;
        query(orgId).catch(() => {});
      }
      return { reason: null, askedAt: wall() - age };
    }
    const r = await query(orgId);
    return { reason: r.reason, askedAt: wall() - (now() - r.sentAt) };
  }
  return {
    gateAt,
    gate: async (orgId: string) => (await gateAt(orgId)).reason,
    // A marker, not a delete: an admit whose query was sent before this is never applied.
    forget: (orgId: string) => { last.set(orgId, { sentAt: now(), admit: false, refreshing: false }); },
    size: () => last.size,
  };
}
const creditGateCache = createCreditGateCache();
/** creditGateBlockReason for a create, clone or fork of an org with spawnFewerRoundTrips: see THE ADMIT CACHE above. */
export const creditGateCached = creditGateCache.gate;
/** creditGateCached, with the wall-clock time (ms) the answering query was sent: age a reuse from there. */
export const creditGateCachedAt = creditGateCache.gateAt;
/** This process just wrote something the gate reads for the org (a suspension, a tombstone, postpaid): drop its admit. */
export const forgetCreditGate = creditGateCache.forget;
