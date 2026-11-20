// The capacity-relocation rule is a list of refusals: anything not provably
// lossless keeps today's 503. Each refusal is pinned on its own.
import { expect, test } from 'bun:test';
import { capacityRelocationEligible, type CapacityRelocationFacts } from './startCapacityRelocation';

const ok: CapacityRelocationFacts = {
  enabled: true, origAlive: true, ipConflict: false, refsFresh: true, immutableRefs: true, volumeMounts: 0, gpus: 0,
};

test('a live, conflict-free source with a fresh generation-bound snapshot may relocate', () => {
  expect(capacityRelocationEligible(ok)).toBe(true);
});

test.each([
  ['switched off', { enabled: false }],
  ['dead source (the dead-host path owns it)', { origAlive: false }],
  ['guest-IP conflict (the conflict path owns it)', { ipConflict: true }],
  ['snapshot older than the current stop', { refsFresh: false }],
  ['snapshot not bound to a generation', { immutableRefs: false }],
  ['private volume mount (unflushed generation on the source)', { volumeMounts: 1 }],
  ['private mount beside a shared-volume attachment', { volumeMounts: 1, nodeAttachments: 1 }],
  ['a shared-volume attachment', { nodeAttachments: 1 }],
  ['GPU box', { gpus: 1 }],
])('refused: %s', (_why, change) => {
  expect(capacityRelocationEligible({ ...ok, ...change })).toBe(false);
});
