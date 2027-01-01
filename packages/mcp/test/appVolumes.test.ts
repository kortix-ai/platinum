// App tools and volumes, over the real MCP protocol against a route-table fetch.
import { describe, expect, it } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { callTool, connectServer, routeMock, type Route } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';

const AID = 'app_1';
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

describe('app tools: volumes', () => {
  it('app_deploy sends them on a create and on an edit, and app_get shows them', async () => {
    const volumes = { '/data': 'my-vol', '/ref': { volume: 'vol_2', read_only: true } };
    const stored = { '/data': { volume: 'vol_1' }, '/ref': { volume: 'vol_2', read_only: true, subdir: '/x' } };
    const { m, client, close } = await connect([
      { method: 'POST', path: '/v1/apps', respond: () => ({ status: 201, json: app({ volumes: stored, deployment: ref }) }) },
      { method: 'PATCH', path: `/v1/apps/${AID}`, respond: () => ({ json: app({ redeploy_queued: true, deployment: ref }) }) },
      { method: 'GET', path: `/v1/apps/${AID}`, respond: () => ({ json: { ...app({ volumes: stored }), deployments: [] } }) },
    ]);
    await callTool(client, 'app_deploy', { slug: 'web', port: 3000, source: { kind: 'image', image: 'nginx:1.27' }, volumes });
    for (const edit of [volumes, null]) await callTool(client, 'app_deploy', { app_id: AID, volumes: edit });
    // Each is one request: volumes are part of a release, and the edit queued it.
    expect(m.calls.map((c) => [c.method, c.body])).toEqual([
      ['POST', { slug: 'web', port: 3000, source: { kind: 'image', image: 'nginx:1.27' }, volumes }], ['PATCH', { volumes }], ['PATCH', { volumes: null }],
    ]);
    const r = await callTool(client, 'app_get', { app_id: AID });
    expect((r.structuredContent as any).volumes).toEqual(stored);
    expect(r.text).toContain('volumes: /data=vol_1, /ref=vol_2/x (read-only)');
    await close();
  });

  it('takes what the API takes: 64 mounts and its path lengths, and an app with 17 mounts can be edited', async () => {
    const mounts = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`/m${i}`, { volume: `vol_${i}`, read_only: true }]));
    const long = { [`/${'d'.repeat(1023)}`]: { volume: 'vol_1', read_only: true, subdir: `/${'s'.repeat(4095)}` } };
    const { m, client, close } = await connect([{ method: 'PATCH', path: `/v1/apps/${AID}`, respond: () => ({ json: app({ redeploy_queued: true, deployment: ref }) }) }]);
    for (const volumes of [mounts(17), mounts(64), long]) {
      expect((await callTool(client, 'app_deploy', { app_id: AID, volumes })).isError).toBeFalsy();
      expect(m.calls[m.calls.length - 1].body).toEqual({ volumes });
    }
    const n = m.calls.length;
    const over = await callTool(client, 'app_deploy', { app_id: AID, volumes: mounts(65) }).catch((e) => ({ isError: true, text: String(e.message) }));
    expect(over.isError).toBe(true);
    expect(over.text).toContain('at most 64 mounts');
    expect(m.calls).toHaveLength(n);
    await close();
  });

  it('app_get says so when it does not show every mount, in both channels, and only then', async () => {
    const mounts = (n: number, dir: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`/m${i}`, { volume: `vol_${i}`, subdir: `/${'s'.repeat(dir)}` }]));
    // All shown; cut in the text alone; cut in both.
    for (const [volumes, inText, inData] of [[mounts(17, 10), false, false], [mounts(64, 400), true, false], [mounts(64, 4000), true, true]] as const) {
      const { client, close } = await connect([{ method: 'GET', path: `/v1/apps/${AID}`, respond: () => ({ json: { ...app({ volumes }), deployments: [] } }) }]);
      const r = await callTool(client, 'app_get', { app_id: AID });
      const data = r.structuredContent as any, n = Object.keys(volumes).length;
      expect(r.text.startsWith(`[NOT all volumes are shown: the app has ${n} mounts.`)).toBe(inText);
      expect(data.volumes_cut).toBe(inData);
      expect(Object.keys(data.volumes).length === n).toBe(!inData);
      for (const channel of [r.content, data]) expect(Buffer.byteLength(JSON.stringify(channel))).toBeLessThanOrEqual(50_000);
      await close();
    }
  });

  it('a refused mount says what to do, and which scope is missing', async () => {
    const cases: Array<[number, Record<string, unknown>, string]> = [
      [400, { code: 'volume_not_shared', volume: 'vol_1' }, 'mount this one with read_only'],
      [404, { code: 'volume_not_found', volume: 'vol_1' }, 'a volume named in volumes does not exist'],
      [403, { code: 'insufficient_scope', required: 'volumes:write' }, 'lacks the volumes:write scope'],
    ];
    for (const [status, body, says] of cases) {
      const { client, close } = await connect([{ method: 'PATCH', path: `/v1/apps/${AID}`, respond: () => ({ status, json: { error: 'x', ...body } }) }]);
      const r = await callTool(client, 'app_deploy', { app_id: AID, volumes: { '/data': 'my-vol' } });
      expect(r.isError).toBe(true);
      expect(r.text).toContain(says);
      await close();
    }
  });
});
