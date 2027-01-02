// App tools for the login of an image's registry, over the real MCP protocol against a route-table fetch.
import { expect, it } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { callTool, connectServer, routeMock } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';

const image = 'r.example.com/acme/web:1', token = 'giga-mark';
const app = {
  id: 'app_1', orgId: 'org_1', slug: 'web', name: null, source: { kind: 'image', image, username: 'robot', has_token: true }, port: 3000, healthPath: '/', health_allow_auth: false,
  cpu: null, ramMb: null, diskGb: null, region: null, currentDeploymentId: 'dpl_1', currentSandboxId: 'sbx_1', state: 'running', health: 'healthy',
  url: 'https://web.apps.test/', runtime_env: {}, build_env: {}, buildEnv: {}, access_mode: 'public', has_access_secret: false, sleep_after_minutes: null,
  auto_deploy: true, auto_deploy_paused_by: null, stopped_at: null, volumes: {}, release_cmd: null, start_cmd: null, deployments: [],
  createdAt: '2026-12-21T00:00:00Z', createdBy: null, updatedAt: '2026-12-21T00:00:00Z', deletedAt: null,
};

it('app_deploy sends the login as given, app_get says who it is, and no answer or refusal says the token', async () => {
  let refuse = false;
  const change = () => (refuse ? { status: 400, json: { error: `bad ${token}`, code: 'bad_source' } } : { status: 200, json: { ...app, deployment: { id: 'dpl_3', seq: 3, status: 'queued' } } });
  const m = routeMock([
    { method: 'GET', path: '/v1/apps/app_1', respond: () => ({ json: app }) },
    { method: 'PATCH', path: '/v1/apps/app_1', respond: change }, { method: 'POST', path: '/v1/apps/app_1/deploy', respond: change }, { method: 'POST', path: '/v1/apps', respond: change },
  ]);
  const { client, close } = await connectServer(new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: m.fetch, retries: 0 }), { permissions: [...ALL_PERMISSIONS], toolsets: ['apps'] });
  const said: string[] = [], call = async (name: string, args: object) => { const r = await callTool(client, name, args as any); said.push(JSON.stringify(r)); return r; };
  const source = { kind: 'image', image, username: 'robot', token };
  expect((await call('app_deploy', { slug: 'web', port: 3000, source })).isError).toBeFalsy();
  expect((await call('app_deploy', { app_id: 'app_1', source })).isError).toBeFalsy();
  expect((await call('app_deploy', { app_id: 'app_1', source: { kind: 'image', image, token: null } })).isError).toBeFalsy();
  const sent = m.calls.filter((c) => c.method !== 'GET').map((c) => (c.body as any).source);
  expect(sent).toEqual([source, source, { kind: 'image', image, token: null }]);
  expect((await call('app_get', { app_id: 'app_1' })).text).toContain(`image ${image} (signs in as robot, its password is stored)`);
  refuse = true;
  expect((await call('app_deploy', { app_id: 'app_1', source })).isError).toBe(true);
  expect((await call('app_deploy', { app_id: 'app_1', source: { ...source, token: `${token}${'x'.repeat(5000)}` } })).isError).toBe(true);
  expect(said.join('')).not.toContain(token);
  await close();
});

it('app_deploy removes the login without naming an image, deploys nothing, and says when an API from before refused it', async () => {
  let refused: object | null = null;
  const m = routeMock([
    { method: 'PATCH', path: '/v1/apps/app_1', respond: () => (refused ? { status: 400, json: refused } : { status: 200, json: { ...app, source: { kind: 'image', image, has_token: false }, redeploy_queued: false } }) },
  ]);
  const { client, close } = await connectServer(new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: m.fetch, retries: 0 }), { permissions: [...ALL_PERMISSIONS], toolsets: ['apps'] });
  const source = { kind: 'image', token: null }, remove = () => callTool(client, 'app_deploy', { app_id: 'app_1', source } as any);
  expect((await remove()).text).toContain('saved source of app_1 (web) at https://web.apps.test/; nothing was deployed');
  expect(m.calls.map((c) => [c.method, c.body as any])).toEqual([['PATCH', { source }]]);
  for (const [body, said] of [
    [{ error: 'source.image: Invalid input: expected string, received undefined', code: 'bad_request' }, 'cannot remove an image login without its image yet. Nothing was changed'],
    [{ error: 'x', code: 'no_image_login' }, 'the app has no image login to remove: nothing was changed'],
  ] as const) {
    refused = body;
    const r = await remove();
    expect([r.isError, r.text.includes(said)]).toEqual([true, true]);
  }
  // Without an image there is nothing else it can mean.
  const sent = m.calls.length;
  expect((await callTool(client, 'app_deploy', { app_id: 'app_1', source: { kind: 'image' } } as any)).isError).toBe(true);
  expect(m.calls.length).toBe(sent);
  await close();
});

it('app_deploy says when an API from before drops the login', async () => {
  let kept: object = { kind: 'image', image };
  const answer = () => ({ json: { ...app, source: kept, redeploy_queued: true, deployment: { id: 'dpl_3', seq: 3, status: 'queued' } } });
  const m = routeMock([{ method: 'PATCH', path: '/v1/apps/app_1', respond: answer }, { method: 'POST', path: '/v1/apps', respond: answer }, { method: 'GET', path: '/v1/apps/app_1', respond: answer },
    { method: 'GET', path: '/v1/apps/app_1/deployments/dpl_3', respond: () => ({ json: { id: 'dpl_3', seq: 3, status: 'failed', errorMessage: 'x' } }) }]);
  const { client, close } = await connectServer(new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: m.fetch, retries: 0 }), { permissions: [...ALL_PERMISSIONS], toolsets: ['apps'] });
  const login = { kind: 'image', image, username: 'robot', token };
  const note = async (source: object) => Promise.all([{ app_id: 'app_1', source }, { slug: 'web', port: 3000, source }].map(async (args) => (await callTool(client, 'app_deploy', args as any)).structuredContent?.note));
  const said = expect.stringContaining('image logins are not available yet on this API');
  expect(await note(login)).toEqual([said, said]);
  expect(await note({ kind: 'image', image })).toEqual([undefined, undefined]);
  // Waited for, the release fails for want of it: the error says why.
  const errors = async () => Promise.all([{ app_id: 'app_1' }, { slug: 'web', port: 3000 }].map(async (args) => (await callTool(client, 'app_deploy', { ...args, source: login, wait: true } as any)).text));
  const why = [expect.stringMatching(/did not go live.*image logins are not available yet on this API/), expect.stringMatching(/did not go live.*image logins are not available yet on this API/)];
  expect(await errors()).toEqual(why);
  kept = app.source;
  for (const text of await errors()) expect(text).not.toContain('image logins');
  expect(await note(login)).toEqual([undefined, undefined]);
  await close();
});
