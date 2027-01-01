// The "update available" badge must flag a host only when there is genuinely
// something to roll.
//
// It has now been wrong in BOTH directions, which is why the rule is pinned here:
//
//   v1 — majority vote of fleet agent versions, called "newest". Inverts the
//        moment stale hosts outnumber fresh ones: on 2026-08-05, two hosts 11
//        commits behind outvoted the one host actually on main, so the ONLY
//        up-to-date machine was the one flagged and the two that needed rolling
//        looked fine.
//   v2 — exact match against PT_SOURCE_VERSION, the CP's deployed sha. Correct
//        in principle, but that sha bumps on EVERY CP deploy including commits
//        touching no host code — so the entire fleet reads stale the instant a
//        CP-only fix ships. Live example the same day: CP on d53d1a1, hosts on
//        4bfea43, and `git diff 4bfea43..d53d1a1 -- hosts/ apps/edge/` is EMPTY.
//
//   v3 (this) — a SET: [last host-touching commit .. HEAD], published by
//        deploy-bundle.sh as PT_HOST_SOURCE_VERSIONS. Every commit after the last
//        host-touching one produces byte-identical host binaries, so matching any
//        of them means there is nothing to roll.
//
// A badge that cries wolf is the same disease as an alert that fires on healthy
// behaviour: it trains people to ignore it, and then the real one is missed too.

import { describe, test, expect } from 'bun:test';

// The decision, verbatim from HostCard in apps/web/app/admin/admin-app.tsx.
function isBehind(agentVersion: string | null, currentSet: string[], newest: string): boolean {
  const set = Array.isArray(currentSet) ? currentSet : [];
  return !!agentVersion && (
    set.length ? !set.includes(agentVersion.replace(/^git:/, '')) && !set.includes(agentVersion)
               : !!newest && agentVersion !== newest);
}

// The real values from prod, 2026-08-06.
const SET = ['4bfea43ee524', 'd53d1a1c8806'];   // last host-touching commit .. HEAD
const HOSTS_RUN = 'git:4bfea43ee524';
const CP_SOURCE = 'git:d53d1a1c8806';

describe('the badge', () => {
  test('THE CASE: a CP-only deploy does NOT flag the fleet', () => {
    // Hosts on the last host-touching commit; CP two commits ahead with no host
    // changes. Nothing to roll — the badge must stay silent.
    expect(isBehind(HOSTS_RUN, SET, CP_SOURCE)).toBe(false);
  });

  test('a host on the very newest sha is current too', () => {
    expect(isBehind(CP_SOURCE, SET, CP_SOURCE)).toBe(false);
  });

  test('a genuinely stale host IS flagged', () => {
    // 6e648aee was 11 commits behind — the host that actually needed rolling.
    expect(isBehind('git:6e648aeefb49', SET, CP_SOURCE)).toBe(true);
  });

  test('bare shas match as well as git:-prefixed ones', () => {
    // hosts.agent_version carries the `git:` prefix; the published set does not.
    expect(isBehind('4bfea43ee524', SET, CP_SOURCE)).toBe(false);
    expect(isBehind('git:4bfea43ee524', SET, CP_SOURCE)).toBe(false);
  });

  test('falls back to a single-version compare when the CP publishes no set', () => {
    // An older CP that predates PT_HOST_SOURCE_VERSIONS must still work rather
    // than silently marking every host current.
    expect(isBehind('git:6e648aeefb49', [], CP_SOURCE)).toBe(true);
    expect(isBehind(CP_SOURCE, [], CP_SOURCE)).toBe(false);
  });

  test('a host with no reported version is never flagged', () => {
    // Unknown is not "behind" — flagging it would invent work.
    expect(isBehind(null, SET, CP_SOURCE)).toBe(false);
    expect(isBehind('', SET, CP_SOURCE)).toBe(false);
  });

  test('THE v1 REGRESSION: a stale majority must not make the fresh host look wrong', () => {
    // Two hosts on an old build, one on the current one. Under the majority vote
    // the single current host was the one flagged. With a published set, the
    // fleet's composition is irrelevant — only the source tree decides.
    const fleet = ['git:6e648aeefb49', 'git:6e648aeefb49', HOSTS_RUN];
    const flagged = fleet.filter((v) => isBehind(v, SET, CP_SOURCE));
    expect(flagged).toEqual(['git:6e648aeefb49', 'git:6e648aeefb49']);
  });

  test('cache nodes use the same set: a CP-only deploy does not flag them', () => {
    // Prod, 2026-10-09: both cache nodes on be3ef23, CP on 81f28cea (apps/api
    // billing only). be3ef23 is the last hosts/ commit, so the set is [be3ef23, 81f28cea].
    const set = ['be3ef2333771', '81f28cea7d2c'];
    expect(isBehind('git:be3ef2333771', set, 'git:81f28cea7d2c')).toBe(false);
    expect(isBehind('git:0123456789ab', set, 'git:81f28cea7d2c')).toBe(true);
  });

  test('an empty set AND no sourceVersion flags nothing', () => {
    // Degraded input must be silent, never a fleet-wide false alarm.
    expect(isBehind('git:anything', [], '')).toBe(false);
  });
});
