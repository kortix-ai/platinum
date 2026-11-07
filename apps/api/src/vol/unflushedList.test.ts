import { test, expect } from 'bun:test';
import { volUnflushedList } from './hostApi';

// A fenced mount is in the heartbeat's list so its sandbox is not read as
// healthy; the flag must survive the cleaning, and only as a real true.
test('volUnflushedList keeps a fenced mount fenced', () => {
  const now = new Date('2026-11-07T10:00:00Z');
  const out = volUnflushedList([
    { mountId: 'vm_a', generation: 2, dirtyBytes: 0, pendingJobs: 0, closed: false, fenced: true, error: 'fenced, its I/O now fails' },
    { mountId: 'vm_b', generation: 1, dirtyBytes: 10, pendingJobs: 1, closed: true },
    { mountId: 'vm_c', generation: 1, fenced: 'true' },
  ], undefined, now);
  expect(out.map((e) => e.fenced)).toEqual([true, undefined, undefined]);
  expect(out[0].error).toBe('fenced, its I/O now fails');
  expect(out[0].fencedSince).toBe(now.toISOString());
  expect(out[1].fencedSince).toBeUndefined();
});

// fencedSince is when the fence was first seen: kept while the same
// generation stays fenced, restarted for a new generation or a new fence.
test('volUnflushedList carries fencedSince across heartbeats', () => {
  const t0 = new Date('2026-11-07T10:00:00Z');
  const t1 = new Date('2026-11-07T10:12:00Z');
  const first = volUnflushedList([{ mountId: 'vm_a', generation: 2, fenced: true }, { mountId: 'vm_b', generation: 1, fenced: true }], undefined, t0);
  const later = volUnflushedList([
    { mountId: 'vm_a', generation: 2, fenced: true },
    { mountId: 'vm_b', generation: 2, fenced: true },
  ], first, t1);
  expect(later[0].fencedSince).toBe(t0.toISOString());
  expect(later[1].fencedSince).toBe(t1.toISOString());
  // Lifted in between: the next fence starts over.
  const lifted = volUnflushedList([{ mountId: 'vm_a', generation: 2 }], later, t1);
  const again = volUnflushedList([{ mountId: 'vm_a', generation: 2, fenced: true }], lifted, new Date('2026-11-07T10:20:00Z'));
  expect(again[0].fencedSince).toBe('2026-11-07T10:20:00.000Z');
});
