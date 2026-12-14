// Sandboxes prefer hosts (one org: limits.org_overrides[org].sandboxPreferHosts, sandboxPreferHostsMinCpu).
//
// WHY. A region can hold a host whose cores run CPU-bound work about twice as fast as the rest's: Prod us-east has
// a Ryzen 9 9950X3D (Zen 5) beside an EPYC 7452 (Zen 2). Sequential creates alternate between the two, so a
// CPU-bound job lands on the slow or the fast host by turn. Measured 2026-12-12..14 (three suites of a public
// sandbox benchmark, every task mapped to its host): SHA-256 per vCPU 1,690-1,960 MB/s on the 9950X3D against
// 760-840 MB/s on the EPYC, and an 8 vCPU clone + install + typecheck in 43 s against 73 s. An org whose large
// creates are CPU-bound can have them placed on the fast host first, while its 1 vCPU creates (the shape every
// create burst uses) keep the whole region.
//
// THE MODEL. The browsers' (browsers/preferHosts.ts): a preference, never a fence. The listed hosts become the
// create's preferHostIds, which scheduler.ts ranks first among the hosts it would place on anyway (after
// warm-snapshot and rootfs locality, before polling, queue depth and the free-room lottery) and filters nothing.
// A preferred host that is full, cordoned, draining, unhealthy or out of the create's region or pool is simply not
// a candidate, and the create lands where it would have. A create that succeeds without the setting succeeds with it.
//
// WHICH CREATES. A plain create (no browser, no runner, no Worker cell, no volume locality of its own) of
// sandboxPreferHostsMinCpu vCPUs or more. The threshold is 2 at the least (config.ts
// SANDBOX_PREFER_HOSTS_MIN_CPU_FLOOR), whatever is stored, so a 1 vCPU create never takes the preference: a burst of
// small creates on one host is what the burst-spread pick exists to avoid. A claim from the org's sandbox warm pool
// is not a placement and is unchanged. Unset or [] (the default): nothing changes, and the create path reads only
// the org's config entry.

import { sandboxPreferHostsFor } from './config';
import { preferListHostIds } from './browsers/preferHosts';

/**
 * Whether a create of `cpu` vCPUs by this org takes its preferred hosts (sandboxPreferHostsFor): the org has a
 * list and the create asks for at least its minimum. Synchronous: an org without a list pays one config read.
 */
export function sandboxPreferApplies(orgId: string | null | undefined, cpu: number): boolean {
  const rule = sandboxPreferHostsFor(orgId);
  return rule !== null && Number.isFinite(cpu) && cpu >= rule.minCpu;
}

/**
 * The hosts a plain create of `cpu` vCPUs by this org ranks first, as scheduler preferHostIds (listed ids, and
 * every host of a listed zone), or null for no preference: no list, a create under the org's minimum, or a list
 * that names no host.
 */
export async function sandboxPreferHostIds(orgId: string | null | undefined, cpu: number): Promise<string[] | null> {
  if (!sandboxPreferApplies(orgId, cpu)) return null;
  const ids = await preferListHostIds(sandboxPreferHostsFor(orgId)!.hosts);
  return ids.length ? ids : null;
}
