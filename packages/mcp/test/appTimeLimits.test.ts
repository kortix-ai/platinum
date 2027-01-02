// App tools for how long an app may take to start, and its release command to run, over the real
// MCP protocol against a route-table fetch.
import { describe, expect, it } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { callTool, connectServer, routeMock, type Route } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';

const AID = 'app_1';
/** An API that cannot set them does not show them either. */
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
    // As the API does: an edit of these alone queues no release, and its answer then names none.
    { method: 'PATCH', path: `/v1/apps/${AID}`, respond: (c) => {
      const queues = Object.keys(c.body as object).some((k) => !['name', 'start_timeout_minutes', 'release_timeout_minutes'].includes(k));
      return { json: app({ ...shown, redeploy_queued: queues, ...(queues ? { deployment } : {}) }) };
    } },
    { method: 'POST', path: `/v1/apps/${AID}/deploy`, respond: () => ({ status: 202, json: { queued: true, deployment } }) },
    { method: 'POST', path: '/v1/apps', respond: () => create },
  ]);
  const c = await connectServer(new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: m.fetch, retries: 0 }), { permissions: [...ALL_PERMISSIONS], toolsets: ['apps'] });
  await c.client.listTools();   // from here the client checks every answer against its tool's output schema
  return { ...c, sent: () => m.calls.filter((x) => x.method !== 'GET').map((x) => x.body) };
}
const NEW = { slug: 'web', port: 3000, source: { kind: 'image', image: 'nginx:1.27' } };

const BOTH = { start_timeout_minutes: 10, release_timeout_minutes: 30 }, USUAL = { start_timeout_minutes: null, release_timeout_minutes: null };

describe('app tools: time limits', () => {
  it('app_deploy sends them on a create and on an edit, null is the usual time, and app_get shows them', async () => {
    const { client, sent, close } = await connect(BOTH);
    // Alone they deploy nothing.
    for (const limits of [BOTH, USUAL]) {
      const r = await callTool(client, 'app_deploy', { app_id: AID, ...limits });
      expect([r.isError ?? false, (r.structuredContent as any).deployment, r.text.includes('nothing was deployed')]).toEqual([false, null, true]);
    }
    await callTool(client, 'app_deploy', { ...NEW, ...BOTH });
    expect(sent()).toEqual([BOTH, USUAL, { ...NEW, ...BOTH }]);
    const both = await callTool(client, 'app_deploy', { app_id: AID, port: 81, start_timeout_minutes: 10 });
    expect([(both.structuredContent as any).deployment.seq, sent().length]).toEqual([3, 4]);
    const r = await callTool(client, 'app_get', { app_id: AID });
    expect(r.structuredContent).toMatchObject(BOTH);
    expect(r.text).toContain('time to start: 10 min; for the release command: 30 min');
    await close();
  });

  it('what is no such number of minutes is refused before anything is sent', async () => {
    const { client, sent, close } = await connect(USUAL);
    for (const bad of [{ start_timeout_minutes: 16 }, { start_timeout_minutes: 0 }, { release_timeout_minutes: 31 }, { release_timeout_minutes: 1.5 }]) expect([bad, (await callTool(client, 'app_deploy', { app_id: AID, ...bad })).isError]).toEqual([bad, true]);
    expect(sent()).toEqual([]);
    expect((await callTool(client, 'app_get', { app_id: AID })).text).toContain('time to start: 3 min; for the release command: 5 min');
    await close();
  });

  it('an API that cannot set them yet: an edit sends nothing, a create says why it made nothing, or that one was left out', async () => {
    const start_timeout_minutes = 10, says = 'start_timeout_minutes is not available yet on this API: the app has 3 minutes to start';
    const refused = await connect({}, { status: 400, json: { error: 'start_timeout_minutes: not available yet; an app has 3 minutes to start, and a release command 5', code: 'bad_request' } });
    const edit = await callTool(refused.client, 'app_deploy', { app_id: AID, start_timeout_minutes, port: 80 });
    expect([edit.isError, edit.text.includes(`${says}. Nothing was changed`), refused.sent()]).toEqual([true, true, []]);
    const made = await callTool(refused.client, 'app_deploy', { ...NEW, start_timeout_minutes });
    expect([made.isError, made.text.includes(`${says}. Nothing was created`)]).toEqual([true, true]);
    await refused.close();
    const dropped = await connect({});
    const r = await callTool(dropped.client, 'app_deploy', { ...NEW, start_timeout_minutes });
    expect([r.isError ?? false, (r.structuredContent as any).note, r.text.includes(`[${says}]`)]).toEqual([false, says, true]);
    await dropped.close();
  });
});
