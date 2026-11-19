// Stop spending probes on hosts that are permanently gone.
//
// Prod carries two dead rows — .119 (retired node-2) and .122 (a Scaleway box
// that never completed its install). Both were probed every 30 s for DAYS: an
// edge probe, a proxy dial with a 4 s timeout, and a DB write per host per
// cycle. ~5,760 pointless writes a day, against a database that spent
// 2026-08-08 pinned at its connection ceiling.
//
// The risk of getting this wrong is a host that is never probed again — which
// looks exactly like a healthy fleet. So the rule is pinned here, including the
// reason it is safe: recovery is heartbeat-driven, not probe-driven.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { test, expect } from 'bun:test';
import { shouldProbeHost } from './hostHealth';

const MIN = 60_000;
const NOW = 1_700_000_000_000;
const lostFor = (mins: number) =>
  shouldProbeHost({ state: 'lost', lastHeartbeatMs: NOW - mins * MIN, nowMs: NOW });

test('THE WASTE: a host dead for days is not probed', () => {
  // .119 was 3 days silent, .122 was 7 days. Both probed every 30 s regardless.
  expect(lostFor(3 * 24 * 60)).toBe(false);
  expect(lostFor(7 * 24 * 60)).toBe(false);
});

test('a freshly-lost host IS still probed', () => {
  // Demotion happens at 5 minutes of silence. A host that just crossed that
  // line is exactly the one worth watching — it may be a blip, and
  // proxy_reachable is what the scheduler gates on.
  expect(lostFor(6)).toBe(true);
  expect(lostFor(30)).toBe(true);
});

test('the give-up boundary holds on both sides', () => {
  expect(lostFor(59)).toBe(true);
  expect(lostFor(61)).toBe(false);
});

test('a healthy host is ALWAYS probed, however old its heartbeat looks', () => {
  // The whole point of this probe is that heartbeats prove host->CP while the
  // probe proves CP->host. Skipping a 'ready' host on any timing basis would
  // reopen the waw-3 partition blind spot (2026-06-02): reachable by heartbeat,
  // dead for exec/files, still receiving sandboxes.
  for (const state of ['ready', 'draining', 'quarantined', 'installing', 'verifying']) {
    expect(shouldProbeHost({ state, lastHeartbeatMs: NOW - 30 * 24 * 60 * MIN, nowMs: NOW })).toBe(true);
  }
});

test('a lost host with NO heartbeat at all is still probed', () => {
  // Unknown is treated as recent, not as ancient: a row that has never
  // heartbeated must not be skipped on a technicality.
  expect(shouldProbeHost({ state: 'lost', lastHeartbeatMs: null, nowMs: NOW })).toBe(true);
});

test('SAFETY: a dead host returns via /heartbeat, not via this probe', () => {
  // This is the load-bearing assumption. api/hosts.ts POST /:id/heartbeat sets
  //   state: stateOnHeartbeat()
  // which takes 'lost' back to 'ready' (or to the operator state the demotion
  // displaced; hostState.int.test.ts drives both), so a machine that comes back
  // re-registers itself and lands in the probe query again on the next cycle.
  // If that ever changes, skipping dead hosts strands them permanently — so
  // assert the revival exists in the source.
  const fs = require('fs');
  const route = fs.readFileSync(`${import.meta.dir}/api/hosts.ts`, 'utf8');
  const helper = fs.readFileSync(`${import.meta.dir}/hostState.ts`, 'utf8');
  expect(/state: stateOnHeartbeat\(\)/.test(route)).toBe(true);
  expect(/CASE WHEN \$\{state\} = 'lost' THEN[\s\S]*ELSE 'ready' END/.test(helper)).toBe(true);
});

test('the give-up window is far longer than the demotion threshold', () => {
  // Demotion is 5 minutes. A give-up window anywhere near that would stop
  // probing hosts during ordinary blips, which is when the probe matters most.
  expect(lostFor(5)).toBe(true);
  expect(lostFor(45)).toBe(true);
});
