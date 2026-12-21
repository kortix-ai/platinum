// App tools for custom domains, volumes and the release command, over the real
// MCP protocol against a route-table fetch.
import { describe, expect, it } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { callTool, connectServer, routeMock, type Route } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';
import { MAX_TEXT_BYTES } from '../src/output.js';
import { ERROR_META } from '../src/appTools.js';
import { normalizeHostname } from '../src/appDomainTools.js';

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
const domain = (over: Record<string, unknown> = {}) => ({
  id: 'dom_1', app_id: AID, hostname: 'a.example.com', status: 'pending', verified_at: null, created_at: '2026-12-21T01:00:00Z',
  checked_at: null, failing_since: null, reason: null,
  dns_instructions: {
    txt: { type: 'TXT', host: '_platinum-verify.a.example.com', value: 'platinum-verify=tok' },
    cname: { type: 'CNAME', host: 'a.example.com', target: 'web.apps.test' }, is_apex: false, apex_note: null,
  }, ...over,
});
const DNS = { txt: { host: '_platinum-verify.a.example.com', value: 'platinum-verify=tok' }, cname: { host: 'a.example.com', target: 'web.apps.test' }, is_apex: false, apex_note: null };

async function connect(routes: Route[]) {
  const m = routeMock(routes);
  const pt = new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: m.fetch, retries: 0 });
  const c = await connectServer(pt, { permissions: [...ALL_PERMISSIONS], toolsets: ['apps'] });
  await c.client.listTools();   // from here the client checks every answer against its tool's output schema
  return { m, ...c };
}

describe('app tools: custom domains', () => {
  const D = `/v1/apps/${AID}/domains`;

  it('add, list, verify and remove hit their routes, and a pending domain shows its DNS records', async () => {
    const done = domain({ status: 'verified', verified_at: '2026-12-21T02:00:00Z', checked_at: '2026-12-21T02:00:00Z' });
    const { m, client, close } = await connect([
      { method: 'GET', path: D, respond: () => ({ json: [domain()] }) },
      { method: 'POST', path: D, respond: () => ({ status: 201, json: domain() }) },
      { method: 'POST', path: `${D}/dom_1/verify`, respond: () => ({ json: done }) },
      { method: 'DELETE', path: `${D}/dom_1`, respond: () => ({ json: { id: 'dom_1', deleted: true } }) },
    ]);
    const added = await callTool(client, 'app_domain_add', { app_id: AID, hostname: 'A.Example.com.' });
    expect(added.text).toContain('needs TXT _platinum-verify.a.example.com = platinum-verify=tok');
    expect(added.text).toContain('needs CNAME a.example.com -> web.apps.test');
    expect((added.structuredContent as any).domain).toEqual({ domain_id: 'dom_1', hostname: 'a.example.com', status: 'pending', verified_at: null, failing_since: null, reason: null, dns: DNS });
    expect((await callTool(client, 'app_domains_list', { app_id: AID })).text).toContain('a.example.com (dom_1): pending');
    const verified = await callTool(client, 'app_domain_verify', { app_id: AID, domain_id: 'dom_1' });
    expect(verified.text).toBe('a.example.com (dom_1): verified, verified 2026-12-21T02:00:00Z');
    expect((verified.structuredContent as any).domain.dns).toBeNull();
    expect((await callTool(client, 'app_domain_remove', { app_id: AID, domain_id: 'dom_1' })).structuredContent).toEqual({ app_id: AID, domain_id: 'dom_1', deleted: true });
    expect(m.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`POST ${D}`, `GET ${D}`, `POST ${D}/dom_1/verify`, `DELETE ${D}/dom_1`]);
    expect(m.calls[0].body).toEqual({ hostname: 'a.example.com' });
    await close();
  });

  it('a suspended or failing domain says why, since when, and what records it needs', async () => {
    const since = '2026-12-20T00:00:00Z';
    for (const status of ['suspended', 'active']) {
      const { client, close } = await connect([{ method: 'GET', path: D, respond: () => ({ json: [domain({ status, verified_at: since, checked_at: since, failing_since: since, reason: { code: 'dns_not_pointed', message: 'API WORDS' } })] }) }]);
      const r = await callTool(client, 'app_domains_list', { app_id: AID });
      expect(r.text).toContain(`its DNS checks fail since ${since}\ndns_not_pointed: the hostname does not point at the app yet`);
      expect(r.text).toContain('needs CNAME a.example.com -> web.apps.test');
      expect(r.text).not.toContain('API WORDS');
      expect((r.structuredContent as any).domains[0]).toMatchObject({ status, failing_since: since, reason: 'dns_not_pointed', dns: DNS });
      await close();
    }
  });

  it('a verify whose records are not there yet names what is missing and where the records are', async () => {
    const seen = { details: { txt_found: [], cname_found: [], addresses_found: [] }, status: 'pending', failing_since: null, dns_instructions: domain().dns_instructions };
    const { client, close } = await connect([{ method: 'POST', path: `${D}/dom_1/verify`, respond: () => ({ status: 422, json: { error: 'API WORDS', code: 'txt_missing', ...seen } }) }]);
    const r = await callTool(client, 'app_domain_verify', { app_id: AID, domain_id: 'dom_1' });
    expect(r.isError).toBe(true);
    expect(r.text).toBe('Error: Error (422 txt_missing): its TXT record is not there yet: set the records app_domains_list shows, give DNS time, then verify again.');
    await close();
  });

  it('a hostname is normalized as the API does (trailing dot, IDN) and refused before any request when it cannot be one', async () => {
    expect(normalizeHostname('Bücher.Shop.')).toEqual({ hostname: 'xn--bcher-kva.shop' });
    const { m, client, close } = await connect([]);
    for (const h of ['https://a.example.com', 'localhost', '10.0.0.1', 'a_b.example.com', `${'a'.repeat(250)}.com`, 'app.test']) {
      expect((await callTool(client, 'app_domain_add', { app_id: AID, hostname: h })).isError).toBe(true);
    }
    expect(m.calls).toHaveLength(0);
    await close();
  });

  it('a list too long for one answer is cut, and says so', async () => {
    const { client, close } = await connect([{ method: 'GET', path: D, respond: () => ({ json: Array.from({ length: 100 }, () => domain({ hostname: `${'a'.repeat(600)}.com` })) }) }]);
    const r = await callTool(client, 'app_domains_list', { app_id: AID });
    for (const channel of [r.content, r.structuredContent]) expect(Buffer.byteLength(JSON.stringify(channel))).toBeLessThanOrEqual(MAX_TEXT_BYTES);
    expect((r.structuredContent as any).truncated).toBe(true);
    await close();
  });
});

describe('app tools: volumes and the release command', () => {
  it('app_deploy sends them on a create and on an edit, and app_get shows them, credentials masked', async () => {
    const given = { volumes: { '/data': 'my-vol', '/ref': { volume: 'vol_2', read_only: true } }, release_cmd: ['bun', 'migrate'] };
    const stored = { volumes: { '/data': { volume: 'vol_1' }, '/ref': { volume: 'vol_2', read_only: true, subdir: '/x' } }, release_cmd: ['migrate', 'postgres://u:hunter2pw@db/x'] };
    const { m, client, close } = await connect([
      { method: 'POST', path: '/v1/apps', respond: () => ({ status: 201, json: app({ ...stored, deployment: ref }) }) },
      { method: 'PATCH', path: `/v1/apps/${AID}`, respond: () => ({ json: app({ redeploy_queued: true, deployment: ref }) }) },
      { method: 'GET', path: `/v1/apps/${AID}`, respond: () => ({ json: { ...app(stored), deployments: [] } }) },
    ]);
    await callTool(client, 'app_deploy', { slug: 'web', port: 3000, source: { kind: 'image', image: 'nginx:1.27' }, ...given });
    await callTool(client, 'app_deploy', { app_id: AID, ...given });
    await callTool(client, 'app_deploy', { app_id: AID, volumes: null, release_cmd: null });
    expect(m.calls.map((c) => c.body)).toEqual([{ slug: 'web', port: 3000, source: { kind: 'image', image: 'nginx:1.27' }, ...given }, given, { volumes: null, release_cmd: null }]);
    const r = await callTool(client, 'app_get', { app_id: AID });
    expect(r.structuredContent).toMatchObject({ volumes: stored.volumes, release_cmd: ['migrate', 'postgres://[redacted]@db/x'] });
    expect(r.text).toContain('volumes: /data=vol_1, /ref=vol_2/x (read-only)');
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
        { method: 'POST', path: `/v1/apps/${AID}/deploy`, respond: () => { const d = { id: 'dpl_3', seq: 3, status: 'failed', ...ran }; return { status: 502, json: { ...d, error: 'x', deployment: d } }; } },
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
