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

test('a fork saves the running sandbox\'s own mount of each volume, then forks each volume at the version that made', async () => {
  const { api, calls } = platform(true);
  const saved: string[] = [];
  api.sandboxes = async (_a, method, path) => ({ status: 500, body: { error: `no sandboxes call expected: ${method} ${path}` } });
  const inner = api.volumes;
  api.volumes = async (a, method, path, body) => {
    const v = path.split('/')[1]!;
    if (method === 'GET' && path.endsWith('/mounts')) {
      return { status: 200, body: { mounts: [
        { id: `vm_old_${v}`, sandbox_id: 'sbx_0', volume_id: v, read_only: false, state: 'parked' },
        { id: `vm_${v}`, sandbox_id: 'sbx_1', volume_id: v, read_only: false, state: 'mounted' },
      ] } };
    }
    if (method === 'POST' && path.endsWith('/commit')) { saved.push(`${path} ${JSON.stringify(body)}`); return { status: 200, body: { commit_id: v === 'vol_s' ? 'c_state' : 'c_work' } }; }
    if (path.endsWith('/fork')) { calls.push({ method, path, body }); return { status: 201, body: { id: `fork_of_${v}` } }; }
    return inner(a, method, path, body);
  };
  const p = new PlatinumProvisioner(api);
  const from = { id: 'ses_01SRC', sandboxId: 'sbx_1', imageKey: 'k', stateVolumeId: 'vol_s', workspaceVolumeId: 'vol_w' };
  const at = await p.commitVolumes(auth, from, '/workspace');
  expect(at).toEqual({ state: 'c_state', workspace: 'c_work' });
  expect(saved.sort()).toEqual(['/vol_s/commit {"mount_id":"vm_vol_s"}', '/vol_w/commit {"mount_id":"vm_vol_w"}']);
  expect(await p.forkVolumes(auth, from, at, 'ses_01NEW', async () => {})).toEqual({ stateVolumeId: 'fork_of_vol_s', workspaceVolumeId: 'fork_of_vol_w' });
  expect(calls).toEqual([
    { method: 'POST', path: '/vol_s/fork', body: { name: 'agent-state-ses-01new', at: 'c_state' } },
    { method: 'POST', path: '/vol_w/fork', body: { name: 'agent-workspace-ses-01new', at: 'c_work' } },
    { method: 'PATCH', path: '/fork_of_vol_s', body: { durability: 'fsync' } },
  ]);
});

test('a fork of a running session whose sandbox has no mount of a volume is refused, retryable, before that volume is saved', async () => {
  const { api } = platform(false);
  const saved: string[] = [];
  api.volumes = async (_a, method, path) => {
    if (method === 'GET') return { status: 200, body: { mounts: path.startsWith('/vol_s') ? [{ id: 'vm_s', sandbox_id: 'sbx_1', read_only: false, state: 'mounted' }] : [] } };
    saved.push(path);
    return { status: 200, body: { commit_id: 'c' } };
  };
  const from = { id: 'ses_01SRC', sandboxId: 'sbx_1', imageKey: 'k', stateVolumeId: 'vol_s', workspaceVolumeId: 'vol_w' };
  await expect(new PlatinumProvisioner(api).commitVolumes(auth, from, '/workspace')).rejects.toMatchObject({ status: 409, code: 'sandbox_not_running' });
  expect(saved.filter((x) => x.startsWith('/vol_w'))).toEqual([]);
});

test('a commit still running past the route\'s hold is the caller\'s to retry, not a failed fork', async () => {
  const { api } = platform(false);
  api.volumes = async (_a, method, path) => {
    const v = path.split('/')[1]!;
    if (method === 'GET') return { status: 200, body: { mounts: [{ id: `vm_${v}`, sandbox_id: 'sbx_1', read_only: false, state: 'mounted' }] } };
    return v === 'vol_w'
      ? { status: 503, body: { error: 'the commit is still running; POST again with its command_ids to keep waiting', code: 'commit_failed', reason: 'commit_pending', retryable: true } }
      : { status: 200, body: { commit_id: 'c' } };
  };
  const from = { id: 'ses_01SRC', sandboxId: 'sbx_1', imageKey: 'k', stateVolumeId: 'vol_s', workspaceVolumeId: 'vol_w' };
  await expect(new PlatinumProvisioner(api).commitVolumes(auth, from, '/workspace')).rejects.toMatchObject({ status: 409, code: 'volume_busy' });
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
  api.sandboxes = async (_a, method, path) => ({ status: 500, body: { error: `no sandboxes call expected: ${method} ${path}` } });
  api.volumes = async (_a, method, path) => {
    if (method !== 'GET' || !path.endsWith('/mounts')) return { status: 500, body: { error: `unexpected ${method} ${path}` } };
    const v = path.split('/')[1]!;
    const [a, b] = states[Math.min(Math.floor(reads++ / 2), 2)]!;
    // Another sandbox's live mount of the same volume is not this session's to wait for.
    return { status: 200, body: { mounts: [{ id: `vm_${v}`, sandbox_id: 'sbx_1', volume_id: v, read_only: false, state: v === 'vol_s' ? a : b }, { id: 'vm_x', sandbox_id: 'sbx_other', volume_id: v, read_only: true, state: 'mounted' }] } };
  };
  await new PlatinumProvisioner(api).untilSaved(auth, { id: 's', sandboxId: 'sbx_1', imageKey: 'k', stateVolumeId: 'vol_s', workspaceVolumeId: 'vol_w' });
  expect(reads).toBe(6);
});

test('the wait for a just-stopped session reads a mount list again after a failed read, and passes a refusal of the caller\'s on', async () => {
  const { api } = platform(false);
  let reads = 0;
  api.volumes = async (_a, _m, path) => {
    reads++;
    if (reads === 1) return { status: 500, body: { error: 'database went away' } };
    return { status: 200, body: { mounts: [{ id: `vm_${path.split('/')[1]}`, sandbox_id: 'sbx_1', read_only: false, state: 'parked' }] } };
  };
  const s = { id: 's', sandboxId: 'sbx_1', imageKey: 'k', stateVolumeId: 'vol_s', workspaceVolumeId: 'vol_w' };
  await new PlatinumProvisioner(api).untilSaved(auth, s);
  expect(reads).toBe(4);
  api.volumes = async () => ({ status: 429, body: { error: 'slow down', code: 'rate_limited' } });
  await expect(new PlatinumProvisioner(api).untilSaved(auth, s)).rejects.toMatchObject({ status: 429, code: 'rate_limited' });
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
