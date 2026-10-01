// The phantom reaper must require SUSTAINED absence from a host's ownedSandboxes
// list, not a single heartbeat without the id. Prod 2026-09-16 16:46:49: one
// heartbeat's list omitted four live, guest-ready VMs on node-5; all four were
// reaped and the host was cordoned as a suspected hardware reset.
import { test, expect, beforeEach } from 'bun:test';
import { phantomsAfterSustainedAbsence, PHANTOM_ABSENCE_MS, _resetPhantomTrackingForTests } from './api/hosts';

const T0 = 1_700_000_000_000;
const H = 'host_A';
beforeEach(() => _resetPhantomTrackingForTests());

test('a sandbox missing from ONE heartbeat is not a phantom — the 2026-09-16 node-5 reap', () => {
  // Listed at T0, T0+5s, T0+10s; absent at T0+15s. DB says it is running and
  // older than 60 s (that is why it is a candidate). One absence: keep it.
  for (const dt of [0, 5_000, 10_000]) phantomsAfterSustainedAbsence([], H, ['sbx_a'], T0 + dt);
  expect(phantomsAfterSustainedAbsence(['sbx_a'], H, [], T0 + 15_000)).toEqual([]);
  // Still absent 55 s later: not yet — the window is measured from the last listing.
  expect(phantomsAfterSustainedAbsence(['sbx_a'], H, [], T0 + 10_000 + PHANTOM_ABSENCE_MS - 1)).toEqual([]);
  // Absent for the full window: reaped.
  expect(phantomsAfterSustainedAbsence(['sbx_a'], H, [], T0 + 10_000 + PHANTOM_ABSENCE_MS)).toEqual(['sbx_a']);
});

test('a listing inside the window resets the clock', () => {
  phantomsAfterSustainedAbsence([], H, ['sbx_a'], T0);
  phantomsAfterSustainedAbsence(['sbx_a'], H, [], T0 + 50_000);
  phantomsAfterSustainedAbsence([], H, ['sbx_a'], T0 + 55_000);     // listed again
  expect(phantomsAfterSustainedAbsence(['sbx_a'], H, [], T0 + 55_000 + PHANTOM_ABSENCE_MS - 1)).toEqual([]);
  expect(phantomsAfterSustainedAbsence(['sbx_a'], H, [], T0 + 55_000 + PHANTOM_ABSENCE_MS)).toEqual(['sbx_a']);
});

test('a sandbox the host has NEVER listed is caught after the host has been reporting for one window', () => {
  // A VM whose process died before the CP ever saw it. Fail-safe first: nothing
  // is reaped in the first window after this process starts hearing from the host.
  expect(phantomsAfterSustainedAbsence(['sbx_ghost'], H, ['sbx_other'], T0)).toEqual([]);
  expect(phantomsAfterSustainedAbsence(['sbx_ghost'], H, ['sbx_other'], T0 + PHANTOM_ABSENCE_MS - 1)).toEqual([]);
  expect(phantomsAfterSustainedAbsence(['sbx_ghost'], H, ['sbx_other'], T0 + PHANTOM_ABSENCE_MS)).toEqual(['sbx_ghost']);
});

test('a NEW sandbox left out of one late heartbeat is not reaped — the 2026-09-23 node-5 reap', () => {
  // The host has been reporting for an hour; the VM was created 70 s ago and has
  // never been listed. One beat without it starts its window, it does not end it.
  phantomsAfterSustainedAbsence([], H, ['sbx_other'], T0 - 3_600_000);
  expect(phantomsAfterSustainedAbsence(['sbx_new'], H, ['sbx_other'], T0)).toEqual([]);
  phantomsAfterSustainedAbsence([], H, ['sbx_other', 'sbx_new'], T0 + 5_000);  // next beat lists it
  expect(phantomsAfterSustainedAbsence(['sbx_new'], H, ['sbx_other'], T0 + 5_000 + PHANTOM_ABSENCE_MS - 1)).toEqual([]);
});

test('hosts are tracked independently', () => {
  phantomsAfterSustainedAbsence([], 'host_B', ['sbx_b'], T0);   // B has been reporting since T0
  // A first reports much later: its never-listed ghost is not reaped on B\'s clock.
  expect(phantomsAfterSustainedAbsence(['sbx_ghost'], H, [], T0 + PHANTOM_ABSENCE_MS)).toEqual([]);
  expect(phantomsAfterSustainedAbsence(['sbx_ghost'], H, [], T0 + 2 * PHANTOM_ABSENCE_MS)).toEqual(['sbx_ghost']);
});
