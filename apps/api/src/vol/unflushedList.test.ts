import { test, expect } from 'bun:test';
import { volUnflushedList } from './hostApi';

// A fenced mount is in the heartbeat's list so its sandbox is not read as
// healthy; the flag must survive the cleaning, and only as a real true.
test('volUnflushedList keeps a fenced mount fenced', () => {
  const out = volUnflushedList([
    { mountId: 'vm_a', generation: 2, dirtyBytes: 0, pendingJobs: 0, closed: false, fenced: true, error: 'fenced, its I/O now fails' },
    { mountId: 'vm_b', generation: 1, dirtyBytes: 10, pendingJobs: 1, closed: true },
    { mountId: 'vm_c', generation: 1, fenced: 'true' },
  ]);
  expect(out.map((e) => e.fenced)).toEqual([true, undefined, undefined]);
  expect(out[0].error).toBe('fenced, its I/O now fails');
});
