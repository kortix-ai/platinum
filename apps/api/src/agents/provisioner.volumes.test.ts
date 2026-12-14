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
