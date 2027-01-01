// App tools for a port of an app beside its main one, over the real
// MCP protocol against a route-table fetch.
import { describe, expect, it } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { callTool, connectServer, routeMock, type Route } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';

const AID = 'app_1';
/** An API that cannot set one does not show any either. */
const app = (over: Record<string, unknown> = {}) => ({
  id: AID, orgId: 'org_1', slug: 'web', name: null, source: { kind: 'image', image: 'nginx:1.27' }, port: 3000, healthPath: '/', health_allow_auth: false,
  cpu: null, ramMb: null, diskGb: null, region: null, currentDeploymentId: 'dpl_1', currentSandboxId: 'sbx_1', state: 'running', health: 'healthy',
  url: 'https://web.apps.test/', runtime_env: {}, build_env: {}, buildEnv: {}, access_mode: 'public', has_access_secret: false, sleep_after_minutes: null,
  auto_deploy: true, auto_deploy_paused_by: null, stopped_at: null, volumes: {}, release_cmd: null, start_cmd: null, deployments: [],
  createdAt: '2026-12-21T00:00:00Z', createdBy: null, updatedAt: '2026-12-21T00:00:00Z', deletedAt: null, ...over,
});
const deployment = { id: 'dpl_3', seq: 3, status: 'queued' };
async function connect(shown: Record<string, unknown>, create: ReturnType<Route['respond']> = { status: 201, json: app({ ...shown, deployment }) }) {
  const m = routeMock([
    { method: 'GET', path: `/v1/apps/${AID}`, respond: () => ({ json: app(shown) }) },
    { method: 'PATCH', path: `/v1/apps/${AID}`, respond: () => ({ json: app({ ...shown, redeploy_queued: true, deployment }) }) },
    { method: 'POST', path: '/v1/apps', respond: () => create },
  ]);
  const c = await connectServer(new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: m.fetch, retries: 0 }), { permissions: [...ALL_PERMISSIONS], toolsets: ['apps'] });
  await c.client.listTools();   // from here the client checks every answer against its tool's output schema
  return { ...c, sent: () => m.calls.filter((x) => x.method !== 'GET').map((x) => x.body) };
}
const NEW = { slug: 'web', port: 3000, source: { kind: 'image', image: 'nginx:1.27' } };

const SHOWN = { ports: { admin: 9000 }, port_urls: { admin: 'https://web--admin.apps.test/' } };

describe('app tools: another port', () => {
  it('app_deploy sends it on a create and on an edit, null takes it off, and app_get shows it with its address', async () => {
    const { client, sent, close } = await connect(SHOWN);
    for (const ports of [{ admin: 9000 }, null]) expect((await callTool(client, 'app_deploy', { app_id: AID, ports })).isError).toBeFalsy();
    await callTool(client, 'app_deploy', { ...NEW, ports: { admin: 9000 } });
    expect(sent()).toEqual([{ ports: { admin: 9000 } }, { ports: null }, { ...NEW, ports: { admin: 9000 } }]);
    const r = await callTool(client, 'app_get', { app_id: AID });
    expect(r.structuredContent).toMatchObject(SHOWN);
    expect(r.text).toContain('ports: admin=9000 at https://web--admin.apps.test/');
    await close();
  });

  it('two of them, or no port number, are refused before anything is sent', async () => {
    const { client, sent, close } = await connect({ ports: {}, port_urls: {} });
    for (const ports of [{ a: 1, b: 2 }, { a: 0 }, { a: '9000' }, { a: 65536 }]) expect((await callTool(client, 'app_deploy', { app_id: AID, ports })).isError).toBe(true);
    expect(sent()).toEqual([]);
    expect((await callTool(client, 'app_get', { app_id: AID })).text).toContain('ports: none');
    await close();
  });

  it('an API that cannot set it yet: an edit sends nothing, a create says why it made nothing, or that it was left out', async () => {
    const ports = { admin: 9000 }, says = 'ports is not available yet on this API: the app answers on its main port';
    const refused = await connect({}, { status: 400, json: { error: 'ports: not available yet; the app answers on its main port', code: 'bad_request' } });
    const edit = await callTool(refused.client, 'app_deploy', { app_id: AID, ports, port: 80 });
    expect([edit.isError, edit.text.includes(`${says}. Nothing was changed`), refused.sent()]).toEqual([true, true, []]);
    const made = await callTool(refused.client, 'app_deploy', { ...NEW, ports });
    expect([made.isError, made.text.includes(`${says}. Nothing was created`)]).toEqual([true, true]);
    await refused.close();
    const dropped = await connect({});
    const r = await callTool(dropped.client, 'app_deploy', { ...NEW, ports });
    expect([r.isError ?? false, (r.structuredContent as any).note, r.text.includes(`[${says}]`)]).toEqual([false, says, true]);
    const none = await callTool(dropped.client, 'app_deploy', { ...NEW, ports: {} });
    expect((none.structuredContent as any).note).toBeUndefined();
    await dropped.close();
  });
});
