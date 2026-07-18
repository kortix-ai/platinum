// The public region THIS control plane serves. Multi-region CPs set PT_REGION
// (e.g. 'eu-west' / 'us-east'); unset ⇒ single-region, this CP manages ALL hosts.
// Also accept a legacy PT_LEADER_SCOPE='region:<x>' as the region source.
//
// This is a LEAF module (zero imports) so both leader.ts (which pulls in db/client)
// and regions.ts (which must stay DB-free / unit-testable) can read the same value
// without a shared transitive dependency on db/client.
export const PT_REGION =
  (process.env.PT_REGION
    ?? (process.env.PT_LEADER_SCOPE?.startsWith('region:') ? process.env.PT_LEADER_SCOPE.slice('region:'.length) : ''))
    .trim();
