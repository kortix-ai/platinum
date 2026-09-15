import { describe, expect, test } from 'bun:test';
import { automaticMountPlan, attachVolumeAutomatically, AutomaticMountError, loadOccupiedVolumeMounts } from '../lib/volume-mount-lookup';

const volumeId = 'vol_01M2D7CPYHXBHJWX9MNAE1VCRJ';
const base = { volumeId, shared: false, localMountPath: '/mnt/data', byVolume: new Map() };
const entry = (path, id = 'vol_other') => ({ path, volumeId: id, holder: 'other' });

describe('automatic storage location', () => {
  test('the reported legacy collision chooses the full ID without touching the existing mount', () => {
    const occupied = [entry('/mnt/data')];
    expect(automaticMountPlan({ ...base, occupied })).toEqual({ kind: 'available', path: `/mnt/${volumeId}` });
    expect(occupied).toEqual([entry('/mnt/data')]);
  });
  test('preserves a free legacy/custom location', () => {
    expect(automaticMountPlan({ ...base, localMountPath: '/workspace/custom', occupied: [] }).path).toBe('/workspace/custom');
  });
  test('preserves the selected sandbox attachment even if another sandbox uses a different path', () => {
    expect(automaticMountPlan({ ...base, shared: true, byVolume: new Map([[volumeId, '/mnt/elsewhere']]),
      occupied: [entry('/mnt/keep', volumeId)] })).toEqual({ kind: 'assigned', path: '/mnt/keep' });
  });
  test('a new shared attachment resolves a conflict without relocating its existing peers', () => {
    const byVolume = new Map([[volumeId, '/mnt/shared']]);
    expect(automaticMountPlan({ ...base, shared: true, byVolume, occupied: [entry('/mnt/shared')] }).path).toBe(`/mnt/${volumeId}`);
    expect(byVolume.get(volumeId)).toBe('/mnt/shared');
  });
  test('explicit reservations of the canonical folder and its descendants select a stable sibling', () => {
    const occupied = [entry('/mnt/data'), entry(`/mnt/${volumeId}/nested`), entry(`/mnt/${volumeId}-2`)];
    const plan = automaticMountPlan({ ...base, occupied });
    expect(plan.path).toBe(`/mnt/${volumeId}-3`);
    expect(automaticMountPlan({ ...base, occupied: [...occupied].reverse() })).toEqual(plan);
  });
  test('attachment response order cannot change the preferred shared location', async () => {
    const rows = [{ sandbox_id: 'sbx_1', mount_path: '/mnt/z' }, { sandbox_id: 'sbx_2', mount_path: '/mnt/a' }];
    for (const list of [rows, [...rows].reverse()]) {
      const inventory = await loadOccupiedVolumeMounts({ get: async () => list }, [{ id: volumeId, attachment_count: 2 }]);
      expect(inventory.byVolume.get(volumeId)).toBe('/mnt/a');
    }
  });
  test('a renamed holder cannot change the chosen location', () => {
    expect(automaticMountPlan({ ...base, occupied: [{ ...entry('/mnt/data'), holder: 'renamed' }] }))
      .toEqual(automaticMountPlan({ ...base, occupied: [entry('/mnt/data')] }));
  });
  test('refuses a reserved root instead of hiding files inside another volume', () => {
    for (const path of ['/mnt', '/']) {
      expect(automaticMountPlan({ ...base, occupied: [entry(path)] }).kind).toBe('blocked');
    }
  });
  test('siblings with a shared prefix do not collide', () => {
    expect(automaticMountPlan({ ...base, occupied: [entry('/mnt/database')] }).path).toBe('/mnt/data');
  });
});

function setup() {
  const mounts = [entry('/mnt/data')];
  const calls = [];
  const api = { get: async (path) => {
    calls.push(path);
    if (path === '/v1/sandboxes/sbx_1') return {
      volume_attachments: mounts.map(m => ({ volume_id: m.volumeId, mount_path: m.path })),
    };
    const id = path.split('/')[3];
    return mounts.filter(m => m.volumeId === id).map(m => ({ sandbox_id: 'sbx_1', mount_path: m.path }));
  } };
  return { mounts, calls, api, args: { api, volumeId, sandboxId: 'sbx_1', shared: false, localMountPath: '/mnt/data' } };
}

describe('attachment submission and races', () => {
  test('a collision arising after hydration refreshes inventory and submits at a free location', async () => {
    const { mounts, args } = setup(); const submitted = [];
    const result = await attachVolumeAutomatically({ ...args, attach: async path => {
      submitted.push(path);
      if (submitted.length === 1) {
        mounts.push(entry(path));
        throw { status: 409, body: { error: 'mount path is already attached on this sandbox' } };
      }
      return { state: 'pending', operation_id: 'op_1' };
    } });
    expect(submitted).toEqual([`/mnt/${volumeId}`, `/mnt/${volumeId}-2`]);
    expect(result.kind).toBe('submitted');
    expect(result.result.operation_id).toBe('op_1');
  });
  test('a concurrent attachment of the same volume is recognized, never placed in a second folder', async () => {
    const { mounts, args } = setup(); let attempts = 0;
    const result = await attachVolumeAutomatically({ ...args, attach: async path => {
      attempts++; mounts.push(entry(path, volumeId));
      throw { status: 409, body: { error: 'mount path is already attached on this sandbox' } };
    } });
    expect(result.kind).toBe('assigned'); expect(attempts).toBe(1);
  });
  test('a retained pending attachment suppresses a duplicate submission', async () => {
    const { mounts, args } = setup(); mounts.push(entry('/mnt/pending', volumeId));
    let attempts = 0;
    const result = await attachVolumeAutomatically({ ...args, attach: async () => { attempts++; } });
    expect(result).toEqual({ kind: 'assigned', path: '/mnt/pending' }); expect(attempts).toBe(0);
  });
  test('uses the full target manifest without relying on the capped organization volume list', async () => {
    const { mounts, calls, args } = setup();
    for (let i = 0; i < 250; i++) mounts.push(entry(`/mnt/unrelated-${i}`, `vol_${i}`));
    mounts.push(entry(`/mnt/${volumeId}`, 'vol_oldest'));
    const result = await attachVolumeAutomatically({ ...args, attach: async path => path });
    expect(result.path).toBe(`/mnt/${volumeId}-2`);
    expect(calls).not.toContain('/v1/volumes');
  });
  test('a successful asynchronous acceptance is not retried', async () => {
    const { args } = setup(); let attempts = 0;
    await attachVolumeAutomatically({ ...args, attach: async () => { attempts++; return { state: 'pending' }; } });
    expect(attempts).toBe(1);
  });
  test('timeouts, other 409s and server failures never trigger a second write', async () => {
    for (const error of [new Error('timeout'), { status: 500 }, { status: 409, body: { code: 'attachment_capture_busy' } }]) {
      const { args } = setup(); let attempts = 0;
      await expect(attachVolumeAutomatically({ ...args, attach: async () => { attempts++; throw error; } })).rejects.toBe(error);
      expect(attempts).toBe(1);
    }
  });
  test('repeated collision is bounded to two writes', async () => {
    const { args } = setup(); let attempts = 0;
    const error = { status: 409, body: { error: 'mount path is already attached on this sandbox' } };
    await expect(attachVolumeAutomatically({ ...args, attach: async () => { attempts++; throw error; } })).rejects.toBe(error);
    expect(attempts).toBe(2);
  });
  test('failed or malformed inventories produce no attach request', async () => {
    for (const response of [undefined, {}, { volume_attachments: [{}] }, new Error('offline')]) {
      let writes = 0;
      await expect(attachVolumeAutomatically({ ...setup().args,
        api: { get: async () => { if (response instanceof Error) throw response; return response; } },
        attach: async () => { writes++; },
      })).rejects.toBeInstanceOf(AutomaticMountError);
      expect(writes).toBe(0);
    }
  });
});
