// Exit quality: a managed residential exit announced from a hosting, datacenter or proxy network is not a consumer
// line, and sites that score the address refuse it. Measured on Dev, 2026-12-07 (IPRoyal US pool, 111 distinct
// exits looked up through ipinfo.io): 10 came from such networks (AS21743 7, AS62816, AS219329, AS20055 one each),
// and Target's API answered 435 on 3 of 3 of those against 1 of 14 consumer-ISP exits.
//
// Where the filter is on (browsers.exit_hosting_filter, per org browserExitFilter; exitHostingFilterEnabled), the
// lookup every exit check already makes (its `org`, "AS62816 OCTOPUS WEB SOLUTION INC", geo.ts parseLookup) is
// matched against an offline list, with no request of its own:
//   - the create's exit check (proxy.ts managedExit) takes another exit within its own tries and deadline, and
//     keeps the last one, logged, once those are spent: a create never fails for it;
//   - the create's exit race (exitRace.ts) holds such an exit back and takes it only when nothing else answered;
//   - first-page block recovery's switches (blockRecovery.ts switchRefusal) pass it over.
//
// The list: the vendored hosting ASNs (data/hostingAsns.ts: brianhama/bad-asn-list, MIT, refreshed by
// scripts/refresh-hosting-asns.ts) and SEED_HOSTING_ASNS below, from our own measurements, which the vendored list
// does not have. A consumer ISP is never added here: the small telcos seen in the same pool (Twin Lakes Telephone
// AS19331, North State Telephone AS22709, BrightRidge AS22987, Starry AS27611, NetSpeed AS395748) are consumer lines.

import { LISTED_HOSTING_ASNS } from '../data/hostingAsns';

/** Networks our own exit lookups found handing out residential exits that are not consumer lines (Dev, 2026-12-07). */
export const SEED_HOSTING_ASNS: ReadonlyArray<{ asn: number; name: string }> = [
  { asn: 21743, name: 'Atlas Networks Corporation' },
  { asn: 62816, name: 'OCTOPUS WEB SOLUTION INC' },
  { asn: 219329, name: 'FLASH EDGE INFORMATION TECHNOLOGY LLC' },
  { asn: 20055, name: 'Wholesail Networks LLC' },
];

const HOSTING = new Set<number>([...LISTED_HOSTING_ASNS, ...SEED_HOSTING_ASNS.map((s) => s.asn)]);

/** Whether an exit's AS number is a hosting, datacenter or proxy network's. An exit whose lookup named no AS
 *  number is never judged one. Pure. */
export function hostingAsn(asn: number | null | undefined): boolean {
  return typeof asn === 'number' && HOSTING.has(asn);
}

/** Why an exit is not a consumer line (for a log line and a race's `seen`), or null. Pure. */
export function hostingReason(asn: number | null | undefined): string | null {
  return hostingAsn(asn) ? `AS${asn} is a hosting or proxy network, not a consumer line` : null;
}
