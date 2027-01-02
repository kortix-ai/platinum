// App tools for the release command, over the real
// MCP protocol against a route-table fetch.
import { describe, expect, it } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { callTool, connectServer, routeMock, type Route } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';
import { ERROR_META } from '../src/appTools.js';

const AID = 'app_1';
const MAY = 'Its release command may have run: check what it did before a deploy runs it again.';
const app = (over: Record<string, unknown> = {}) => ({
  id: AID, orgId: 'org_1', slug: 'web', name: null, source: { kind: 'image', image: 'nginx:1.27' }, port: 3000, healthPath: '/', health_allow_auth: false,
  cpu: null, ramMb: null, diskGb: null, region: null, currentDeploymentId: 'dpl_1', currentSandboxId: 'sbx_1', state: 'running', health: 'healthy',
  url: 'https://web.apps.test/', runtime_env: {}, build_env: {}, buildEnv: {}, access_mode: 'public', has_access_secret: false, sleep_after_minutes: null,
  auto_deploy: true, auto_deploy_paused_by: null, stopped_at: null, volumes: {}, release_cmd: null,
  createdAt: '2026-12-21T00:00:00Z', createdBy: null, updatedAt: '2026-12-21T00:00:00Z', deletedAt: null, ...over,
});
const ref = { id: 'dpl_3', seq: 3, status: 'queued' };
async function connect(routes: Route[]) {
  const m = routeMock(routes);
  const pt = new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: m.fetch, retries: 0 });
  const c = await connectServer(pt, { permissions: [...ALL_PERMISSIONS], toolsets: ['apps'] });
  await c.client.listTools();   // from here the client checks every answer against its tool's output schema
  return { m, ...c };
}

describe('app tools: the release command', () => {
  it('app_deploy sends it, and app_get shows it with credentials masked', async () => {
    const release_cmd = ['migrate', 'postgres://u:hunter2pw@db/x'];
    const { m, client, close } = await connect([
      { method: 'PATCH', path: `/v1/apps/${AID}`, respond: () => ({ json: app({ redeploy_queued: true, deployment: ref }) }) },
      { method: 'GET', path: `/v1/apps/${AID}`, respond: () => ({ json: { ...app({ release_cmd }), deployments: [] } }) },
    ]);
    for (const cmd of [['bun', 'migrate'], null]) await callTool(client, 'app_deploy', { app_id: AID, release_cmd: cmd });
    expect(m.calls.map((c) => c.body)).toEqual([{ release_cmd: ['bun', 'migrate'] }, { release_cmd: null }]);
    const r = await callTool(client, 'app_get', { app_id: AID });
    expect((r.structuredContent as any).release_cmd).toEqual(['migrate', 'postgres://[redacted]@db/x']);
    expect(r.text).toContain('release_cmd: ["migrate","postgres://[redacted]@db/x"]');
    expect(r.text + JSON.stringify(r.structuredContent)).not.toContain('hunter2pw');
    await close();
  });

  it('every answer that ended a release says when its command may have run, and says nothing when it did not', async () => {
    for (const ran of [{ release_cmd_may_have_run: true }, {}]) {
      const { client, close } = await connect([
        { method: 'POST', path: `/v1/apps/${AID}/stop`, respond: () => ({ json: { id: AID, op: 'stop', state: 'stopped', sandbox: null, ...ran } }) },
        { method: 'POST', path: `/v1/apps/${AID}/rollback`, respond: () => ({ status: 202, json: { queued: true, rolling_back_to: 1, deployment: ref, ...ran } }) },
        { method: 'DELETE', path: `/v1/apps/${AID}`, respond: () => ({ json: { id: AID, state: 'deleted', ...ran } }) },
        { method: 'POST', path: `/v1/apps/${AID}/deploy`, respond: () => ({ status: 202, json: { queued: true, deployment: ref } }) },
        { method: 'GET', path: `/v1/apps/${AID}/deployments/${ref.id}`, respond: () => ({ json: { ...ref, status: 'failed', errorMessage: 'x', ...ran } }) },
      ]);
      for (const [tool, args] of [['app_lifecycle', { action: 'stop' }], ['app_rollback', {}], ['app_delete', {}], ['app_deploy', { wait: true }]] as const) {
        const r = await callTool(client, tool, { app_id: AID, ...args });
        const data = (r as any)._meta?.[ERROR_META] ?? r.structuredContent;
        expect(r.text.includes(MAY)).toBe('release_cmd_may_have_run' in ran);
        expect(data.release_cmd_may_have_run).toBe('release_cmd_may_have_run' in ran ? true : undefined);
      }
      await close();
    }
  });
});
