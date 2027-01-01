// App tools for how many VMs an app runs on, over the real
// MCP protocol against a route-table fetch.
import { expect, it } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { callTool, connectServer, routeMock } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';

const app = (over: Record<string, unknown> = {}) => ({
  id: 'app_1', orgId: 'org_1', slug: 'web', name: null, source: { kind: 'image', image: 'nginx:1.27' }, port: 3000, healthPath: '/', health_allow_auth: false,
  cpu: null, ramMb: null, diskGb: null, region: null, replicas: 2, currentDeploymentId: 'dpl_1', currentSandboxId: 'sbx_1', state: 'running', health: 'healthy',
  url: 'https://web.apps.test/', runtime_env: {}, build_env: {}, buildEnv: {}, access_mode: 'public', has_access_secret: false, sleep_after_minutes: null,
  auto_deploy: true, auto_deploy_paused_by: null, stopped_at: null, volumes: {}, release_cmd: null, start_cmd: null, deployments: [],
  createdAt: '2026-12-21T00:00:00Z', createdBy: null, updatedAt: '2026-12-21T00:00:00Z', deletedAt: null, ...over,
});

it('app_deploy sets how many VMs run an app without a deploy, app_get shows it, and a number that cannot be is not sent', async () => {
  let refused: string | null = null;
  const m = routeMock([
    { method: 'GET', path: '/v1/apps/app_1', respond: () => ({ json: app() }) },
    { method: 'PATCH', path: '/v1/apps/app_1', respond: () => (refused ? { status: 409, json: { error: 'x', code: refused } } : { json: app({ replicas: 3, redeploy_queued: false }) }) },
    { method: 'POST', path: '/v1/apps', respond: () => ({ status: 201, json: app({ deployment: { id: 'dpl_1', seq: 1, status: 'queued' } }) }) },
  ]);
  const { client, close } = await connectServer(new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: m.fetch, retries: 0 }), { permissions: [...ALL_PERMISSIONS], toolsets: ['apps'] });
  await client.listTools();
  const edit = await callTool(client, 'app_deploy', { app_id: 'app_1', replicas: 3 });
  expect([edit.isError ?? false, edit.text.includes('nothing was deployed')]).toEqual([false, true]);
  const made = { slug: 'web', port: 3000, source: { kind: 'image', image: 'nginx:1.27' }, replicas: 2 };
  await callTool(client, 'app_deploy', made);
  for (const replicas of [0, 11, 1.5]) expect((await callTool(client, 'app_deploy', { app_id: 'app_1', replicas })).isError).toBe(true);
  // The edit alone: with a deploy after it there would be a POST of one.
  expect(m.calls.filter((x) => x.method !== 'GET').map((x) => x.body)).toEqual([{ replicas: 3 }, made]);
  const got = await callTool(client, 'app_get', { app_id: 'app_1' });
  expect([(got.structuredContent as any).replicas, got.text.includes('replicas=2')]).toEqual([2, true]);
  refused = 'several_vms_unsupported';
  expect((await callTool(client, 'app_deploy', { app_id: 'app_1', replicas: 3 })).text).toContain('cannot run an app on several VMs');
  await close();
});
