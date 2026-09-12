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
    const volumes = [{ id: 'vol_a', name: 'shared-team', attachment_count: 2 }];
    const api = fakeApi({
      '/v1/volumes/vol_a/attachments': [
        { sandbox_id: 'sbx_1', mount_path: '/mnt/shared' },
        { sandbox_id: 'sbx_2', mount_path: '/mnt/shared' },
      ],
    });
    const { map, byVolume, failed } = await loadOccupiedVolumeMounts(api, volumes);
    expect(failed).toBeFalse();
    expect(byVolume.get('vol_a')).toBe('/mnt/shared');
    expect(map.get('sbx_1')).toEqual([{ path: '/mnt/shared', holder: 'shared-team', volumeId: 'vol_a' }]);
    expect(map.get('sbx_2')).toEqual([{ path: '/mnt/shared', holder: 'shared-team', volumeId: 'vol_a' }]);
  });

  test('ignores detached attachments and volumes with no reported attachment count', async () => {
    const volumes = [
      { id: 'vol_a', name: 'a', attachment_count: 1 },
      { id: 'vol_b', name: 'b', attachment_count: 0 },
    ];
    const api = fakeApi({
      '/v1/volumes/vol_a/attachments': [
        { sandbox_id: 'sbx_1', mount_path: '/mnt/vol_a', detached_at: '2026-01-01T00:00:00Z' },
      ],
    });
    const { map, byVolume, failed } = await loadOccupiedVolumeMounts(api, volumes);
    expect(failed).toBeFalse();
    expect(map.size).toBe(0);
    expect(byVolume.size).toBe(0);
  });

  test('a single failed lookup among several sets failed=true — a partial failure still fails closed', async () => {
    const volumes = [
      { id: 'vol_a', name: 'a', attachment_count: 1 },
      { id: 'vol_b', name: 'b', attachment_count: 1 },
      { id: 'vol_c', name: 'c', attachment_count: 1 },
    ];
    const api = fakeApi({
      '/v1/volumes/vol_a/attachments': [{ sandbox_id: 'sbx_1', mount_path: '/mnt/vol_a' }],
      '/v1/volumes/vol_b/attachments': new Error('network error'),
      '/v1/volumes/vol_c/attachments': [{ sandbox_id: 'sbx_2', mount_path: '/mnt/vol_c' }],
    });
    const { map, byVolume, failed } = await loadOccupiedVolumeMounts(api, volumes);
    // The two successful lookups still populate real data...
    expect(byVolume.get('vol_a')).toBe('/mnt/vol_a');
    expect(byVolume.get('vol_c')).toBe('/mnt/vol_c');
    // ...but the caller must not treat this as a clean, fully-known result.
    expect(failed).toBeTrue();
  });

  test('every lookup failing still resolves with an empty (not thrown) result, marked failed', async () => {
    const volumes = [{ id: 'vol_a', name: 'a', attachment_count: 1 }];
    const api = fakeApi({ '/v1/volumes/vol_a/attachments': new Error('boom') });
    const { map, byVolume, failed } = await loadOccupiedVolumeMounts(api, volumes);
    expect(failed).toBeTrue();
    expect(map.size).toBe(0);
    expect(byVolume.size).toBe(0);
  });

  test('a request that never resolves times out and is treated as failed, not an infinite hang', async () => {
    const volumes = [{ id: 'vol_a', name: 'a', attachment_count: 1 }];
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
  test('a volume already live somewhere inherits that exact path', () => {
    const byVolume = new Map([['vol_shared', '/mnt/shared']]);
    expect(settledMountPath({ volumeId: 'vol_shared', shared: true, byVolume })).toBe('/mnt/shared');
  });

  test('a volume with no live mount derives a fresh path from its id', () => {
    const byVolume = new Map();
    expect(settledMountPath({ volumeId: 'vol_01K4M8C2Y7G3Q9N6X5T1B4R8PZ', shared: true, byVolume }))
      .toBe('/mnt/vol_01K4M8C2Y7G3Q9N6X5T1B4R8PZ');
  });

  test('a Local volume with no live attachment falls back to its own row before deriving fresh', () => {
    const byVolume = new Map();
    expect(settledMountPath({ volumeId: 'vol_local', shared: false, localMountPath: '/mnt/data', byVolume }))
      .toBe('/mnt/data');
  });

  test('a live attachment outranks the Local row (the row can be stale once actually attached)', () => {
    const byVolume = new Map([['vol_local', '/mnt/data-old']]);
    expect(settledMountPath({ volumeId: 'vol_local', shared: false, localMountPath: '/mnt/data-new', byVolume }))
      .toBe('/mnt/data-old');
  });

  test('a Shared volume never falls back to a Local-style row even if one is passed', () => {
    const byVolume = new Map();
    expect(settledMountPath({ volumeId: 'vol_shared', shared: true, localMountPath: '/mnt/should-be-ignored', byVolume }))
      .toBe('/mnt/vol_shared');
  });
});
