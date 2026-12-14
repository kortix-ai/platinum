// Sandboxes prefer hosts (one org: limits.org_overrides[org].sandboxPreferHosts, sandboxPreferHostsMinCpu).
//
// WHY. A region can hold a host whose cores run CPU-bound work about twice as fast as the rest's: Prod us-east has
// a Ryzen 9 9950X3D (Zen 5) beside an EPYC 7452 (Zen 2). Sequential creates alternate between the two, so a
// CPU-bound job lands on the slow or the fast host by turn. Measured 2026-12-12..14 (three suites of a public
// sandbox benchmark, every task mapped to its host): SHA-256 per vCPU median 1,760 MB/s on the 9950X3D against
// 778 on the EPYC (18 tasks each), and an 8 vCPU clone + install + typecheck in 42.9 s against 71.9 s (median).
// An org whose large creates are CPU-bound can have them placed on the fast host first, while its 1 vCPU creates
// (the shape every create burst uses) keep the whole region.
//
// THE MODEL. The browsers' (browsers/preferHosts.ts): a preference, never a fence. The listed hosts become the
// create's preferHostIds, which scheduler.ts ranks first among the hosts it would place on anyway (after
// warm-snapshot and rootfs locality, before polling, queue depth and the free-room lottery) and filters nothing.
// A preferred host that is full, cordoned, draining, unhealthy or out of the create's region or pool is simply not
// a candidate, and the create lands where it would have. A create that succeeds without the setting succeeds with it.
//
// WHICH CREATES. A create of the org's own (no browser, no runner VM, no Worker cell, no cross-org actor, no volume
// locality of its own) of sandboxPreferHostsMinCpu vCPUs or more: an API, SDK or compat create, and the org's own
// sandbox warm-pool fills of such a size (so claims find them there). The threshold is 2 at the least (config.ts
// SANDBOX_PREFER_HOSTS_MIN_CPU_FLOOR), whatever is stored, so by size alone a 1 vCPU create never takes the
// preference: a burst of small creates on one host is what the burst-spread pick exists to avoid. A claim from the org's sandbox warm pool
// is not a placement and is unchanged. Unset or [] (the default): nothing changes, and the create path reads only
// the org's config entry.
//
// LONE CREATES (sandboxPreferHostsLone, off unless set): a create of ANY size takes the preference too while it is
// lone, meaning no other create of the org is in flight in this control-plane process (scheduler.ts
// noteCreateArrival, the adaptive burst detector: arrived and its spawn transaction not ended). A benchmark's or a
// job's one-at-a-time creates are lone; a create that arrives while another of its org is in flight is in a burst
// and is decided exactly as without the setting (its minimum alone, then today's ranking and the burst-spread pick),
// so a burst sent at once does not pile onto the preferred host: its first create, which arrives alone, goes there
// (one per control-plane process it reaches). The window ends with the spawn transaction, not the answer, so a
// client that keeps a few creates going but rarely overlaps that window has most of its creates read as lone. The
// org's own creates of every kind count as arrivals (browser creates and both warm pools' fills): they can only make
// a create read as in a burst. With the setting, the org's sandbox warm-pool fills that are lone go there too.
// Why: on the same pair of hosts a 1 vCPU SQLite workload ran a third the time on the 9950X3D (median 909 vs 3,186
// ms) and a 1 vCPU rootfs small-file loop 4.6x the ops (1,122 vs 245 ops/s).
//
// WHAT IT DOES NOT DO. It never gives way on CPU load: every large create of the org goes to the listed hosts until
// one stops being a candidate (its room, or hostHealthGate's refuse lines). It is meant for an org whose large creates
// come one or a few at a time; an org that bursts large creates would crowd the preferred host. With
// sandboxPreferHostsLone, an org that creates one sandbox after another without overlap sends every one of them there
// too, until the host stops being a candidate.

import { sandboxPreferHostsFor } from './config';
import { preferListHostIds } from './browsers/preferHosts';

/**
 * Whether a create of `cpu` vCPUs by this org takes its preferred hosts (sandboxPreferHostsFor): the org has a
 * list and the create asks for at least its minimum, or the org takes lone creates (sandboxPreferHostsLone) and
 * this one is lone (`lone`: no other create of the org in flight, noteCreateArrival's !inBurst). A create in a
 * burst (`lone` false) is judged by its minimum alone, as without the setting. Synchronous: an org without a list
 * pays one config read.
 */
export function sandboxPreferApplies(orgId: string | null | undefined, cpu: number, lone = false): boolean {
  const rule = sandboxPreferHostsFor(orgId);
  if (rule === null || !Number.isFinite(cpu)) return false;
  return cpu >= rule.minCpu || (rule.lone && lone === true);
}

/**
 * The hosts a plain create of `cpu` vCPUs by this org ranks first, as scheduler preferHostIds (listed ids, and
 * every host of a listed zone), or null for no preference: no list, a create that does not take it
 * (sandboxPreferApplies), or a list that names no host.
 */
export async function sandboxPreferHostIds(orgId: string | null | undefined, cpu: number, lone = false): Promise<string[] | null> {
  if (!sandboxPreferApplies(orgId, cpu, lone)) return null;
  const ids = await preferListHostIds(sandboxPreferHostsFor(orgId)!.hosts);
  return ids.length ? ids : null;
}
