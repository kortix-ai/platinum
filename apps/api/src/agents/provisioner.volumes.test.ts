// The session's two volumes are made of the type its sandbox can mount them
// as. Where the organization has exclusive mounts, createSandbox mounts both
// exclusive, and an exclusive mount takes only a block volume: a volume made
// without a type took the API's default (shared, where shared volumes are
// served) and the session's sandbox was refused, "exclusive applies to block
// volumes only" (the pre-prod gate's agents.session_roundtrip, 2026-12-12).
import { expect, test } from 'bun:test';
import type { AuthCtx } from '../auth';
import { PlatinumProvisioner, type PlatformApi } from './provisioner';

function platform(exclusive: boolean) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  let n = 0;
  const api: PlatformApi = {
    sandboxes: async () => ({ status: 500, body: { error: 'not in this test' } }),
    volumes: async (_auth, method, path, body) => {
      calls.push({ method, path, body });
      if (method === 'POST' && path === '/') return { status: 201, body: { id: `vol_${++n}` } };
      if (method === 'PATCH') return { status: 200, body: {} };
      return { status: 500, body: { error: `unexpected ${method} ${path}` } };
    },
    exclusiveMounts: () => exclusive,
    sizeLimits: () => ({ maxCpu: 8, maxRamMb: 16384, maxDiskGb: 40 }),
  };
  return { api, calls };
}

const auth = { orgId: 'org_test' } as unknown as AuthCtx;

test('with exclusive mounts, both session volumes are made as block volumes', async () => {
  const { api, calls } = platform(true);
  const got = await new PlatinumProvisioner(api).createVolumes(auth, 'ses_01ABC', async () => {});
  expect(got).toEqual({ stateVolumeId: 'vol_1', workspaceVolumeId: 'vol_2' });
  expect(calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([
    { name: 'agent-state-ses-01abc', type: 'block' },
    { name: 'agent-workspace-ses-01abc', type: 'block' },
  ]);
  expect(calls.filter((c) => c.method === 'PATCH').map((c) => [c.path, c.body])).toEqual([['/vol_1', { durability: 'fsync' }]]);
});

test('without exclusive mounts, the session volumes keep the API default type', async () => {
  const { api, calls } = platform(false);
  await new PlatinumProvisioner(api).createVolumes(auth, 'ses_01ABC', async () => {});
  expect(calls.map((c) => [c.method, c.body])).toEqual([
    ['POST', { name: 'agent-state-ses-01abc' }],
    ['POST', { name: 'agent-workspace-ses-01abc' }],
  ]);
});

test('a fork saves both mounts of the running sandbox, then forks each volume at the version that made', async () => {
  const { api, calls } = platform(true);
  const saved: string[] = [];
  api.sandboxes = async (_a, method, path) => { saved.push(`${method} ${path}`); return { status: 200, body: { commit_id: path.includes('state') ? 'c_state' : 'c_work' } }; };
  const inner = api.volumes;
  api.volumes = async (a, method, path, body) => {
    if (path.endsWith('/fork')) { calls.push({ method, path, body }); return { status: 201, body: { id: `fork_of_${path.split('/')[1]}` } }; }
    return inner(a, method, path, body);
  };
  const p = new PlatinumProvisioner(api);
  const from = { id: 'ses_01SRC', sandboxId: 'sbx_1', imageKey: 'k', stateVolumeId: 'vol_s', workspaceVolumeId: 'vol_w' };
  const at = await p.commitVolumes(auth, from, '/workspace');
  expect(saved).toEqual(['POST /sbx_1/volumes/%2Fstate/commit', 'POST /sbx_1/volumes/%2Fworkspace/commit']);
  expect(await p.forkVolumes(auth, from, at, 'ses_01NEW', async () => {})).toEqual({ stateVolumeId: 'fork_of_vol_s', workspaceVolumeId: 'fork_of_vol_w' });
  expect(calls).toEqual([
    { method: 'POST', path: '/vol_s/fork', body: { name: 'agent-state-ses-01new', at: 'c_state' } },
    { method: 'POST', path: '/vol_w/fork', body: { name: 'agent-workspace-ses-01new', at: 'c_work' } },
    { method: 'PATCH', path: '/fork_of_vol_s', body: { durability: 'fsync' } },
  ]);
});

test('when one volume cannot be made, the other is deleted and the reason is the caller\'s to see', async () => {
  const { api, calls } = platform(false);
  const inner = api.volumes;
  api.volumes = async (a, method, path, body) => {
    if (method === 'DELETE') { calls.push({ method, path, body }); return { status: 204, body: null }; }
    if ((body as any)?.name?.startsWith('agent-workspace')) return { status: 403, body: { error: 'volume limit', code: 'quota_exceeded' } };
    return inner(a, method, path, body);
  };
  await expect(new PlatinumProvisioner(api).createVolumes(auth, 'ses_01ABC', async () => {})).rejects.toMatchObject({ status: 403, code: 'quota_exceeded' });
  expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual(['/vol_1?missing_ok=true']);
});

test('a fork of a just-stopped session waits until both volumes are saved', async () => {
  const { api } = platform(false);
  const states = [['mounted', 'mounted'], ['parked', 'unflushed'], ['parked', 'parked']];
  let reads = 0;
  api.sandboxes = async () => { const [a, b] = states[Math.min(reads++, 2)]!; return { status: 200, body: { mounts: [{ volume_id: 'vol_s', state: a }, { volume_id: 'vol_w', state: b }, { volume_id: 'vol_shared', state: 'mounted' }] } }; };
  await new PlatinumProvisioner(api).untilSaved(auth, { id: 's', sandboxId: 'sbx_1', imageKey: 'k', stateVolumeId: 'vol_s', workspaceVolumeId: 'vol_w' });
  expect(reads).toBe(3);
});

test('a stop keeps the memory unless a new process is wanted, and says when nothing was running', async () => {
  const { api } = platform(false);
  const sent: unknown[] = [];
  api.sandboxes = async (_a, _m, _p, body) => { sent.push(body); return { status: sent.length < 3 ? 202 : 409, body: {} }; };
  const p = new PlatinumProvisioner(api);
  const s = { id: 's', sandboxId: 'sbx_1', imageKey: 'k', stateVolumeId: 'v', workspaceVolumeId: 'w' };
  expect([await p.stopWorker(auth, s), await p.stopWorker(auth, s, { fresh: true }), await p.stopWorker(auth, s, { fresh: true })]).toEqual([true, true, false]);
  expect(sent).toEqual([undefined, { memory: 'discard' }, { memory: 'discard' }]);
});
