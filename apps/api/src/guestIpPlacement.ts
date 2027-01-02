// Stateful re-placement must not land a sandbox where its guest IP is taken.
//
// A stop-snap resumes with the guest's RAM intact, and that RAM has the guest
// IP configured inside it — so a cross-host resume (drain, rebalance, a start
// whose host is draining, a bounce after a host refusal) CARRIES the address
// to the target. Every host allocates from the same low end of 10.42.0.0/16
// (allocIP's cursor starts at 10.42.1.1 on every host), so on 2026-09-16 the
// five prod hosts each held hundreds of addresses in 10.42.1–10.42.10 and a
// carried address collided with a hold or a live VM on the target most of the
// time: 41 user-facing failed starts in one hour, 26 of them immediately after
// a re-placement, some bouncing twice ("guest IP conflict" → next host → same
// refusal). The host's refusal is correct (a duplicate guest IP is the
// 2026-08-05 ARP-fight outage); what was wrong is that the CP picked the
// target blind.
//
// The database knows, per host, which addresses the CP believes are claimed:
// every non-deleted row with an internal_ip on that host, live or stopped. It
// over-approximates the host's view (a stopped row whose local memory image
// the evictor removed holds nothing on the host) — that is the safe direction:
// a host the query clears is one where no tracked sandbox can be holding the
// address, so the only remaining race is an in-flight allocation, which
// reclaimGuestIP still refuses and the next start bounces as before.
//
// Callers treat the result as a soft exclusion: if it would leave no target at
// all, they fall back to the unfiltered pick, because a bounce is still better
// than a 503 with no start at all.
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { sandboxes } from './db/schema';
import { schedule } from './scheduler';
import { poolPlacementOf } from './hostPools';

/**
 * Sandbox states whose row claims its guest IP on its host: everything the
 * host tracks live, plus 'stopped' (a stop-snap hold), plus 'archived' (its memory image carries the address), plus 'failed-start'
 * (the host keeps the jail and the address until the row is resolved).
 */
export const GUEST_IP_CLAIMING_STATES = [
  'running', 'starting', 'resuming', 'restoring', 'stopping', 'migrating', 'stopped', 'failed-start',
  // An archived box has no stop-meta on the host, but it unarchives and resumes
  // onto the address baked into its memory image: it claims that address exactly
  // like a stopped one. Leaving it out let allocIP and the relocation pick
  // re-issue those addresses (prod 2026-10: ~8% of starts refused).
  'archived',
] as const;

/**
 * Hosts on which `internalIp` is claimed by a non-deleted sandbox other than
 * `exceptSandboxId`. Empty when the sandbox has no address yet (a cold create
 * gets a fresh one on the target) — nothing to avoid.
 */
export async function hostsHoldingGuestIp(
  internalIp: string | null | undefined,
  exceptSandboxId: string,
): Promise<string[]> {
  if (!internalIp) return [];
  const rows = await db.execute(sql`
    SELECT DISTINCT host_id FROM ${sandboxes}
     WHERE internal_ip = ${internalIp}
       AND id <> ${exceptSandboxId}
       AND deleted_at IS NULL
       AND host_id IS NOT NULL
       AND state IN ${sql.raw(`(${GUEST_IP_CLAIMING_STATES.map((s) => `'${s}'`).join(',')})`)}
  `) as Array<{ host_id: string }>;
  return rows.map((r) => r.host_id);
}

/**
 * The first candidate (candidates are already ranked by the caller) that does
 * not hold the address; when every candidate holds it, the caller's own first
 * pick, so a fully-colliding fleet degrades to today's behaviour (a host
 * refusal and a bounce) instead of a stalled drain.
 */
export function pickTargetAvoidingGuestIp<T extends { id: string }>(
  candidates: readonly T[],
  holders: readonly string[],
): { target: T; avoided: boolean } | null {
  if (!candidates.length) return null;
  const clear = candidates.find((c) => !holders.includes(c.id));
  if (clear) return { target: clear, avoided: clear.id !== candidates[0].id };
  return { target: candidates[0], avoided: false };
}

/**
 * schedule() for a stateful cross-host resume: first with the holders of the
 * sandbox's guest IP excluded on top of the caller's own exclusions, then —
 * only if that finds no capacity — the caller's request as given.
 */
export async function scheduleAvoidingGuestIp(
  reqIn: Parameters<typeof schedule>[0],
  sbx: { id: string; internalIp?: string | null; hostId?: string | null; pool?: string | null; poolFallback?: string | null },
  tag: string,
  /** How a host is taken: booked (schedule), or only chosen (scheduler.ts chooseHost). */
  place: (req: Parameters<typeof schedule>[0]) => ReturnType<typeof schedule> = schedule,
): Promise<Awaited<ReturnType<typeof schedule>>> {
  // Every caller re-places an EXISTING sandbox, so it stays in that sandbox's
  // host pool (src/hostPools.ts) unless the caller already decided the pool.
  const req = reqIn.pool !== undefined ? reqIn : { ...reqIn, ...poolPlacementOf(sbx) };
  const holders = (await hostsHoldingGuestIp(sbx.internalIp, sbx.id)).filter((h) => h !== sbx.hostId);
  if (holders.length) {
    const sched = await place({ ...req, excludeHostIds: [...(req.excludeHostIds ?? []), ...holders] });
    if (sched) {
      console.log(`[${tag}] ${sbx.id}: guest IP ${sbx.internalIp} is claimed on ${holders.length} other host(s) — `
        + `placed on ${sched.hostId}, which does not hold it`);
      return sched;
    }
    console.warn(`[${tag}] ${sbx.id}: every host with capacity claims guest IP ${sbx.internalIp} — `
      + `placing blind; the target may refuse and the next start bounces`);
  }
  return place(req);
}
