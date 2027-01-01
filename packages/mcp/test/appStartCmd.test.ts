// App tools for the commands of an app, over the real
// MCP protocol against a route-table fetch.
import { describe, expect, it } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { callTool, connectServer, routeMock, type Route } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';

const AID = 'app_1';
/** An API that cannot set the command does not show it either. */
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
    { method: 'PATCH', path: `/v1/apps/${AID}`, respond: () => ({ json: app({ ...shown, redeploy_queued: true, deployment }) }) },
    { method: 'POST', path: '/v1/apps', respond: () => create },
  ]);
  const c = await connectServer(new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: m.fetch, retries: 0 }), { permissions: [...ALL_PERMISSIONS], toolsets: ['apps'] });
  await c.client.listTools();   // from here the client checks every answer against its tool's output schema
  return { ...c, sent: () => m.calls.filter((x) => x.method !== 'GET').map((x) => x.body) };
}
const NEW = { slug: 'web', port: 3000, source: { kind: 'image', image: 'nginx:1.27' } };

describe('app tools: the start command', () => {
  it('app_deploy sends its words as given, and app_get shows it with credentials masked', async () => {
    const words = ['node', '', ' a  b ', '$HOME', 'two\nlines'];
    const { client, sent, close } = await connect({ start_cmd: ['worker', 'postgres://u:hunter2pw@db/x'] });
    for (const start_cmd of [words, null]) expect((await callTool(client, 'app_deploy', { app_id: AID, start_cmd })).isError).toBeFalsy();
    await callTool(client, 'app_deploy', { ...NEW, start_cmd: words });
    expect(sent()).toEqual([{ start_cmd: words }, { start_cmd: null }, { ...NEW, start_cmd: words }]);
    const r = await callTool(client, 'app_get', { app_id: AID });
    expect((r.structuredContent as any).start_cmd).toEqual(['worker', 'postgres://[redacted]@db/x']);
    expect(r.text).toContain('start_cmd: ["worker","postgres://[redacted]@db/x"]');
    expect(r.text + JSON.stringify(r.structuredContent)).not.toContain('hunter2pw');
    await close();
  });

  it('a command that names no program is refused before anything is sent', async () => {
    const { client, sent, close } = await connect({ start_cmd: null });
    for (const start_cmd of [[], [''], ['-x']]) expect((await callTool(client, 'app_deploy', { app_id: AID, start_cmd })).isError).toBe(true);
    expect(sent()).toEqual([]);
    await close();
  });

  it('an API that cannot set it yet: an edit sends nothing, a create says why it made nothing, or that the command was left out', async () => {
    const start_cmd = ['node', 'worker.js'], says = "start_cmd is not available yet on this API: the app starts with its image's own command";
    const refused = await connect({}, { status: 400, json: { error: 'start_cmd: not available yet; the app starts with the command its image names', code: 'bad_request' } });
    const edit = await callTool(refused.client, 'app_deploy', { app_id: AID, start_cmd, port: 80 });
    expect([edit.isError, edit.text.includes(`${says}. Nothing was changed`), refused.sent()]).toEqual([true, true, []]);
    const made = await callTool(refused.client, 'app_deploy', { ...NEW, start_cmd });
    expect([made.isError, made.text.includes(`${says}. Nothing was created`)]).toEqual([true, true]);
    expect((await callTool(refused.client, 'app_get', { app_id: AID })).text).toContain("start_cmd: the image's own");
    await refused.close();
    const dropped = await connect({});
    const r = await callTool(dropped.client, 'app_deploy', { ...NEW, start_cmd });
    expect([r.isError ?? false, (r.structuredContent as any).note, r.text.includes(`[${says}]`)]).toEqual([false, says, true]);
    await dropped.close();
  });
});

describe('app tools: how an app is asked whether it is well', () => {
  const words = ['pg_isready', '-q', ' a  b '];

  it('app_deploy sends a command, no path and no port as given; app_get says which it is, with credentials masked', async () => {
    const { client, sent, close } = await connect({ health_cmd: ['ask', 'postgres://u:hunter2pw@db/x'], start_cmd: null });
    for (const edit of [{ health_cmd: words }, { health_cmd: null }, { health_path: null }]) expect((await callTool(client, 'app_deploy', { app_id: AID, ...edit })).isError).toBeFalsy();
    const bot = { slug: 'bot', access_mode: 'none', source: NEW.source };
    expect((await callTool(client, 'app_deploy', { ...bot, health_cmd: words })).isError).toBeFalsy();
    expect((await callTool(client, 'app_deploy', { ...bot, access_mode: 'public' })).isError).toBe(true);
    expect(sent()).toEqual([{ health_cmd: words }, { health_cmd: null }, { health_path: null }, { ...bot, health_cmd: words }]);
    const r = await callTool(client, 'app_get', { app_id: AID });
    expect(r.text).toContain('health_cmd: ["ask","postgres://[redacted]@db/x"]');
    expect(r.text + JSON.stringify(r.structuredContent)).not.toContain('hunter2pw');
    await close();
    const runs = await connect({ health_cmd: null, start_cmd: null, healthPath: null, access_mode: 'none', url: '' });
    const seen = await callTool(runs.client, 'app_get', { app_id: AID });
    expect([seen.text.includes('health_path=none'), seen.text.includes('none: well while its program runs'), (seen.structuredContent as any).health_path]).toEqual([true, true, null]);
    await runs.close();
  });

  it('an API that cannot set it yet: an edit sends nothing, a create says why it made nothing', async () => {
    const says = 'health_cmd is not available yet on this API: the app is asked for its health_path';
    const { client, sent, close } = await connect({ start_cmd: null }, { status: 400, json: { error: 'health_cmd: not available yet; the app is asked for its health path', code: 'bad_request' } });
    const edit = await callTool(client, 'app_deploy', { app_id: AID, health_cmd: words, port: 80 });
    expect([edit.isError, edit.text.includes(`${says}. Nothing was changed`), sent()]).toEqual([true, true, []]);
    expect((await callTool(client, 'app_deploy', { ...NEW, health_cmd: words })).text).toContain(`${says}. Nothing was created`);
    await close();
  });
});
