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

test("the caller's own keys are still carried", () => {
  expect(carriedMetadata({ team: 'a', nested: { k: 1 } })).toEqual({ team: 'a', nested: { k: 1 } });
});
