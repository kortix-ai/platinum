// Runners as compute: an org's runner VMs in its OTHER regions, for the
// runner caps (apiRunner.ts). Sandboxes are regional (db/ownership.ts): each
// region's database counts only the runners on its own hosts, so a cap
// counted there alone gave an org the whole cap again in every region it may
// use. The caps are the org's, so the count is too: this region's rows plus
// what each other region the org may use answers for its own
// (GET /v1/runners/live, api/runnerCaches.ts), asked with the caller's own
// credential, the way a list asks with ?regions=all (regionFanout.ts).
//
// Only an org granted another region is asked about (orgMayUseRegion): one
// that is not cannot have runners there, and never pays the round trip. A
// region that does not answer is reported, and the create is refused rather
// than counted as empty (apiRunner.ts planRunner): a cap that cannot be
// counted is not applied as if it held.

import type { Context } from 'hono';
import { orgMayUseRegion } from '../config';
import { fanOut, fanoutPossible, siblingRegions } from '../regionFanout';

/** The route each region answers its own live runner counts on. */
export const RUNNER_LIVE_PATH = '/v1/runners/live';

/** Live runner VMs of an org: its API runners, and those plus its GitHub runner VMs. */
export type RunnerCounts = { api: number; all: number };
/** The org's other regions' runner counts, summed, and the regions that did not answer. */
export type PeerCounts = { counts: RunnerCounts; unavailable: string[] };

export const NO_PEERS: PeerCounts = { counts: { api: 0, all: 0 }, unavailable: [] };

/**
 * The other regions an org's runners can be in: every sibling region it may
 * use, when this deployment routes between regions at all. A request that is
 * itself a fan-out does not ask again, but a create forwarded from another
 * region does (it is the create; that region did not count).
 */
export function runnerPeerRegions(orgId: string): string[] {
  if (process.env.PT_REGIONAL_API !== '1' || !fanoutPossible()) return [];
  return siblingRegions().filter((r) => orgMayUseRegion(orgId, r));
}

const count = (v: unknown): number | null => (Number.isSafeInteger(v) && (v as number) >= 0 ? v as number : null);

/** Ask each of the org's other regions for its live runner counts. */
export async function peerRunnerCounts(c: Context, orgId: string, regions = runnerPeerRegions(orgId)): Promise<PeerCounts> {
  if (!regions.length) return NO_PEERS;
  const replies = await fanOut(c, (body: any) => {
    const api = count(body?.api_runners), all = count(body?.runners);
    if (api === null || all === null) throw new Error('invalid runner counts');
    return [{ api, all }];
  }, regions, { path: RUNNER_LIVE_PATH });
  const out: PeerCounts = { counts: { api: 0, all: 0 }, unavailable: [] };
  for (const r of replies) {
    const n = r.ok ? r.rows[0] as RunnerCounts | undefined : undefined;
    if (!n) { out.unavailable.push(r.region); continue; }
    out.counts.api += n.api;
    out.counts.all += n.all;
  }
  return out;
}
