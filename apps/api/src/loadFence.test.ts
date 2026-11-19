import { expect, test } from 'bun:test';
import { newLoadFence } from './loadFence';

// The race the fence exists for: a load reads the pre-write value, the write
// invalidates, then the load finishes. It must answer its caller and store nothing.
test('an invalidation during a load keeps the stale value out of the cache', async () => {
  const fence = newLoadFence<string>();
  const cache = new Map<string, string>();
  let release!: (v: string) => void;
  const inFlight = fence.load('org_a', () => new Promise<string>((r) => { release = r; }),
    (v) => cache.set('org_a', v));
  fence.invalidate('org_a');
  release('not-deleted');
  expect(await inFlight).toBe('not-deleted');
  expect(cache.has('org_a')).toBe(false);

  // A load that starts after the invalidation stores normally; other keys are untouched.
  await fence.load('org_a', async () => 'deleted', (v) => cache.set('org_a', v));
  let releaseB!: (v: string) => void;
  const b = fence.load('org_b', () => new Promise<string>((r) => { releaseB = r; }), (v) => cache.set('org_b', v));
  fence.invalidate('org_a');
  releaseB('ok');
  await b;
  expect(cache.get('org_a')).toBe('deleted');
  expect(cache.get('org_b')).toBe('ok');
});
