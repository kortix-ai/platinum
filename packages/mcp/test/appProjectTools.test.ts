// Project tools, over the real MCP protocol against a route-table fetch.
import { describe, expect, it } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { callTool, connectServer, routeMock, type Route } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';

const P = '/v1/apps/projects', ID = 'prj_1';
const API = { id: 'app_1', slug: 'api', name: null }, WEB = { id: 'app_2', slug: 'web', name: null };
const shop = { id: ID, name: 'Shop', runtime_env: { MODE: { secret: false, value: 'PLAINVALUE' }, TOKEN: { secret: true } }, build_env: {}, created_at: '2026-12-28T00:00:00Z', created_by: null, updated_at: '2026-12-28T00:00:00Z' };
const waits = { ...shop, apps: [{ ...API, changes_not_deployed: true }, { ...WEB, changes_not_deployed: false }] };

async function connect(routes: Route[]) {
  const m = routeMock(routes);
  const c = await connectServer(new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: m.fetch, retries: 0 }), { permissions: [...ALL_PERMISSIONS], toolsets: ['apps'] });
  await c.client.listTools();   // from here the client checks every answer against its tool's output schema
  return { ...c, sent: () => m.calls.map((x) => [x.method, x.path, x.body]) };
}
const said = (r: any) => r.text + JSON.stringify(r.structuredContent ?? null);

describe('app tools: projects', () => {
  it('list and get name the apps and the keys, never a value', async () => {
    const { client, close } = await connect([
      // The second as an API shows it that takes no app into one yet, and shares nothing.
      { method: 'GET', path: P, respond: () => ({ json: [{ ...shop, apps: [API, WEB] }, { id: 'prj_2', name: 'Bare' }] }) },
      { method: 'GET', path: `${P}/${ID}`, respond: () => ({ json: waits }) },
    ]);
    const list = await callTool(client, 'app_projects_list'), get = await callTool(client, 'app_project_get', { project_id: ID });
    expect(list.text).toBe('prj_1  Shop  apps: api (app_1), web (app_2)\nprj_2  Bare  apps: none');
    expect(get.text).toContain('runtime_env: MODE, TOKEN (secret)');
    expect(get.text).toContain('not deployed yet to: api. app_project_deploy deploys them');
    expect(said(list) + said(get)).not.toContain('PLAINVALUE');
    await close();
  });

  it('an env edit sends only the keys named and says which apps wait for it', async () => {
    const { client, sent, close } = await connect([{ method: 'PATCH', path: `${P}/${ID}`, respond: () => ({ json: waits }) }]);
    const r = await callTool(client, 'app_project_env', { project_id: ID, set: { MODE: 'PLAINVALUE', TOKEN: { value: 'hunter2pw', secret: true } }, unset: ['OLD'] });
    expect(sent()).toEqual([['PATCH', `${P}/${ID}`, { env_mode: 'merge', runtime_env: { MODE: { value: 'PLAINVALUE' }, TOKEN: { value: 'hunter2pw', secret: true }, OLD: null } }]]);
    expect(r.structuredContent as any).toEqual({ project_id: ID, target: 'runtime', keys: { MODE: 'plain', TOKEN: 'secret' }, not_deployed_to: ['app_1'], truncated: false });
    expect(said(r)).not.toMatch(/PLAINVALUE|hunter2pw/);
    for (const bad of [{}, { set: { A: '1' }, unset: ['A'] }]) expect((await callTool(client, 'app_project_env', { project_id: ID, ...bad })).isError).toBe(true);
    expect(sent().length).toBe(1);
    await close();
  });

  it('save creates or renames, delete says a project with apps is kept', async () => {
    const { client, sent, close } = await connect([
      { method: 'POST', path: P, respond: () => ({ status: 201, json: { ...shop, apps: [] } }) },
      { method: 'PATCH', path: `${P}/${ID}`, respond: () => ({ json: { ...waits, name: 'Shop 2' } }) },
      { method: 'DELETE', path: `${P}/${ID}`, respond: () => ({ status: 409, json: { error: 'API WORDS', code: 'project_has_apps', apps: ['api'] } }) },
    ]);
    expect((await callTool(client, 'app_project_save', { name: 'Shop' })).structuredContent as any).toEqual({ project_id: ID, name: 'Shop', created: true });
    expect((await callTool(client, 'app_project_save', { project_id: ID, name: 'Shop 2' })).structuredContent as any).toEqual({ project_id: ID, name: 'Shop 2', created: false });
    const kept = await callTool(client, 'app_project_delete', { project_id: ID });
    expect([kept.isError, kept.text.includes('still has apps'), kept.text.includes('API WORDS')]).toEqual([true, true, false]);
    expect(sent().map((c) => c[2] ?? null)).toEqual([{ name: 'Shop' }, { name: 'Shop 2' }, null]);
    await close();
  });

  it('deploy names what went and what was refused, by its code, and is an error when any was', async () => {
    const went = { app_id: 'app_1', slug: 'api', deployment: { id: 'dpl_1', seq: 4, status: 'queued' } }, no = { app_id: 'app_2', slug: 'web', error: 'API WORDS', code: 'volume_not_found' };
    for (const [status, deployments, refused, isError] of [[200, [], [], false], [202, [went], [], false], [202, [went], [no], true], [409, [], [no], true]] as const) {
      const { client, close } = await connect([{ method: 'POST', path: `${P}/${ID}/deploy`, respond: () => ({ status, json: { deployments, refused } }) }]);
      const r = await callTool(client, 'app_project_deploy', { project_id: ID });
      expect([r.isError ?? false, r.text.includes('release 4 (dpl_1): queued'), r.text.includes('NOT deployed, web (app_2): a volume named'), r.text.includes('nothing to deploy'), said(r).includes('API WORDS')])
        .toEqual([isError, deployments.length > 0, refused.length > 0, status === 200, false]);
      await close();
    }
  });

  it('a deploy that did the most for one call says where to go on, and goes on there', async () => {
    const asked: (string | null)[] = [];
    const { client, close } = await connect([{ method: 'POST', path: `${P}/${ID}/deploy`, respond: (c) => { asked.push(c.query.after ?? null); return { status: 202, json: { deployments: [], refused: [], ...(asked.length === 1 ? { not_asked: 7, next: 'web' } : {}) } }; } }]);
    const r = await callTool(client, 'app_project_deploy', { project_id: ID }), { next } = r.structuredContent as any;
    expect([next, r.text.includes('7 more apps were not asked yet, call it again with after: web')]).toEqual(['web', true]);
    await callTool(client, 'app_project_deploy', { project_id: ID, after: next });
    expect(asked).toEqual([null, 'web']);
    await close();
  });

  it('app_deploy puts an app in a project and takes it out, and deploys nothing for that alone', async () => {
    const app = { id: 'app_1', slug: 'api', name: null, state: 'running', health: 'healthy', url: 'https://api.apps.test/', runtime_env: {}, build_env: {}, project_id: null, deployments: [] };
    const { client, sent, close } = await connect([
      { method: 'GET', path: '/v1/apps/app_1', respond: () => ({ json: app }) },
      { method: 'PATCH', path: '/v1/apps/app_1', respond: () => ({ json: { ...app, redeploy_queued: false } }) },
    ]);
    for (const project_id of [ID, null]) expect((await callTool(client, 'app_deploy', { app_id: 'app_1', project_id })).text).toContain('saved project_id of app_1 (api) at https://api.apps.test/; nothing was deployed');
    expect(sent().filter((c) => c[0] !== 'GET').map((c) => c[2])).toEqual([{ project_id: ID }, { project_id: null }]);
    await close();
  });

  it('an API from before projects is told apart, and an app is not changed there', async () => {
    const old = { id: 'app_1', slug: 'api', name: null, state: 'running', health: 'healthy', url: '', runtime_env: {}, build_env: {} };
    const { client, sent, close } = await connect([
      { method: 'GET', path: P, respond: () => ({ status: 404, json: { error: 'app not found', code: 'not_found' } }) },
      { method: 'GET', path: '/v1/apps/app_1', respond: () => ({ json: old }) },
      { method: 'POST', path: '/v1/apps', respond: () => ({ status: 201, json: old }) },
    ]);
    expect((await callTool(client, 'app_projects_list')).text).toContain('this API has no projects yet');
    const edit = await callTool(client, 'app_deploy', { app_id: 'app_1', project_id: ID });
    expect([edit.isError, edit.text.includes('project_id is not available yet on this API'), sent().some((c) => c[0] === 'PATCH')]).toEqual([true, true, false]);
    expect(((await callTool(client, 'app_deploy', { slug: 'api', port: 80, project_id: ID })).structuredContent as any).note).toContain('project_id is not available yet');
    await close();
  });
});
