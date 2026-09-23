import { describe, expect, test } from 'bun:test';
import { loadOccupiedVolumeMounts, settledMountPath } from '../lib/volume-mount-lookup';

function fakeApi(responses) {
  return {
    get: async (path) => {
      const entry = responses[path];
      if (entry instanceof Error) throw entry;
      return entry;
    },
  };
}

describe('loadOccupiedVolumeMounts', () => {
  test('builds both the per-sandbox map and the settled per-volume path', async () => {
    const volumes = [{ id: 'vol_a', name: 'shared-team' }];
    const api = fakeApi({
      '/v1/volumes/vol_a/mounts': { mounts: [
        { sandbox_id: 'sbx_1', mount_path: '/mnt/shared', status: 'attached' },
        { sandbox_id: 'sbx_2', mount_path: '/mnt/shared', status: 'attaching' },
      ] },
    });
    const { map, byVolume, failed } = await loadOccupiedVolumeMounts(api, volumes);
    expect(failed).toBeFalse();
    expect(byVolume.get('vol_a')).toBe('/mnt/shared');
    expect(map.get('sbx_1')).toEqual([{ path: '/mnt/shared', holder: 'shared-team', volumeId: 'vol_a' }]);
    expect(map.get('sbx_2')).toEqual([{ path: '/mnt/shared', holder: 'shared-team', volumeId: 'vol_a' }]);
  });

  test('a body that is not { mounts: [...] } is a failed lookup, never an empty one', async () => {
    const api = fakeApi({ '/v1/volumes/vol_a/mounts': [{ sandbox_id: 'sbx_1', mount_path: '/mnt/a' }] });
    const { map, failed } = await loadOccupiedVolumeMounts(api, [{ id: 'vol_a', name: 'a' }]);
    expect(failed).toBeTrue();
    expect(map.size).toBe(0);
  });

  test('a single failed lookup among several sets failed=true — a partial failure still fails closed', async () => {
    const volumes = [
      { id: 'vol_a', name: 'a', },
      { id: 'vol_b', name: 'b', },
      { id: 'vol_c', name: 'c', },
    ];
    const api = fakeApi({
      '/v1/volumes/vol_a/mounts': { mounts: [{ sandbox_id: 'sbx_1', mount_path: '/mnt/vol_a' }] },
      '/v1/volumes/vol_b/mounts': new Error('network error'),
      '/v1/volumes/vol_c/mounts': { mounts: [{ sandbox_id: 'sbx_2', mount_path: '/mnt/vol_c' }] },
    });
    const { map, byVolume, failed } = await loadOccupiedVolumeMounts(api, volumes);
    // The two successful lookups still populate real data...
    expect(byVolume.get('vol_a')).toBe('/mnt/vol_a');
    expect(byVolume.get('vol_c')).toBe('/mnt/vol_c');
    // ...but the caller must not treat this as a clean, fully-known result.
    expect(failed).toBeTrue();
  });

  test('every lookup failing still resolves with an empty (not thrown) result, marked failed', async () => {
    const volumes = [{ id: 'vol_a', name: 'a', }];
    const api = fakeApi({ '/v1/volumes/vol_a/mounts': new Error('boom') });
    const { map, byVolume, failed } = await loadOccupiedVolumeMounts(api, volumes);
    expect(failed).toBeTrue();
    expect(map.size).toBe(0);
    expect(byVolume.size).toBe(0);
  });

  test('a request that never resolves times out and is treated as failed, not an infinite hang', async () => {
    const volumes = [{ id: 'vol_a', name: 'a', }];
    // Never settles on its own — honors the AbortSignal passed in `opts`
    // exactly like the real fetch-backed api.get does, so this proves the
    // lookup itself enforces a deadline rather than relying on the caller.
    const api = {
      get: (_path, opts) => new Promise((resolve, reject) => {
        const signal = opts?.signal;
        if (signal) signal.addEventListener('abort', () => reject(new Error('aborted')));
      }),
    };
    const { map, byVolume, failed } = await loadOccupiedVolumeMounts(api, volumes, 25);
    expect(failed).toBeTrue();
    expect(map.size).toBe(0);
    expect(byVolume.size).toBe(0);
  });
});

describe('settledMountPath', () => {
  test('a volume already mounted somewhere inherits that exact path', () => {
    const byVolume = new Map([['vol_shared', '/mnt/shared']]);
    expect(settledMountPath({ volumeId: 'vol_shared', byVolume })).toBe('/mnt/shared');
  });

  test('a volume with no mount derives a fresh path from its id', () => {
    expect(settledMountPath({ volumeId: 'vol_01K4M8C2Y7G3Q9N6X5T1B4R8PZ', byVolume: new Map() }))
      .toBe('/mnt/vol_01K4M8C2Y7G3Q9N6X5T1B4R8PZ');
  });
});
