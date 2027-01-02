// A fork or clone never carries the markers other services find their own
// sandboxes by.
//
// Found 2026-11-17 while reviewing fork metadata: a root-volume fork carries
// every caller key (carriedMetadata, #1994), and `browser_id` was one of them.
// Deleting a browser deletes every live sandbox whose metadata names it
// (browsers/service.ts), so a fork of a browser's sandbox was deleted with
// that browser. `probationProbe` marked the copy as a host-probation probe.
//
// Run: `bun test src/api/sandboxes.copy-markers.test.ts`
import { test, expect } from 'bun:test';
import { carriedMetadata } from './sandboxes';

test("a copy does not inherit the source's browser or probation marker", () => {
  const out = carriedMetadata({ purpose: 'agent-run', browser_id: 'brw_SRC', probationProbe: { host: 'h1' } });
  expect(out).toEqual({ purpose: 'agent-run' });
});

// The profile keys a browser's residential session; a copy is no browser and gets its own.
test("a copy does not inherit the source browser's profile, so not its residential session", () => {
  expect(carriedMetadata({ purpose: 'agent-run', browser_id: 'brw_SRC', browser_profile_id: 'bpf_SRC' })).toEqual({ purpose: 'agent-run' });
});

// The provider a source's residential grants come from; a copy has its own session and gets its own provider.
test("a copy does not inherit the source's residential provider", () => {
  expect(carriedMetadata({ purpose: 'agent-run', residentialProvider: 'brightdata', residentialProviderMovedAt: '2026-12-03T00:00:00.000Z' })).toEqual({ purpose: 'agent-run' });
});

// Which exit of its session the source had; a copy's session starts at its own first exit.
test("a copy does not inherit the source's residential exit", () => {
  expect(carriedMetadata({ purpose: 'agent-run', residentialSession: 2 })).toEqual({ purpose: 'agent-run' });
});

// The app a VM's charges name (apps/charges.ts); a copy is its caller's own sandbox, and its charges are.
test("a copy does not inherit the source's app", () => {
  expect(carriedMetadata({ purpose: 'agent-run', app_id: 'app_SRC', platinum_app_id: 'app_SRC', platinum_app_pull_request: 12, platinum_app_cron: 'crn_SRC' })).toEqual({ purpose: 'agent-run', app_id: 'app_SRC' });
});

test("the caller's own keys are still carried", () => {
  expect(carriedMetadata({ team: 'a', nested: { k: 1 } })).toEqual({ team: 'a', nested: { k: 1 } });
});
