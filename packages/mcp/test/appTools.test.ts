// App tools driven through the real MCP protocol against a route-table fetch:
// which groups register what, what each call sends (env edits: only the keys
// named, env_mode merge), and what never comes back: env values, the webhook
// secret, git URL credentials, and the API's free text (release error messages,
// reflected error answers).
import { describe, expect, it } from 'bun:test';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { AppDeploymentNotLiveError, Platinum } from '@platinum-dev/sdk';
import { callTool, connectServer, routeMock, type Route } from './helpers.js';
import { ALL_PERMISSIONS, ALL_TOOLSETS, type Permission } from '../src/server.js';
import { MAX_TEXT_BYTES } from '../src/output.js';
import { ERROR_META, appError, fitStructured, logPart, repoUrlProblem, scrubLogText, scrubRepoUrl } from '../src/appTools.js';

const pt = (f: typeof fetch) => new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: f, retries: 0 });
const AID = 'app_1';

// Values that must never reach a tool result.
const SECRET = 'topsecret-value-123';
const PLAIN = 'plain-value-456';
const STORED_PLAIN = 'stored-plain-789';
const HOOK_SECRET = 'webhook-secret-abc';
const URL_PASS = 'urlpass-xyz';

const app = (over: Record<string, unknown> = {}) => ({
  id: AID, orgId: 'org_1', slug: 'web', name: null, source: { kind: 'git', repo: 'https://github.com/o/r', ref: 'main', has_token: false },
  port: 3000, healthPath: '/', health_allow_auth: false, cpu: null, ramMb: null, diskGb: null, region: null,
  currentDeploymentId: 'dpl_1', currentSandboxId: 'sbx_1', state: 'running', health: 'healthy', url: 'https://web.apps.test/',
  runtime_env: { OLD_PLAIN: { secret: false, value: STORED_PLAIN }, OLD_SECRET: { secret: true } },
  build_env: {}, buildEnv: {}, access_mode: 'public', has_access_secret: false, sleep_after_minutes: null,
  auto_deploy: true, auto_deploy_paused_by: null, stopped_at: null, deletedAt: null, volumes: {}, release_cmd: null,
  createdAt: '2026-12-21T00:00:00Z', createdBy: null, updatedAt: '2026-12-21T00:00:00Z',
  ...over,
});
const detail = (over: Record<string, unknown> = {}) => app({
  deployments: [{
    id: 'dpl_2', appId: AID, orgId: 'org_1', seq: 2, status: 'failed', trigger: 'push', source: { kind: 'image', image: 'nginx:1.27' },
    templateId: null, sandboxId: null, createdAt: '2026-12-21T01:00:00Z', createdBy: null, env_snapshot: {}, commit: null, rollback_of: null,
    steps: [{ name: 'build', status: 'failed', started_at: '2026-12-21T01:00:00Z', finished_at: null }], started_at: null, finished_at: null,
    duration_ms: null, can_rollback: false,
    errorMessage: `npm ci failed: TOKEN=${SECRET}`, error: { code: 'build_failed', step: 'build', message: `npm ci failed: TOKEN=${SECRET}`, hint: null },
  }],
  git_webhook: { path: `/v1/apps/${AID}/git-push`, secret: HOOK_SECRET, content_type: 'application/json', events: ['push'] },
  ...over,
});
const ref = { id: 'dpl_3', seq: 3, status: 'queued' };
/** Its release `d` as it ended, which a tool that waits reads by its id. */
const endedAs = (d: Record<string, unknown>, id = AID): Route => ({ method: 'GET', path: `/v1/apps/${id}/deployments/${d.id}`, respond: () => ({ json: d }) });
async function connect(routes: Route[], permissions: Permission[] = [...ALL_PERMISSIONS]) {
  const m = routeMock(routes);
  const c = await connectServer(pt(m.fetch), { permissions, toolsets: ['apps'] });
  await c.client.listTools();   // from here the client checks every answer against its tool's output schema
  return { m, ...c };
}
/** What an error result says as data. */
const errorOf = (r: unknown) => (r as any)._meta[ERROR_META];
const leaks = (r: { text: string; structuredContent?: unknown }) =>
  [SECRET, PLAIN, STORED_PLAIN, HOOK_SECRET, URL_PASS].filter((s) => r.text.includes(s) || JSON.stringify([r.structuredContent, (r as any)._meta]).includes(s));

const bytes = (v: unknown) => Buffer.byteLength(typeof v === 'string' ? v : JSON.stringify(v), 'utf8');
type Answer = { text: string; content: unknown; structuredContent?: unknown; isError?: boolean };
/** Each channel of an answer is within the byte budget as it is sent: JSON, with its escapes, notices and metadata. */
function expectFits(r: Answer) {
  expect(bytes(r.content)).toBeLessThanOrEqual(MAX_TEXT_BYTES);
  expect(bytes([r.structuredContent, (r as any)._meta])).toBeLessThanOrEqual(MAX_TEXT_BYTES + 10);
}
/** It fits, and says it was cut. */
function expectCut(r: Answer) {
  expect(r.isError).toBeFalsy();
  expectFits(r);
  expect((r.structuredContent as any).truncated).toBe(true);
}

/** A call the server refuses, whether as an error result or a protocol error (input validation). */
async function refused(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  try {
    const r = await callTool(client, name, args);
    expect(r.isError).toBe(true);
    return r.text;
  } catch (e) { return String((e as Error).message); }
}

describe('app tools: registration', () => {
  it('each group registers its tools with honest annotations; none register under --confine-sandbox', async () => {
    const list = async (permissions: Permission[], extra = {}) => {
      const { client, close } = await connectServer(pt(routeMock([]).fetch), { permissions, toolsets: [...ALL_TOOLSETS], ...extra });
      const tools = (await client.listTools()).tools.filter((t) => t.name.startsWith('app_'));
      await close();
      return tools;
    };
    const names = async (p: Permission[], extra = {}) => (await list(p, extra)).map((t) => t.name).sort();
    expect(await names(['read'])).toEqual(['app_domains_list', 'app_get', 'app_list', 'app_logs', 'app_project_get', 'app_projects_list', 'app_status']);
    expect(await names(['write'])).toEqual(['app_env', 'app_lifecycle', 'app_rollback']);
    expect(await names(['exec'])).toEqual(['app_exec']);
    expect(await names(['manage'])).toEqual(['app_delete', 'app_deploy', 'app_deploy_hook', 'app_domain_add', 'app_domain_remove', 'app_domain_verify', 'app_project_delete', 'app_project_deploy', 'app_project_save']);
    expect(await names([...ALL_PERMISSIONS], { confinedSandboxId: 'sbx_c' })).toEqual([]);
    const all = await list([...ALL_PERMISSIONS]);
    const ann = (n: string) => all.find((t) => t.name === n)!.annotations!;
    expect(ann('app_lifecycle')).toMatchObject({ destructiveHint: true, idempotentHint: false });
    expect(ann('app_deploy')).toMatchObject({ destructiveHint: true, idempotentHint: false });
  });
});

describe('app tools: environment', () => {
  it('an edit and a start say that the saved source is not live, and what deploys it', async () => {
    const said = 'its saved source is not live. app_deploy with only app_id deploys that', kept = { source_not_live: true };
    const { client, close } = await connect([
      { method: 'PATCH', path: `/v1/apps/${AID}`, respond: () => ({ json: app({ redeploy_queued: false, ...kept }) }) },
      { method: 'POST', path: `/v1/apps/${AID}/start`, respond: () => ({ json: { id: AID, op: 'start', state: 'running', ...kept } }) },
    ]);
    const env = await callTool(client, 'app_env', { app_id: AID, set: { A: '1' } }), start = await callTool(client, 'app_lifecycle', { app_id: AID, action: 'start' });
    for (const r of [env, start]) expect([r.content[0].text.includes(said), r.structuredContent]).toEqual([true, expect.objectContaining(kept)]);
    expect((await callTool(client, 'app_deploy', { app_id: AID, name: 'n' })).structuredContent.note).toContain(said);
    await close();
  });

  it('app_env sends only the keys named with env_mode merge, without reading the app first, and shows no value', async () => {
    const { m, client, close } = await connect([
      {
        method: 'PATCH', path: `/v1/apps/${AID}`, respond: () => ({
          json: app({ runtime_env: { OLD_PLAIN: { secret: false, value: STORED_PLAIN }, OLD_SECRET: { secret: true }, TOKEN: { secret: true }, MODE: { secret: false, value: PLAIN } }, redeploy_queued: true, deployment: ref }),
        }),
      },
    ]);
    const r = await callTool(client, 'app_env', {
      app_id: AID, set: { TOKEN: { value: SECRET, secret: true }, MODE: PLAIN }, unset: ['GONE', 'GONE'],
    });
    expect(r.isError).toBeFalsy();
    expect(m.calls.map((c) => c.method)).toEqual(['PATCH']);
    expect(m.calls[0].body).toEqual({ env_mode: 'merge', runtime_env: { TOKEN: { value: SECRET, secret: true }, MODE: { value: PLAIN }, GONE: null } });
    expect(r.structuredContent).toEqual({
      app_id: AID, target: 'runtime', set: ['TOKEN', 'MODE'], unset: ['GONE'],
      keys: { OLD_PLAIN: 'plain', OLD_SECRET: 'secret', TOKEN: 'secret', MODE: 'plain' }, deployment: ref, truncated: false,
    });
    expect(leaks(r)).toEqual([]);
    await close();
  });

  it('app_env refuses an empty edit and a key both set and unset, before any request', async () => {
    const { m, client, close } = await connect([]);
    expect((await callTool(client, 'app_env', { app_id: AID })).text).toContain('nothing to change');
    expect((await callTool(client, 'app_env', { app_id: AID, set: {}, unset: [] })).text).toContain('nothing to change');
    const both = await callTool(client, 'app_env', { app_id: AID, set: { A: 'x', B: 'y' }, unset: ['B'] });
    expect(both.isError).toBe(true);
    expect(both.text).toContain('both set and unset: B');
    expect(m.calls).toHaveLength(0);
    await close();
  });

  it('app_env with target=build edits build_env', async () => {
    const { m, client, close } = await connect([{ method: 'PATCH', path: `/v1/apps/${AID}`, respond: () => ({ json: app({ redeploy_queued: false }) }) }]);
    const r = await callTool(client, 'app_env', { app_id: AID, target: 'build', set: { NODE_ENV: 'production' } });
    expect(m.calls[0].body).toEqual({ env_mode: 'merge', build_env: { NODE_ENV: { value: 'production' } } });
    expect(r.text).toContain('no release queued');
    await close();
  });

  it('a waited app_env is an error for every release state but live, and says which', async () => {
    const cases: Array<[string, string]> = [
      ['failed', 'it failed'], ['cancelled', 'it was cancelled'], ['superseded', 'a newer release replaced it first'],
    ];
    for (const [status, says] of cases) {
      const { client, close } = await connect([
        { method: 'PATCH', path: `/v1/apps/${AID}`, respond: () => ({ json: app({ redeploy_queued: true, deployment: ref }) }) },
        endedAs({ ...ref, status, errorMessage: `boom ${SECRET}` }),
      ]);
      const r = await callTool(client, 'app_env', { app_id: AID, set: { MODE: PLAIN }, wait: true });
      expect(r.isError).toBe(true);
      expect(r.text).toContain(`Release 3 (dpl_3) did not go live: ${says}`);
      expect(errorOf(r)).toEqual({ app_id: AID, code: 'release_not_live', status, seq: 3, deployment_id: 'dpl_3' });
      expect(leaks(r)).toEqual([]);
      await close();
    }
    const { client, close } = await connect([
      { method: 'PATCH', path: `/v1/apps/${AID}`, respond: () => ({ json: app({ redeploy_queued: true, deployment: ref }) }) },
      endedAs({ ...ref, status: 'live', errorMessage: null }),
    ]);
    expect(appError(new AppDeploymentNotLiveError({ ...ref, status: 'building' }, null), AID).text).toContain('Release 3 (dpl_3) did not go live: it was still building when the wait ended');
    const ok = await callTool(client, 'app_env', { app_id: AID, set: { MODE: PLAIN }, wait: true });
    expect(ok.isError).toBeFalsy();
    expect((ok.structuredContent as any).deployment).toEqual({ id: 'dpl_3', seq: 3, status: 'live' });
    await close();
  });

  it('app_get shows the size an app gets where none was set, and what an API that does not say it leaves open', async () => {
    let over: Record<string, unknown> = { ramMb: 1024, size: { cpu: 1, ram_mb: 1024, disk_gb: 2 } };
    const { client, close } = await connect([{ method: 'GET', path: `/v1/apps/${AID}`, respond: () => ({ json: detail(over) }) }]);
    const said = async () => { const r = await callTool(client, 'app_get', { app_id: AID }); return [r.text.split('\n').find((l) => l.startsWith('size: ')), (r.structuredContent as any).size]; };
    expect(await said()).toEqual(['size: cpu=1 (default) ram_mb=1024 disk_gb=2 (default) replicas=1', over.size]);
    over = { ramMb: 1024 };
    expect(await said()).toEqual(['size: cpu=default ram_mb=1024 disk_gb=default replicas=1', null]);
    over = { size: null };
    expect(await said()).toEqual(['size: none: a static site has no VM', null]);
    await close();
  });

  it('app_get shows env key names, release failures by code, and no value, webhook secret or error text', async () => {
    const { client, close } = await connect([{ method: 'GET', path: `/v1/apps/${AID}`, respond: () => ({ json: detail() }) }]);
    const r = await callTool(client, 'app_get', { app_id: AID });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain('OLD_PLAIN, OLD_SECRET (secret)');
    expect(r.text).toContain(`/v1/apps/${AID}/git-push`);
    expect(r.text).toContain('build_failed at build: the build failed');
    expect((r.structuredContent as any).runtime_env).toEqual({ OLD_PLAIN: 'plain', OLD_SECRET: 'secret' });
    expect(r.structuredContent).toMatchObject({ access_mode: 'public', has_access_secret: false, sleep_after_minutes: null, auto_deploy: true, auto_deploy_paused_by: null });
    expect((r.structuredContent as any).deployments[0]).toEqual({
      id: 'dpl_2', seq: 2, status: 'failed', trigger: 'push', created_at: '2026-12-21T01:00:00Z', error_code: 'build_failed', error_step: 'build',
    });
    expect(leaks(r)).toEqual([]);
    await close();
  });

  it('app_get and app_env keep a huge environment of long Unicode names within the byte budget, both channels', async () => {
    const env = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`ключ_${i}_${'界'.repeat(80)}`, { secret: i % 2 === 0, value: 'v' }]));
    const { client, close } = await connect([
      { method: 'GET', path: `/v1/apps/${AID}`, respond: () => ({ json: detail({ runtime_env: env, build_env: env }) }) },
      { method: 'PATCH', path: `/v1/apps/${AID}`, respond: () => ({ json: app({ runtime_env: env, redeploy_queued: true, deployment: ref }) }) },
    ]);
    const got = await callTool(client, 'app_get', { app_id: AID });
    expectCut(got);
    expect(got.text).toContain('more not shown');
    expect(got.text).toContain('--- releases ---');
    const set = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`K${i}_${'X'.repeat(240)}`, 'v']));
    const edited = await callTool(client, 'app_env', { app_id: AID, set });
    expectCut(edited);
    expect(edited.text).toContain('release 3 (dpl_3): queued');
    expect((edited.structuredContent as any).deployment).toEqual(ref);
    await close();
  });

  it('structured output that fits is untouched and says so', () => {
    expect(fitStructured({ a: ['x'], b: { k: 1 } }, ['a', 'b'])).toEqual({ a: ['x'], b: { k: 1 }, truncated: false });
  });

  it('names that reach an object prototype are refused in set and unset, before any request', async () => {
    const { m, client, close } = await connect([]);
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      expect(await refused(client, 'app_env', { app_id: AID, unset: [key] })).toContain('reserved');
      // With a valid key beside it: the valid one must not be applied alone.
      const set = JSON.parse(`{"${key}":"x","GOOD":"y"}`);
      await refused(client, 'app_env', { app_id: AID, set });
      await refused(client, 'app_deploy', { app_id: AID, env: set });
    }
    expect(m.calls).toHaveLength(0);
    // The check in front of the map must not hide its shape from tools/list.
    const schema = (await client.listTools()).tools.find((t) => t.name === 'app_env')!.inputSchema as any;
    expect(schema.properties.set.type).toBe('object');
    expect(schema.required).toEqual(expect.not.arrayContaining(['set']));
    await close();
  });
});

describe('app tools: git URL credentials', () => {
  it('a repo URL with userinfo or a credential parameter is refused before any request', async () => {
    const { m, client, close } = await connect([]);
    for (const repo of [`https://x:${URL_PASS}@github.com/o/r`, `https://github.com/o/r?access_token=${URL_PASS}`, `https://github.com/o/r.git?Token=${URL_PASS}`,
      `https://github.com/o/r?next=https://s/?token=${URL_PASS}`, `https://github.com/o/r?next=https%3A%2F%2Fs%2F%3Ftoken%3D${URL_PASS}`,
      `https://github.com/o/r#access_token=${URL_PASS}`, `https://github.com/o/r#${URL_PASS}`,
      ...['client_secret', 'api_key', 'apikey', 'private_token', 'oauth_token', 'pat', 'sig', 'signature', 'credential', 'X-Amz-Signature'].map((k) => `https://github.com/o/r?a=1&${k}=${URL_PASS}`)]) {
      const t = await refused(client, 'app_deploy', { slug: 'web', port: 3000, source: { kind: 'git', repo } });
      expect(t).toMatch(/must not carry/);
      expect(t).not.toContain(URL_PASS);
    }
    expect(m.calls).toHaveLength(0);
    expect(repoUrlProblem('https://github.com/o/r?ref=main')).toBeNull();
    await close();
  });

  it('a stored repo URL with credentials is shown without them in text and structured output', async () => {
    const stored = { kind: 'git', repo: `https://user:${URL_PASS}@git.example.org/o/r.git?private_token=${URL_PASS}&x=1&client_secret=${URL_PASS}&sig=${URL_PASS}#access_token=${URL_PASS}`, has_token: false };
    const { client, close } = await connect([{ method: 'GET', path: `/v1/apps/${AID}`, respond: () => ({ json: app({ source: stored }) }) }]);
    const r = await callTool(client, 'app_get', { app_id: AID });
    expect(r.text).toContain('git https://git.example.org/o/r.git?x=1');
    expect((r.structuredContent as any).source).toBe('git https://git.example.org/o/r.git?x=1');
    expect(leaks(r)).toEqual([]);
    expect(scrubRepoUrl(`https://h/r?next=https://s/?token=${URL_PASS}`)).toBe('https://h/r?next=https://s/?token=[redacted]');
    expect(scrubRepoUrl(`not a url //u:${URL_PASS}@host/x`)).not.toContain(URL_PASS);
    await close();
  });
});

describe('app tools: stored credentials and the rollback pause', () => {
  it('a nested credential in a stored repo URL and one in a health path are masked in both channels', async () => {
    const stored = { source: { kind: 'git', repo: `https://h/r?next=https://s/?token=${URL_PASS}`, has_token: false }, healthPath: `/health?token=${URL_PASS}` };
    const { client, close } = await connect([{ method: 'GET', path: `/v1/apps/${AID}`, respond: () => ({ json: app(stored) }) }]);
    const r = await callTool(client, 'app_get', { app_id: AID });
    expect(r.structuredContent).toMatchObject({ source: 'git https://h/r?next=https://s/?token=[redacted]', health_path: '/health?token=[redacted]' });
    expect(r.text).toContain('health_path=/health?token=[redacted]');
    expect(leaks(r)).toEqual([]);
    await close();
  });

  it('app_deploy says when the edit it deployed left deploy-on-push paused, and deploys once', async () => {
    for (const paused of ['rollback', null]) {
      const { m, client, close } = await connect([
        { method: 'PATCH', path: `/v1/apps/${AID}`, respond: () => ({ json: app({ redeploy_queued: true, deployment: ref, auto_deploy: !paused, auto_deploy_paused_by: paused }) }) },
      ]);
      const r = await callTool(client, 'app_deploy', { app_id: AID, env: { MODE: PLAIN } });
      expect(r.isError).toBeFalsy();
      expect(m.calls.map((c) => c.method)).toEqual(['PATCH']);
      expect(r.text.includes('still paused since a rollback; app_deploy with auto_deploy: true resumes it')).toBe(!!paused);
      expect('note' in (r.structuredContent as any)).toBe(!!paused);
      await close();
    }
  });
});

describe('app tools: errors by code, never the API text', () => {
  it('a reflected error answer shows its code and a fixed description, not its message', async () => {
    const { client, close } = await connect([
      { method: 'POST', path: '/v1/apps', respond: () => ({ status: 400, json: { error: `cannot build: ${SECRET}`, code: 'bad_source', hint: SECRET } }) },
    ]);
    const r = await callTool(client, 'app_deploy', { slug: 'web', port: 3000, source: { kind: 'image', image: 'nginx:1.27' } });
    expect(r.isError).toBe(true);
    expect(r.text).toBe('Error: Error (400 bad_source): the source cannot be built: check the image and its login, repository, branch or build context.');
    expect(errorOf(r)).toEqual({ status: 400, code: 'bad_source' });
    expect(leaks(r)).toEqual([]);
    await close();
  });

  it('an unknown code and a 5xx say only what their status means', async () => {
    const { client, close } = await connect([
      { method: 'POST', path: `/v1/apps/${AID}/stop`, respond: () => ({ status: 409, json: { error: SECRET, code: 'weird thing' } }) },
      { method: 'POST', path: `/v1/apps/${AID}/start`, respond: () => ({ status: 500, json: { error: SECRET } }) },
    ]);
    const a = await callTool(client, 'app_lifecycle', { app_id: AID, action: 'stop' });
    expect(a.text).toBe('Error: Error (409): the app is in the wrong state for this: check it with app_status.');
    const b = await callTool(client, 'app_lifecycle', { app_id: AID, action: 'start' });
    expect(b.text).toContain('the platform failed');
    expect(leaks(a)).toEqual([]);
    expect(leaks(b)).toEqual([]);
    await close();
  });

  it('a waited deploy that failed names the release and its log, with the app id, and no error text', async () => {
    const { m, client, close } = await connect([
      { method: 'POST', path: `/v1/apps/${AID}/deploy`, respond: () => ({ status: 202, json: { queued: true, deployment: ref } }) },
      endedAs({ ...ref, status: 'failed', errorMessage: `health check failed ${SECRET}` }),
    ]);
    const r = await callTool(client, 'app_deploy', { app_id: AID, wait: true });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('Release 3 (dpl_3) did not go live: it failed');
    expect(r.text).toContain(`app_logs { app_id: "${AID}", deployment_id: "dpl_3" }`);
    expect(m.calls.map((c) => [c.method, c.query.wait_for_state])).toEqual([['POST', undefined], ['GET', undefined]]);
    expect(leaks(r)).toEqual([]);
    await close();
  });

  it('an app that is asleep or stopped says so, and what wakes it', async () => {
    for (const [state, says] of [['sleeping', 'asleep, and this does not wake it: a request to its URL does'], ['stopped', 'start it with app_lifecycle'], ['provisioning', "the app's VM is not running"]]) {
      const { client, close } = await connect([{ method: 'GET', path: `/v1/apps/${AID}/logs`, respond: () => ({ status: 409, json: { error: 'x', code: 'not_running', state } }) }]);
      const r = await callTool(client, 'app_logs', { app_id: AID });
      expect(r.text).toContain(says);
      expect(errorOf(r)).toEqual({ app_id: AID, status: 409, code: 'not_running', state });
      await close();
    }
  });

  it('a missing scope is named as the API names it, whichever it is, and only when it is one', async () => {
    for (const [required, says] of [['apps:write', 'lacks the apps:write scope'], ['volumes:read', 'lacks the volumes:read scope'], [SECRET, 'lacks a scope this needs'], [undefined, 'lacks a scope this needs']]) {
      const { client, close } = await connect([{ method: 'POST', path: `/v1/apps/${AID}/deploy`, respond: () => ({ status: 403, json: { error: 'x', code: 'insufficient_scope', required } }) }]);
      const r = await callTool(client, 'app_deploy', { app_id: AID });
      expect(r.text).toBe(`Error: Error (403 insufficient_scope): the key or sign-in ${says}.`);
      expect(errorOf(r).required).toBe(says!.includes(':') ? required : undefined);
      expect(leaks(r)).toEqual([]);
      await close();
    }
  });

  it('a missing app is worded for apps, not sandboxes', async () => {
    const { client, close } = await connect([{ method: 'GET', path: `/v1/apps/${AID}`, respond: () => ({ status: 404, json: { error: 'app not found' } }) }]);
    const r = await callTool(client, 'app_get', { app_id: AID });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('not found: the app, release or item was deleted');
    expect(r.text).not.toContain('Sandbox');
    await close();
  });
});

describe('app tools: a first release that fails, and SDK refusals', () => {
  it('a waited create that did not go live carries the new app id in its hint', async () => {
    const { client, close } = await connect([
      { method: 'POST', path: '/v1/apps', respond: () => ({ status: 201, json: app({ id: 'app_new', deployment: { id: 'dpl_1', seq: 1, status: 'queued' } }) }) },
      endedAs({ id: 'dpl_1', seq: 1, status: 'failed', errorMessage: SECRET }, 'app_new'),
    ]);
    const r = await callTool(client, 'app_deploy', { slug: 'web', port: 3000, source: { kind: 'image', image: 'nginx:1.27' }, wait: true });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('app_logs { app_id: "app_new", deployment_id: "dpl_1" }');
    expect(errorOf(r)).toEqual({ app_id: 'app_new', code: 'release_not_live', status: 'failed', seq: 1, deployment_id: 'dpl_1' });
    expect(leaks(r)).toEqual([]);
    await close();
  });

  it("an SDK refusal is described in fixed words, not by the SDK's message", async () => {
    const sdk = pt(routeMock([]).fetch);
    const e = await sdk.apps.update(AID, { runtime_env: { [SECRET]: 5 as any } }).catch((x) => x);
    expect(e.message).toContain(SECRET);
    const said = appError(e, AID);
    expect(said.text).not.toContain(SECRET);
    expect(said.meta).toEqual({ app_id: AID, code: 'bad_request' });
    const id = appError(await sdk.apps.get('../x').catch((x) => x));
    expect(id.text).toBe('Invalid request: an id is not valid. Nothing was sent.');
  });

  it('a waited edit whose answer names no release is an error', async () => {
    const { client, close } = await connect([{ method: 'PATCH', path: `/v1/apps/${AID}`, respond: () => ({ json: app({ redeploy_queued: true }) }) }]);
    const r = await callTool(client, 'app_env', { app_id: AID, set: { A: 'x' }, wait: true });
    expect(r.isError).toBe(true);
    expect(errorOf(r)).toEqual({ app_id: AID, code: 'release_not_live' });
    await close();
  });
});

describe('app tools: deploy', () => {
  it('app_deploy without app_id creates the app with every setting and waits when asked', async () => {
    const { m, client, close } = await connect([
      { method: 'POST', path: '/v1/apps', respond: () => ({ status: 201, json: app({ runtime_env: { TOKEN: { secret: true } }, deployment: { id: 'dpl_1', seq: 1, status: 'queued' } }) }) },
      endedAs({ id: 'dpl_1', seq: 1, status: 'live', errorMessage: null }),
    ]);
    const r = await callTool(client, 'app_deploy', {
      slug: 'web', port: 3000, source: { kind: 'image', image: 'nginx:1.27' },
      env: { TOKEN: { value: SECRET, secret: true } }, sleep_after_minutes: 1440, health_allow_auth: true, auto_deploy: false,
      access_mode: 'token', access_secret: SECRET, wait: true,
    });
    expect(r.isError).toBeFalsy();
    expect(m.calls.filter((c) => c.method !== 'GET').length).toBe(1);
    expect(m.calls[0].body).toEqual({
      slug: 'web', port: 3000, source: { kind: 'image', image: 'nginx:1.27' },
      runtime_env: { TOKEN: { value: SECRET, secret: true } }, sleep_after_minutes: 1440, health_allow_auth: true, auto_deploy: false,
      access_mode: 'token', access_secret: SECRET,
    });
    expect(r.structuredContent).toMatchObject({ app_id: AID, created: true, deployment: { id: 'dpl_1', status: 'live' }, env_keys: ['TOKEN'] });
    expect(leaks(r)).toEqual([]);
    await close();
  });

  it('a new app needs slug and port; slug is refused with app_id; sleep is at most 1440 minutes', async () => {
    const { m, client, close } = await connect([]);
    expect((await callTool(client, 'app_deploy', { slug: 'web' })).text).toContain('needs slug and port');
    expect((await callTool(client, 'app_deploy', { app_id: AID, slug: 'web' })).text).toContain('set when an app is created');
    await refused(client, 'app_deploy', { app_id: AID, sleep_after_minutes: 1441 });
    expect(m.calls).toHaveLength(0);
    await close();
  });

  it('a new app from a git repository needs no port, and none is sent; one from an image does', async () => {
    const { m, client, close } = await connect([{ method: 'POST', path: '/v1/apps', respond: () => ({ status: 201, json: app({ deployment: ref }) }) }]);
    const made = { slug: 'web', source: { kind: 'git', repo: 'https://github.com/me/shop' } };
    expect((await callTool(client, 'app_deploy', made)).isError).toBeFalsy();
    expect((await callTool(client, 'app_deploy', { slug: 'web', source: { kind: 'image', image: 'nginx:1.27' } })).text).toContain('needs slug and port');
    expect(m.calls.map((c) => c.body)).toEqual([made]);
    await close();
  });

  it('app_deploy_hook answers the key once and says that it is a secret; it ends the hook an app has only when asked to', async () => {
    let deploy_hook: { created_at: string } | null = null;
    const created_at = '2026-12-28T10:00:00Z', at = `/v1/apps/${AID}/deploy-hook`;
    const { m, client, close } = await connect([
      { method: 'GET', path: `/v1/apps/${AID}`, respond: () => ({ json: app({ deploy_hook }) }) },
      { method: 'POST', path: at, respond: () => ({ status: 201, json: { path: `${at}/run?key=the-key`, created_at } }) },
      { method: 'DELETE', path: at, respond: () => ({ json: { deploy_hook: null } }) },
    ]);
    const call = (action: string) => callTool(client, 'app_deploy_hook', { app_id: AID, action });
    const made = await call('create');
    expect(made.structuredContent).toMatchObject({ url: `http://mock${at}/run`, key: 'the-key', created_at });
    expect(made.text).toMatch(/Authorization: Bearer the-key[^]*is a secret, shown this once/);
    deploy_hook = { created_at };
    expect((await call('create')).text).toContain('Nothing was changed');
    expect((await callTool(client, 'app_get', { app_id: AID })).structuredContent).toMatchObject({ deploy_hook });
    expect([(await call('replace')).isError ?? false, (await call('remove')).isError ?? false]).toEqual([false, false]);
    expect(m.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`)).toEqual([`POST ${at}`, `POST ${at}`, `DELETE ${at}`]);
    await close();
  });

  it('app_deploy with app_id and env sends only those keys with env_mode merge, and deploys again when the edit queued nothing', async () => {
    const { m, client, close } = await connect([
      { method: 'PATCH', path: `/v1/apps/${AID}`, respond: () => ({ json: app({ redeploy_queued: false }) }) },
      { method: 'POST', path: `/v1/apps/${AID}/deploy`, respond: () => ({ status: 202, json: { queued: true, deployment: ref } }) },
      { method: 'GET', path: `/v1/apps/${AID}`, respond: () => ({ json: app() }) },
    ]);
    const r = await callTool(client, 'app_deploy', { app_id: AID, env: { MODE: PLAIN }, sleep_after_minutes: 0 });
    expect(r.isError).toBeFalsy();
    expect(m.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`PATCH /v1/apps/${AID}`, `POST /v1/apps/${AID}/deploy`, `GET /v1/apps/${AID}`]);
    expect(m.calls[0].body).toEqual({ sleep_after_minutes: 0, env_mode: 'merge', runtime_env: { MODE: { value: PLAIN } } });
    expect((r.structuredContent as any).deployment).toEqual(ref);
    expect(leaks(r)).toEqual([]);
    await close();
  });

  it('an app with no address is made, and what would show its URL says that it has none', async () => {
    const none = { access_mode: 'none', url: '' };
    const { m, client, close } = await connect([
      { method: 'PATCH', path: `/v1/apps/${AID}`, respond: () => ({ json: app({ ...none, redeploy_queued: false }) }) },
      { method: 'GET', path: `/v1/apps/${AID}`, respond: () => ({ json: detail(none) }) },
    ]);
    expect((await callTool(client, 'app_deploy', { app_id: AID, access_mode: 'none' })).isError).toBeFalsy();
    expect(m.calls[0]!.body).toEqual({ access_mode: 'none' });
    expect((await callTool(client, 'app_get', { app_id: AID })).text).toContain('url: (none: the app has no address)');
    await close();
  });

  it('a name, sleep, access or deploy-on-push setting alone is an edit: nothing is deployed, waited or not', async () => {
    const edits: Array<Record<string, unknown>> = [
      { name: 'New' }, { sleep_after_minutes: 5 }, { access_mode: 'password', access_secret: SECRET }, { auto_deploy: true },
      { name: 'New', sleep_after_minutes: null, access_mode: 'public', wait: true },
    ];
    for (const edit of edits) {
      const { m, client, close } = await connect([{ method: 'PATCH', path: `/v1/apps/${AID}`, respond: () => ({ json: app({ state: 'stopped', redeploy_queued: false }) }) }]);
      const r = await callTool(client, 'app_deploy', { app_id: AID, ...edit });
      expect(r.isError).toBeFalsy();
      const { wait, ...body } = edit;
      expect(m.calls.map((c) => [c.method, c.body])).toEqual([['PATCH', body]]);
      expect(r.text).toContain(`saved ${Object.keys(body).join(', ')} of ${AID}`);
      expect(r.text).toContain('nothing was deployed');
      expect(r.structuredContent).toMatchObject({ deployment: null, state: 'stopped' });
      expect(leaks(r)).toEqual([]);
      await close();
    }
  });

  it('a deploy that was accepted is reported even when reading the app after it fails', async () => {
    const { client, close } = await connect([
      { method: 'POST', path: `/v1/apps/${AID}/deploy`, respond: () => ({ status: 202, json: { queued: true, deployment: ref } }) },
      { method: 'GET', path: `/v1/apps/${AID}`, respond: () => ({ status: 500, json: { error: 'db down' } }) },
    ]);
    const r = await callTool(client, 'app_deploy', { app_id: AID });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain('release 3 (dpl_3): queued');
    expect((r.structuredContent as any).deployment).toEqual(ref);
    expect((r.structuredContent as any).note).toContain('could not be read');
    await close();
  });

  it("app_deploy with only app_id deploys the app's source again", async () => {
    const { m, client, close } = await connect([
      { method: 'POST', path: `/v1/apps/${AID}/deploy`, respond: () => ({ status: 202, json: { queued: true, deployment: ref } }) },
      { method: 'GET', path: `/v1/apps/${AID}`, respond: () => ({ json: app() }) },
    ]);
    const r = await callTool(client, 'app_deploy', { app_id: AID });
    expect(m.calls[0].body).toEqual({});
    expect(r.text).toContain('release 3 (dpl_3): queued');
    await close();
  });
});

describe('app tools: logs', () => {
  /** The build log as a client reads it: page by page from next_cursor, `raw` being the API's whole text. */
  async function readBuildLog(raw: string): Promise<{ all: string; pages: number }> {
    const { client, close } = await connect([{
      method: 'GET', path: `/v1/apps/${AID}/deployments/dpl_2/logs`,
      respond: (c) => ({ json: { text: raw.slice(Number(c.query.cursor)), cursor: raw.length, done: true } }),
    }]);
    let all = '', cursor = 0, pages = 0;
    for (let done = false; !done; pages++) {
      expect(pages).toBeLessThan(20);
      const r = await callTool(client, 'app_logs', { app_id: AID, deployment_id: 'dpl_2', cursor });
      expectFits(r);
      const s = r.structuredContent as any;
      expect(r.text).toContain(`next_cursor=${s.next_cursor} done=${s.done}`);
      expect(s.next_cursor).toBeGreaterThan(cursor);
      expect(s.truncated).toBe(!s.done);
      all += s.text; cursor = s.next_cursor; done = s.done;
    }
    expect(cursor).toBe(raw.length);
    await close();
    return { all, pages };
  }

  it('build log pages fit the budget as sent and join up to the whole log, whatever its characters', async () => {
    const logs: Array<[string, number]> = [
      ['x'.repeat(50_001), 2], ['"'.repeat(30_000), 2], ['\\'.repeat(30_000), 2], ['line\n'.repeat(12_000), 2],
      ['\u0001'.repeat(10_000), 2], ['界'.repeat(20_000), 2], ['😀'.repeat(13_000), 2], ['\uFEFF' + 'x'.repeat(50_010), 2], ['short\n', 1],
    ];
    for (const [raw, pages] of logs) expect(await readBuildLog(raw)).toEqual({ all: raw, pages });
  });

  it('runtime logs fit the budget as sent and keep the tail', async () => {
    for (const c of ['x', '"', '\\', '\n', '\u0001', '界', '😀']) {
      const logs = c.repeat(50_001) + 'THE-END';
      const { client, close } = await connect([{ method: 'GET', path: `/v1/apps/${AID}/logs`, respond: () => ({ json: { logs, exit_code: 0 } }) }]);
      const r = await callTool(client, 'app_logs', { app_id: AID });
      expectCut(r);
      expect(r.text).toContain('bytes cut; the tail follows');
      const shown = (r.structuredContent as any).text as string;
      expect(logs.endsWith(shown)).toBe(true);
      expect(shown.endsWith('THE-END')).toBe(true);
      // The budget is used, not merely kept to.
      expect(bytes(r.content)).toBeGreaterThan(MAX_TEXT_BYTES - 20);
      await close();
    }
  });

  it('URL credentials are taken out of build and runtime logs', async () => {
    const line = `cloning https://bot:${URL_PASS}@github.com/o/r.git ... ok\n`;
    const { client, close } = await connect([
      { method: 'GET', path: `/v1/apps/${AID}/deployments/dpl_2/logs`, respond: () => ({ json: { text: line, cursor: line.length, done: true } }) },
      { method: 'GET', path: `/v1/apps/${AID}/logs`, respond: () => ({ json: { logs: line, exit_code: 0 } }) },
    ]);
    const build = await callTool(client, 'app_logs', { app_id: AID, deployment_id: 'dpl_2' });
    const run = await callTool(client, 'app_logs', { app_id: AID });
    for (const r of [build, run]) {
      expect(r.text).toContain('cloning https://[redacted]@github.com/o/r.git ... ok');
      expect(leaks(r)).toEqual([]);
    }
    expect((build.structuredContent as any).next_cursor).toBe(line.length);
    expect(scrubLogText('see http://a:b@h/x and https://h/y')).toBe('see http://[redacted]@h/x and https://h/y');
    await close();
  });

  it('every kind of URL credential goes, and ordinary URLs stay', () => {
    const P = URL_PASS;
    const gone: Array<[string, string]> = [
      [`GET https://h/x?token=${P}&page=2`, 'GET https://h/x?token=[redacted]&page=2'],
      [`https://h/cb#access_token=${P}&state=1`, 'https://h/cb#access_token=[redacted]&state=1'],
      [`https://h/x?page=2&client_secret=${P};${P}`, 'https://h/x?page=2&client_secret=[redacted]'],
      [`https://${P}@github.com/o/r`, 'https://[redacted]@github.com/o/r'],
      [`redis://:${P}@cache:6379`, 'redis://[redacted]@cache:6379'],
      // A credential in the URL another parameter holds, as is and escaped.
      [`https://h/go?next=https://s/?token=${P}`, 'https://h/go?next=https://s/?token=[redacted]'],
      [`https://h/go?next=postgres://u:${P}@db/x`, 'https://h/go?next=postgres://[redacted]@db/x'],
      [`https://h/go?next=https%3A%2F%2Fs%2F%3Ftoken%3D${P}&a=1`, '[redacted]'],
      [`https://h/go?next=https%253A%252F%252Fu%253A${P}%2540s`, '[redacted]'],
      [`"https:\\/\\/u:${P}@h\\/x"`, '[redacted]'],
      [`https://h/?a=1\\u0026token=${P}`, '[redacted]'],
      // Passwords holding what usually ends one.
      ...['\'', '"', '`', '<', '>', ',', '/', '?', '#', '@', ':', '&', '://'].map((c): [string, string] =>
        [`postgres://u:abc${c}${P}@db/main`, 'postgres://[redacted]@db/main']),
      // The log stops inside one.
      [`dial postgres://u:${P}`, 'dial postgres://[redacted]'],
    ];
    for (const [raw, shown] of gone) expect(scrubLogText(raw)).toBe(shown);
    for (const same of [
      'ssh://git@github.com/o/r', 'http://h:3000/a?page=2&author=bob#top', 'mail a@b.com', 'git@github.com:o/r.git',
      'GET https://registry.example.org/@scope/pkg/-/pkg-1.2.3.tgz', 'http://localhost:4873/@scope/pkg', '{"u":"https://h/x","m":"a@b"}',
      'http://[::1]:3000/x@y', 'listening on http://localhost:3000, ok', 'https://h/?q=100%25&u=http%3A%2F%2Fh%3A3000%2Fcb', 'TOKEN=${TOKEN}',
      'open http://localhost:3000,', 'open (http://localhost:3000).',
    ]) expect(scrubLogText(same)).toBe(same);
  });

  it('nested URLs and quoted passwords are taken out of both channels, build and runtime', async () => {
    const raw = `go https://h/?next=https://s/?token=${URL_PASS}\npostgres://u:abc'${URL_PASS}@db/main ok\n`;
    const { client, close } = await connect([
      { method: 'GET', path: `/v1/apps/${AID}/deployments/dpl_2/logs`, respond: () => ({ json: { text: raw, cursor: raw.length, done: true } }) },
      { method: 'GET', path: `/v1/apps/${AID}/logs`, respond: () => ({ json: { logs: raw, exit_code: 0 } }) },
    ]);
    for (const args of [{ app_id: AID, deployment_id: 'dpl_2' }, { app_id: AID }]) {
      const r = await callTool(client, 'app_logs', args);
      expect((r.structuredContent as any).text).toBe('go https://h/?next=https://s/?token=[redacted]\npostgres://[redacted]@db/main ok\n');
      expect(r.text).not.toContain("abc'");
      expect(leaks(r)).toEqual([]);
    }
    await close();
  });

  it('wherever a build log page is cut, no page shows any part of a credential and together they are the whole log', () => {
    const pass = 'Qz7Qz8Qz9';
    const log = `${'x'.repeat(30)} https://bot:${pass}@h/r "${'y'.repeat(120)}" postgres://a:${pass}@db/m?client_secret=${pass}&n=1 end\n${'z'.repeat(40)}`;
    const whole = scrubLogText(log);
    expect(whole).not.toContain('Qz');
    for (let room = 60; room <= whole.length + 5; room++) {
      let from = 0, all = '';
      for (let n = 0; from < log.length; n++) {
        const p = logPart(log.slice(from), false, room);
        expect(p.used).toBeGreaterThan(0);
        expect(bytes(p.text) - 2).toBeLessThanOrEqual(room);
        expect(n).toBeLessThan(50);
        all += p.text;
        from += p.used;
      }
      expect(all).toBe(whole);
    }
  });

  it('a word with a credential too long for a page is left out whole, and the log goes on after it', async () => {
    const word = `https://bot:${URL_PASS}@h/${'p'.repeat(60_000)}`;
    const { all } = await readBuildLog(`before ${word} after\n`);
    expect(all).toBe(`before [a ${word.length}-character word with a credential is not shown] after\n`);
  });

  it('a credential across the build log cut or the runtime tail start is not shown', async () => {
    const url = `https://bot:${URL_PASS}@github.com/o/r`;
    for (let pad = MAX_TEXT_BYTES - 200; pad < MAX_TEXT_BYTES; pad += 7) {
      const { all } = await readBuildLog(`${'x'.repeat(pad)} ${url} done\n`);
      expect(all).toBe(`${'x'.repeat(pad)} https://[redacted]@github.com/o/r done\n`);
      const { client, close } = await connect([{ method: 'GET', path: `/v1/apps/${AID}/logs`, respond: () => ({ json: { logs: `${url}${'y'.repeat(pad)}`, exit_code: 0 } }) }]);
      const tail = await callTool(client, 'app_logs', { app_id: AID });
      expect(tail.text).not.toMatch(/urlp|pass-|-xyz|bot:/);
      await close();
    }
  });

  it('a log still being written keeps its unfinished last word for the next page, however long the word is', async () => {
    for (const long of [0, 9_000, 200_000]) {
      const log = `clone https://h/${'a'.repeat(long)}?token=${URL_PASS}\ndone\n`;
      let written = 0;
      const { client, close } = await connect([{
        method: 'GET', path: `/v1/apps/${AID}/deployments/dpl_2/logs`,
        respond: (c) => ({ json: { text: log.slice(Number(c.query.cursor), written), cursor: written, done: written === log.length } }),
      }]);
      const poll = async (cursor: number) => (await callTool(client, 'app_logs', { app_id: AID, deployment_id: 'dpl_2', cursor })).structuredContent as any;
      let cursor = 0;
      // Polled with the word begun, with it past any fixed length, and inside the token.
      for (written of [12, 16 + long, log.length - 10]) {
        const p = await poll(cursor);
        expect(p).toMatchObject({ text: cursor ? '' : 'clone ', next_cursor: 6, done: false, truncated: false });
        cursor = p.next_cursor;
      }
      written = log.length;
      const last = await poll(cursor);
      const shown = long < 100_000 ? `https://h/${'a'.repeat(long)}?token=[redacted]` : `[a ${log.length - 12}-character word with a credential is not shown]`;
      expect(last.text).toBe(long < 100_000 ? `${shown}\ndone\n` : shown);
      expect(last.next_cursor).toBe(long < 100_000 ? log.length : log.length - 6);
      await close();
    }
  });
});

describe('app tools: exec', () => {
  const answer = (over: Record<string, unknown> = {}) => ({ exit_code: 0, stdout: '', stderr: '', duration_ms: 12, truncated: false, ...over });
  const run = async (reply: Record<string, unknown>, args: Record<string, unknown> = { cmd: ['ls'] }, status = 200) => {
    const { m, client, close } = await connect([{ method: 'POST', path: `/v1/apps/${AID}/exec`, respond: () => ({ status, json: reply }) }], ['exec']);
    const r = await callTool(client, 'app_exec', { app_id: AID, ...args });
    await close();
    return { r, m };
  };

  it('sends the command as given and answers its exit code and output, without URL credentials', async () => {
    const { r, m } = await run(answer({ exit_code: 3, stdout: `at postgres://u:${URL_PASS}@db/x\n`, stderr: 'warn\n' }),
      { cmd: ['sh', '-c', 'env'], cwd: '/srv', env: { A: PLAIN }, timeout_ms: 500 });
    expect(m.calls[0].body).toEqual({ cmd: ['sh', '-c', 'env'], cwd: '/srv', env: { A: PLAIN }, timeout_ms: 500 });
    expect(r.isError).toBeFalsy();
    expect(r.text).toBe('exit_code: 3\n--- stdout ---\nat postgres://[redacted]@db/x\n\n--- stderr ---\nwarn\n');
    expect(r.structuredContent).toEqual({ app_id: AID, exit_code: 3, timed_out: false, error: null, duration_ms: 12, stdout: 'at postgres://[redacted]@db/x\n', stderr: 'warn\n', truncated: false });
    expect(leaks(r)).toEqual([]);
  });

  it('says when it ran out of time or did not start', async () => {
    const late = (await run(answer({ exit_code: -1, timed_out: true, error: 'timeout' }))).r;
    expect(late.text).toContain('exit_code: none\n[stopped at timeout_ms=30000]');
    expect(late.structuredContent).toMatchObject({ exit_code: null, timed_out: true });
    const none = (await run(answer({ exit_code: -1, timed_out: false, error: 'no such file' }))).r;
    expect(none.text).toContain('it did not run, or did not end: no such file');
  });

  it('long output keeps the end of each stream, within the budget as sent', async () => {
    for (const [stdout, stderr] of [['"'.repeat(200_000) + 'OUT', 'E'.repeat(200_000) + 'ERR'], ['x'.repeat(200_000) + 'OUT', 'ERR'], ['OUT', '界'.repeat(100_000) + 'ERR'], [`${'a '.repeat(100_000)}https://h/?token=${URL_PASS} OUT`, 'ERR']]) {
      const { r } = await run(answer({ stdout, stderr }));
      expectCut(r);
      const s = r.structuredContent as any;
      expect(s.stdout.endsWith('OUT')).toBe(true);
      expect(s.stderr.endsWith('ERR')).toBe(true);
      expect(bytes(r.content)).toBeGreaterThan(MAX_TEXT_BYTES - 200);
      expect(leaks(r)).toEqual([]);
    }
    expect((await run(answer({ stdout: 'x', truncated: true }))).r.text).toContain('cut at 1 MiB');
  });

  it('a failure says whether the command may have run', async () => {
    const may = 'The command may have run';
    for (const [status, code] of [[502, 'guest_unreachable'], [503, 'unavailable'], [500, 'internal']] as const) {
      const { r } = await run({ error: SECRET, code }, undefined, status);
      expect(r.isError).toBe(true);
      expect(r.text).toContain(may);
      expect(leaks(r)).toEqual([]);
    }
    expect((await run({ error: 'x', code: 'output_too_large' }, undefined, 413)).r.text).toContain('the command ran, but printed more');
    const asleep = (await run({ error: 'x', code: 'not_running', state: 'sleeping' }, undefined, 409)).r;
    expect(asleep.text).toContain('the app is asleep');
    expect(asleep.text).not.toContain(may);
  });
});

describe('app tools: every answer within the budget as sent', () => {
  it('a refusal of many conflicting or invalid names fits', async () => {
    const { m, client, close } = await connect([]);
    const keys = Array.from({ length: 200 }, (_, i) => `K${i}_`.padEnd(256, 'X'));
    const set = Object.fromEntries(keys.map((k) => [k, 'v']));
    const both = await callTool(client, 'app_env', { app_id: AID, set, unset: keys });
    expect(both.isError).toBe(true);
    expect(both.text).toContain('both set and unset');
    expect(both.text).toContain('more not shown');
    expectFits(both);
    const bad = Array.from({ length: 5_000 }, (_, i) => `bad key ${i} ${'界'.repeat(200)}`);
    const badMap = Object.fromEntries(bad.map((k) => [k, 5]));
    for (const args of [{ app_id: AID, unset: bad }, { app_id: AID, set: badMap }]) expect(bytes(await refused(client, 'app_env', args))).toBeLessThan(2_000);
    expect(bytes(await refused(client, 'app_deploy', { app_id: AID, env: badMap, build_env: badMap }))).toBeLessThan(2_000);
    expect(m.calls).toHaveLength(0);
    await close();
  });

  it('quotes and control characters in names count as they are sent, and what cannot be cut is an error that fits', async () => {
    const name = '"\\\u0001'.repeat(40);
    const env = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`${i}${name}`, { secret: false, value: 'v' }]));
    const { client, close } = await connect([
      { method: 'GET', path: `/v1/apps/${AID}`, respond: () => ({ json: app({ runtime_env: env }) }) },
      { method: 'GET', path: '/v1/apps', respond: () => ({ json: Array.from({ length: 200 }, (_, i) => app({ id: `app_${i}`, slug: `s${i}`, name })) }) },
      { method: 'POST', path: `/v1/apps/${AID}/stop`, respond: () => ({ json: { id: AID, op: 'stop', state: 's'.repeat(60_000) } }) },
    ]);
    expectCut(await callTool(client, 'app_get', { app_id: AID }));
    expectCut(await callTool(client, 'app_list', {}));
    const stop = await callTool(client, 'app_lifecycle', { app_id: AID, action: 'stop' });
    expectFits(stop);
    expect(errorOf(stop)).toEqual({ code: 'answer_too_large' });
    await close();
  });
});

describe('app tools: list, status and lifecycle', () => {
  it('app_list stays within the byte budget with Unicode names, both channels, and says it was cut', async () => {
    const many = Array.from({ length: 200 }, (_, i) => app({ id: `app_${i}`, slug: `s${i}`, name: '界'.repeat(128), url: `https://${'u'.repeat(150)}.test/` }));
    const { client, close } = await connect([{ method: 'GET', path: '/v1/apps', respond: () => ({ json: many }) }]);
    const r = await callTool(client, 'app_list', {});
    expectCut(r);
    expect(r.text).toContain('apps shown]');
    await close();
  });

  it('app_list has every app of an organization with more than one page of them', async () => {
    const many = Array.from({ length: 250 }, (_, i) => app({ id: `app_${i}`, slug: `s${i}` }));
    const { client, close } = await connect([{ method: 'GET', path: '/v1/apps', respond: (c: any) => ({ json: c.query.cursor ? { apps: many.slice(200), next_cursor: null } : { apps: many.slice(0, 200), next_cursor: 'c1' } }) }]);
    const r = await callTool(client, 'app_list', {});
    const { apps, truncated } = r.structuredContent as any;
    expect([apps.length, truncated]).toEqual([250, false]);
    await close();
  });

  it('app_status reports state, recent releases and the last hour of metrics', async () => {
    const { m, client, close } = await connect([
      { method: 'GET', path: `/v1/apps/${AID}`, respond: () => ({ json: detail() }) },
      { method: 'GET', path: `/v1/apps/${AID}/metrics`, respond: () => ({ json: { points: [{ t: 1, cpu_pct: 20, mem_mb: 100 }, { t: 2, cpu_pct: 5, mem_mb: 120 }, { t: 3, cpu_pct: null, mem_mb: null }], mem_limit_mb: 512 } }) },
    ]);
    const r = await callTool(client, 'app_status', { app_id: AID });
    expect(m.calls.find((c) => c.path.endsWith('/metrics'))!.query.range).toBe('1h');
    expect((r.structuredContent as any).metrics).toEqual({ cpu_pct: 5, mem_mb: 120, peak_cpu_pct: 20, peak_mem_mb: 120, mem_limit_mb: 512, points: 2 });
    expect(r.text).toContain('state=running health=healthy');
    expect(leaks(r)).toEqual([]);
    await close();
  });

  it('lifecycle, rollback and delete hit their routes', async () => {
    let gone = {};
    const { m, client, close } = await connect([
      { method: 'POST', path: `/v1/apps/${AID}/restart`, respond: () => ({ status: 202, json: { id: AID, op: 'restart', state: 'deploying' } }) },
      { method: 'POST', path: `/v1/apps/${AID}/rollback`, respond: () => ({ status: 202, json: { queued: true, rolling_back_to: 1, deployment: ref, ...gone } }) },
      { method: 'DELETE', path: `/v1/apps/${AID}`, respond: () => ({ json: { id: AID, state: 'deleted' } }) },
    ]);
    expect((await callTool(client, 'app_lifecycle', { app_id: AID, action: 'restart' })).structuredContent).toEqual({ app_id: AID, action: 'restart', state: 'deploying', deployment: null });
    expect((await callTool(client, 'app_rollback', { app_id: AID, to_release: 1 })).structuredContent).toEqual({ app_id: AID, restoring: 1, deployment: ref });
    gone = { no_longer_shared: { runtime_env: ['TOKEN'], build_env: ['TOKEN', 'ARG'] } };
    const back = await callTool(client, 'app_rollback', { app_id: AID });
    expect([(back.structuredContent as any).no_longer_shared, back.text.includes('without them: TOKEN, ARG')]).toEqual([['TOKEN', 'ARG'], true]);
    expect((await callTool(client, 'app_delete', { app_id: AID })).structuredContent).toEqual({ app_id: AID, deleted: true });
    expect(m.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `POST /v1/apps/${AID}/restart`, `POST /v1/apps/${AID}/rollback`, `POST /v1/apps/${AID}/rollback`, `DELETE /v1/apps/${AID}`,
    ]);
    expect(m.calls[1].body).toEqual({ to_release: 1 });
    await close();
  });
});
