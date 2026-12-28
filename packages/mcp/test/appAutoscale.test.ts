// App tools for the range in which the platform chooses how many VMs run an app, over the real
// MCP protocol against a route-table fetch.
import { describe, expect, it } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { callTool, connectServer, routeMock, type Route } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';

const AID = 'app_1';
/** An API that cannot choose the number itself does not show a range either. */
const app = (over: Record<string, unknown> = {}) => ({
  id: AID, orgId: 'org_1', slug: 'web', name: null, source: { kind: 'image', image: 'nginx:1.27' }, port: 3000, healthPath: '/', health_allow_auth: false,
  cpu: null, ramMb: null, diskGb: null, region: null, currentDeploymentId: 'dpl_1', currentSandboxId: 'sbx_1', state: 'running', health: 'healthy',
  url: 'https://web.apps.test/', runtime_env: {}, build_env: {}, buildEnv: {}, access_mode: 'public', has_access_secret: false, sleep_after_minutes: null,
  auto_deploy: true, auto_deploy_paused_by: null, stopped_at: null, volumes: {}, release_cmd: null, deployments: [],
  createdAt: '2026-12-21T00:00:00Z', createdBy: null, updatedAt: '2026-12-21T00:00:00Z', deletedAt: null, ...over,
});
const deployment = { id: 'dpl_3', seq: 3, status: 'queued' };
async function connect(shown: Record<string, unknown>, create: ReturnType<Route['respond']> = { status: 201, json: app({ ...shown, deployment }) }) {
  const m = routeMock([
    { method: 'GET', path: `/v1/apps/${AID}`, respond: () => ({ json: app(shown) }) },
    { method: 'PATCH', path: `/v1/apps/${AID}`, respond: () => ({ json: app({ ...shown, redeploy_queued: false }) }) },
    { method: 'POST', path: '/v1/apps', respond: () => create },
  ]);
  const c = await connectServer(new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: m.fetch, retries: 0 }), { permissions: [...ALL_PERMISSIONS], toolsets: ['apps'] });
  await c.client.listTools();   // from here the client checks every answer against its tool's output schema
  return { ...c, sent: () => m.calls.filter((x) => x.method !== 'GET').map((x) => x.body) };
}
const NEW = { slug: 'web', port: 3000, source: { kind: 'image', image: 'nginx:1.27' } };

const RANGE = { min: 1, max: 5, cpu: 70 };

describe('app tools: a range of VMs', () => {
  it('app_deploy sends a range and deploys nothing; app_get shows the range, the last change and what is in the way', async () => {
    const { client, sent, close } = await connect({ replicas: 2, autoscale: RANGE, autoscale_waits: 'the organization has no credits left',
      autoscale_last: { at: '2026-12-28T10:00:00Z', from: 1, to: 2, reason: 'CPU was at 91 % on 1 VM' } });
    const edits = [{ autoscale: { min: 2, max: 4 } }, { autoscale: null, replicas: 1 }];
    for (const edit of edits) {
      const r = await callTool(client, 'app_deploy', { app_id: AID, ...edit });
      expect([r.isError ?? false, r.text.includes('nothing was deployed')]).toEqual([false, true]);
    }
    await callTool(client, 'app_deploy', { ...NEW, autoscale: RANGE });
    expect(sent()).toEqual([...edits, { ...NEW, autoscale: RANGE }]);
    const r = await callTool(client, 'app_get', { app_id: AID });
    expect(r.structuredContent).toMatchObject({ replicas: 2, autoscale: RANGE, autoscale_last: { from: 1, to: 2 }, autoscale_waits: 'the organization has no credits left' });
    for (const line of ['replicas=2', 'autoscale: the platform keeps replicas from 1 to 5, for a CPU load under 70 %', 'replicas last changed: 1 to 2 at 2026-12-28T10:00:00Z: CPU was at 91 % on 1 VM', 'autoscale is held up: the organization has no credits left']) expect(r.text).toContain(line);
    await close();
  });

  it('a range that cannot be is refused before anything is sent', async () => {
    const { client, sent, close } = await connect({ replicas: 1, autoscale: null });
    for (const edit of [{ autoscale: { min: 3, max: 2 } }, { autoscale: { min: 1, max: 11 } }, { autoscale: { min: 1, max: 2, cpu: 95 } }]) {
      expect((await callTool(client, 'app_deploy', { app_id: AID, ...edit })).isError).toBe(true);
    }
    expect(sent()).toEqual([]);
    await close();
  });

  it('an API that cannot do a range yet: an edit sends nothing, a create says why it made nothing', async () => {
    const says = 'autoscale is not available yet on this API: set replicas, a fixed number of VMs';
    const { client, sent, close } = await connect({ replicas: 1 }, { status: 400, json: { error: 'autoscale: not available yet; set `replicas`', code: 'bad_request' } });
    const edit = await callTool(client, 'app_deploy', { app_id: AID, autoscale: RANGE, port: 80 });
    expect([edit.isError, edit.text.includes(`${says}. Nothing was changed`), sent()]).toEqual([true, true, []]);
    const made = await callTool(client, 'app_deploy', { ...NEW, autoscale: RANGE });
    expect([made.isError, made.text.includes(`${says}. Nothing was created`)]).toEqual([true, true]);
    await close();
  });
});
