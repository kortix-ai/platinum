// Apps: what each call sends (method, path, query, body), that a bad id or map
// never leaves the client, that a change is sent once, and that a waited release
// that did not go live throws. Offline, except the redirect test's two loopback servers.
import { afterAll, beforeAll, describe, test, expect } from 'bun:test';
import { AppDeploymentNotLiveError, Platinum, PlatinumConnectionError, ValidationError } from '../src/index.js';

type Call = { method: string; url: URL; body?: any };

function client(respond: (c: Call) => unknown = () => ({}), status = 200, retries: number | 'default' = 0) {
  const calls: Call[] = [];
  const f = (async (url: any, init?: any) => {
    calls.push({ method: init?.method ?? 'GET', url: new URL(String(url)), body: init?.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify(respond(calls[calls.length - 1])), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { pt: new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: f, ...(retries === 'default' ? {} : { retries }) }), calls };
}

const path = (c: Call) => c.url.pathname;

describe('apps: create and update bodies', () => {
  test('create sends every field, bare env strings become { value }, secrets and access settings pass through', async () => {
    const { pt, calls } = client(() => ({ id: 'app_1', deployment: { id: 'dpl_1', seq: 1, status: 'queued' } }));
    const r = await pt.apps.create({
      slug: 'web', port: 3000, source: { kind: 'git', repo: 'https://github.com/o/r', ref: 'main' },
      runtime_env: { PLAIN: 'a', KEY: { value: 's3cret', secret: true } },
      build_env: { NODE_ENV: 'production' },
      sleep_after_minutes: null, access_mode: 'password', access_secret: 'open sesame',
    });
    expect(calls[0].method).toBe('POST');
    expect(path(calls[0])).toBe('/v1/apps');
    expect(calls[0].url.searchParams.has('wait_for_state')).toBe(false);
    expect(calls[0].body).toEqual({
      slug: 'web', port: 3000, source: { kind: 'git', repo: 'https://github.com/o/r', ref: 'main' },
      runtime_env: { PLAIN: { value: 'a' }, KEY: { value: 's3cret', secret: true } },
      build_env: { NODE_ENV: { value: 'production' } },
      sleep_after_minutes: null, access_mode: 'password', access_secret: 'open sesame',
    });
    expect(r.deployment?.id).toBe('dpl_1');
  });

  test('waitForLive asks for ?wait_for_state=live on create, update, deploy and rollback', async () => {
    const { pt, calls } = client(() => ({ deployment: { id: 'dpl_1', seq: 1, status: 'live' } }));
    await pt.apps.create({ slug: 'web', port: 80 }, { waitForLive: true });
    await pt.apps.update('app_1', { port: 81 }, { waitForLive: true });
    await pt.apps.deploy('app_1', undefined, { waitForLive: true });
    await pt.apps.rollback('app_1', { to_release: 2 }, { waitForLive: true });
    expect(calls.map((c) => c.url.searchParams.get('wait_for_state'))).toEqual(['live', 'live', 'live', 'live']);
    await pt.apps.deploy('app_1');
    expect(calls[4].url.searchParams.has('wait_for_state')).toBe(false);
  });

  test('update: env edits keep, unset (null) and set; sleep_after_minutes pass through', async () => {
    const { pt, calls } = client();
    await pt.apps.update('app_1', {
      runtime_env: { KEEP_ME: { keep: true }, GONE: null, NEW: 'v', TOKEN: { value: 't', secret: true } },
      sleep_after_minutes: 15, cpu: null,
    });
    expect(calls[0].method).toBe('PATCH');
    expect(path(calls[0])).toBe('/v1/apps/app_1');
    expect(calls[0].body).toEqual({
      runtime_env: { KEEP_ME: { keep: true }, GONE: null, NEW: { value: 'v' }, TOKEN: { value: 't', secret: true } },
      sleep_after_minutes: 15, cpu: null,
    });
  });

  test("env_mode is sent as given, and alone is not an edit", async () => {
    const { pt, calls } = client();
    await pt.apps.update('app_1', { env_mode: 'merge', runtime_env: { NEW: 'v', GONE: null } });
    await pt.apps.update('app_1', { env_mode: 'replace', build_env: {} });
    await pt.apps.update('app_1', { runtime_env: { A: 'x' } });
    expect(calls.map((c) => c.body)).toEqual([
      { env_mode: 'merge', runtime_env: { NEW: { value: 'v' }, GONE: null } },
      { env_mode: 'replace', build_env: {} },
      { runtime_env: { A: { value: 'x' } } },
    ]);
    await expect(pt.apps.update('app_1', { env_mode: 'merge' })).rejects.toThrow(/at least one field/);
    expect(calls).toHaveLength(3);
  });

  test('a malformed env value is refused before any request', async () => {
    const { pt, calls } = client();
    await expect(pt.apps.update('app_1', { runtime_env: { A: 1 as any } })).rejects.toThrow(/runtime_env.A must be/);
    await expect(pt.apps.create({ slug: 'x', port: 1, build_env: [] as any })).rejects.toThrow(/build_env must be a plain object/);
    expect(calls).toHaveLength(0);
  });
});

describe('apps: routes', () => {
  test('each method hits its route with its method, body and query', async () => {
    const { pt, calls } = client(() => []);
    await pt.apps.list();
    await pt.apps.get('app_1');
    await pt.apps.delete('app_1');
    await pt.apps.deploy('app_1', { source: { kind: 'image', image: 'nginx:1.27' } });
    await pt.apps.deployments('app_1');
    await pt.apps.getDeployment('app_1', 'dpl_2');
    await pt.apps.cancelDeployment('app_1', 'dpl_2');
    await pt.apps.rollback('app_1');
    await pt.apps.rollback('app_1', { to_deployment_id: 'dpl_1' });
    await pt.apps.stop('app_1');
    await pt.apps.start('app_1');
    await pt.apps.restart('app_1');
    await pt.apps.logs('app_1', { lines: 50 });
    await pt.apps.deploymentLogs('app_1', 'dpl_2', { cursor: 1234 });
    await pt.apps.metrics('app_1', { range: '24h' });
    await pt.apps.logs('app_1');
    expect(calls.map((c) => `${c.method} ${path(c)}${c.url.search}`)).toEqual([
      'GET /v1/apps?limit=200',
      'GET /v1/apps/app_1',
      'DELETE /v1/apps/app_1',
      'POST /v1/apps/app_1/deploy',
      'GET /v1/apps/app_1/deployments',
      'GET /v1/apps/app_1/deployments/dpl_2',
      'POST /v1/apps/app_1/deployments/dpl_2/cancel',
      'POST /v1/apps/app_1/rollback',
      'POST /v1/apps/app_1/rollback',
      'POST /v1/apps/app_1/stop',
      'POST /v1/apps/app_1/start',
      'POST /v1/apps/app_1/restart',
      'GET /v1/apps/app_1/logs?lines=50',
      'GET /v1/apps/app_1/deployments/dpl_2/logs?cursor=1234',
      'GET /v1/apps/app_1/metrics?range=24h',
      'GET /v1/apps/app_1/logs',
    ]);
    expect(calls[3].body).toEqual({ source: { kind: 'image', image: 'nginx:1.27' } });
    expect(calls[7].body).toEqual({});
    expect(calls[8].body).toEqual({ to_deployment_id: 'dpl_1' });
  });

  test('list reads page after page until the last', async () => {
    const pages: Record<string, unknown> = { '': { apps: [{ id: 'app_3' }, { id: 'app_2' }], next_cursor: 'at~app_2' }, 'at~app_2': { apps: [{ id: 'app_1' }], next_cursor: null } };
    const { pt, calls } = client((c) => pages[c.url.searchParams.get('cursor') ?? '']);
    expect((await pt.apps.list()).map((a) => a.id)).toEqual(['app_3', 'app_2', 'app_1']);
    expect(calls.map((c) => c.url.search)).toEqual(['?limit=200', '?limit=200&cursor=at~app_2']);
  });

  test('exec: the command once, with room for its own time; a shell line or a bad map never leaves', async () => {
    const answer = { exit_code: 3, stdout: 'out', stderr: '', duration_ms: 12, truncated: false };
    const { pt, calls } = client(() => answer);
    expect(await pt.apps.exec('app_1', { cmd: ['sh', '-c', 'exit 3'], cwd: '/srv', env: { A: 'x' }, timeout_ms: 500 })).toEqual(answer);
    await pt.apps.exec('app_1', { cmd: ['ls'] });
    expect(calls.map((c) => `${c.method} ${path(c)}`)).toEqual(['POST /v1/apps/app_1/exec', 'POST /v1/apps/app_1/exec']);
    expect(calls.map((c) => c.body)).toEqual([{ cmd: ['sh', '-c', 'exit 3'], cwd: '/srv', env: { A: 'x' }, timeout_ms: 500 }, { cmd: ['ls'] }]);
    for (const bad of ['ls -l', [], ['ls', 1]]) await expect(pt.apps.exec('app_1', { cmd: bad as any })).rejects.toThrow(/cmd must be/);
    for (const env of [{ A: { value: 'x' } }, new Map([['A', 'x']])]) await expect(pt.apps.exec('app_1', { cmd: ['ls'], env: env as any })).rejects.toThrow(/env must be/);
    expect(calls).toHaveLength(2);
    // The request outlives the command: the client's own timeout is shorter than either.
    const waits: number[] = [];
    const real = globalThis.setTimeout;
    globalThis.setTimeout = ((f: any, ms: number) => { waits.push(ms); return real(f, ms); }) as any;
    try {
      const short = new Platinum({ token: 't', apiUrl: 'http://t', timeoutMs: 1_000, retries: 0, fetch: (async () => Response.json(answer)) as any });
      await short.apps.exec('app_1', { cmd: ['ls'], timeout_ms: 85_000 });
      await short.apps.exec('app_1', { cmd: ['ls'] });
    } finally { globalThis.setTimeout = real; }
    expect(waits.filter((ms) => ms > 1_000)).toEqual([115_000, 60_000]);
  });

  test('an edit of only the access settings is sent', async () => {
    const { pt, calls } = client();
    await pt.apps.update('app_1', { access_mode: 'public' });
    await pt.apps.update('app_1', { access_secret: 'a new token' });
    await pt.apps.update('app_1', { access_mode: 'none' });
    expect(calls.map((c) => c.body)).toEqual([{ access_mode: 'public' }, { access_secret: 'a new token' }, { access_mode: 'none' }]);
  });

  test('connections: list, create, delete, repos', async () => {
    const { pt, calls } = client(() => ({}));
    await pt.apps.connections.list();
    await pt.apps.connections.create({ token: 'github_pat_x', name: 'ci' });
    await pt.apps.connections.delete('gc_1');
    await pt.apps.connections.repos('gc_1');
    expect(calls.map((c) => `${c.method} ${path(c)}`)).toEqual([
      'GET /v1/apps/connections',
      'POST /v1/apps/connections',
      'DELETE /v1/apps/connections/gc_1',
      'GET /v1/apps/connections/gc_1/repos',
    ]);
    expect(calls[1].body).toEqual({ token: 'github_pat_x', name: 'ci' });
  });
});

describe('apps: ids', () => {
  test('every path segment is validated before any request', async () => {
    const { pt, calls } = client();
    const bad = '../app_1';
    const refusals: Array<Promise<unknown>> = [
      pt.apps.get(bad), pt.apps.update(bad, {}), pt.apps.delete('a/b'), pt.apps.deploy(bad),
      pt.apps.getDeployment('app_1', bad), pt.apps.cancelDeployment('app_1', 'd?x'),
      pt.apps.deploymentLogs('app_1', ''), pt.apps.rollback('app_1', { to_deployment_id: bad }),
      pt.apps.stop(bad), pt.apps.logs(bad), pt.apps.metrics(bad),
      pt.apps.exec(bad, { cmd: ['ls'] }),
      pt.apps.connections.delete(bad), pt.apps.connections.repos('gc 1'),
    ];
    for (const p of refusals) await expect(p).rejects.toBeInstanceOf(ValidationError);
    await expect(pt.apps.getDeployment('app_1', bad)).rejects.toThrow(/deployment id must be/);
    await expect(pt.apps.connections.repos(bad)).rejects.toThrow(/connection id must be/);
    expect(calls).toHaveLength(0);
  });
});

describe('apps: maps and empty edits', () => {
  test('a Map, Date, array or class instance as an env map is refused before any request', async () => {
    const { pt, calls } = client();
    class Env { A = 'x'; }
    for (const env of [new Map([['A', 'x']]), new Date(), ['A'], new Env()]) {
      await expect(pt.apps.update('app_1', { runtime_env: env as any })).rejects.toThrow(/runtime_env must be a plain object/);
    }
    expect(calls).toHaveLength(0);
    await pt.apps.update('app_1', { runtime_env: Object.assign(Object.create(null), { A: 'x' }) });
    expect(calls[0].body).toEqual({ runtime_env: { A: { value: 'x' } } });
  });

  test('an edit naming nothing is refused; explicit empty maps and nulls are edits', async () => {
    const { pt, calls } = client();
    await expect(pt.apps.update('app_1', {})).rejects.toThrow(/at least one field/);
    await expect(pt.apps.update('app_1', { name: undefined, port: undefined })).rejects.toThrow(/at least one field/);
    expect(calls).toHaveLength(0);
    for (const edit of [{ runtime_env: {} }, { sleep_after_minutes: null }, { name: null }]) {
      await pt.apps.update('app_1', edit);
    }
    expect(calls.map((c) => c.body)).toEqual([{ runtime_env: {} }, { sleep_after_minutes: null }, { name: null }]);
  });
});

describe('apps: waited releases', () => {
  test('a waited edit whose release did not go live throws with the release; live or none resolves', async () => {
    for (const status of ['failed', 'cancelled', 'superseded', 'building', 'checking']) {
      const answer = { id: 'app_1', redeployed: true, deployment: { id: 'dpl_2', seq: 2, status, error: status === 'failed' ? 'health check failed' : null } };
      const { pt } = client(() => answer);
      const err = await pt.apps.update('app_1', { port: 81 }, { waitForLive: true }).catch((e) => e);
      expect(err).toBeInstanceOf(AppDeploymentNotLiveError);
      expect(err.deployment).toEqual(answer.deployment);
      expect(err.body).toEqual(answer);
      expect(err.code).toBe('release_not_live');
    }
    const live = client(() => ({ id: 'app_1', deployment: { id: 'dpl_2', seq: 2, status: 'live' } }));
    expect((await live.pt.apps.update('app_1', { port: 81 }, { waitForLive: true })).deployment?.status).toBe('live');
    const none = client(() => ({ id: 'app_1', redeploy_queued: false }));
    expect((await none.pt.apps.update('app_1', { name: 'n' }, { waitForLive: true })).redeploy_queued).toBe(false);
    // Not waited: a queued release is the normal answer.
    const queued = client(() => ({ id: 'app_1', deployment: { id: 'dpl_2', seq: 2, status: 'queued' } }));
    expect((await queued.pt.apps.update('app_1', { port: 81 })).deployment?.status).toBe('queued');
  });

  test("a waited deploy, rollback or create the API answers 502 throws the same error", async () => {
    const body = { id: 'dpl_3', seq: 3, status: 'failed', error: 'build failed', deployment: { id: 'dpl_3', seq: 3, status: 'failed', error: 'build failed' } };
    const { pt } = client(() => body, 502);
    for (const call of [
      () => pt.apps.deploy('app_1', undefined, { waitForLive: true }),
      () => pt.apps.rollback('app_1', undefined, { waitForLive: true }),
      () => pt.apps.create({ slug: 'a', port: 1, source: { kind: 'image', image: 'nginx:1.27' } }, { waitForLive: true }),
    ]) {
      const err = await call().catch((e) => e);
      expect(err).toBeInstanceOf(AppDeploymentNotLiveError);
      expect(err.deployment.id).toBe('dpl_3');
    }
  });
});

describe('apps: a change is sent once', () => {
  test('a 503 unavailable is not resent for any change, with the default retries on', async () => {
    const { pt, calls } = client(() => ({ error: 'unavailable', code: 'unavailable' }), 503, 'default');
    const changes: Array<[string, () => Promise<unknown>]> = [
      ['POST /v1/apps', () => pt.apps.create({ slug: 'a', port: 1 })],
      ['PATCH /v1/apps/app_1', () => pt.apps.update('app_1', { port: 2 })],
      ['DELETE /v1/apps/app_1', () => pt.apps.delete('app_1')],
      ['POST /v1/apps/app_1/deploy', () => pt.apps.deploy('app_1')],
      ['POST /v1/apps/app_1/rollback', () => pt.apps.rollback('app_1')],
      ['POST /v1/apps/app_1/stop', () => pt.apps.stop('app_1')],
      ['POST /v1/apps/app_1/start', () => pt.apps.start('app_1')],
      ['POST /v1/apps/app_1/restart', () => pt.apps.restart('app_1')],
      ['POST /v1/apps/app_1/deployments/dpl_1/cancel', () => pt.apps.cancelDeployment('app_1', 'dpl_1')],
      ['POST /v1/apps/app_1/exec', () => pt.apps.exec('app_1', { cmd: ['ls'] })],
      ['POST /v1/apps/connections', () => pt.apps.connections.create({ token: 'github_pat_x' })],
      ['DELETE /v1/apps/connections/gc_1', () => pt.apps.connections.delete('gc_1')],
    ];
    for (const [route, call] of changes) {
      const before = calls.length;
      await expect(call()).rejects.toMatchObject({ status: 503 });
      expect(calls.slice(before).map((c) => `${c.method} ${c.url.pathname}`)).toEqual([route]);
    }
  });
});

describe('apps: redirects are refused', () => {
  // Two real servers: the API answers every request with a redirect to the other origin.
  let other: ReturnType<typeof Bun.serve>;
  let api: ReturnType<typeof Bun.serve>;
  const reached: string[] = [];
  let code = 307;
  beforeAll(() => {
    other = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async (r) => { reached.push(`${r.method} ${new URL(r.url).pathname} ${await r.text()}`); return Response.json({}); } });
    api = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (r) => new Response(null, { status: code, headers: { location: `http://127.0.0.1:${other.port}${new URL(r.url).pathname}` } }) });
  });
  afterAll(() => { other.stop(true); api.stop(true); });

  for (const status of [307, 308]) {
    test(`a ${status} to another origin fails, and the other origin receives nothing`, async () => {
      code = status;
      reached.length = 0;
      const pt = new Platinum({ token: 'tok', apiUrl: `http://127.0.0.1:${api.port}`, retries: 0, regionalRouting: false });
      const secret = { value: 's3cret-value', secret: true };
      await expect(pt.apps.create({ slug: 'a', port: 1, runtime_env: { KEY: secret }, source: { kind: 'git', repo: 'https://github.com/o/r', token: 'ghp_tok' } }))
        .rejects.toBeInstanceOf(PlatinumConnectionError);
      await expect(pt.apps.update('app_1', { runtime_env: { KEY: secret } })).rejects.toBeInstanceOf(PlatinumConnectionError);
      await expect(pt.apps.connections.create({ token: 'github_pat_x' })).rejects.toBeInstanceOf(PlatinumConnectionError);
      await expect(pt.apps.get('app_1')).rejects.toBeInstanceOf(PlatinumConnectionError);
      expect(reached).toEqual([]);
    });
  }
});

describe('apps: waited edits, org-wide reads and edit checks', () => {
  test('a waited edit that queued a release must name it live: missing, null, {} or a missing status throw', async () => {
    const answers: unknown[] = [
      { redeploy_queued: true },
      { redeploy_queued: true, deployment: null },
      { redeploy_queued: true, deployment: {} },
      { redeploy_queued: true, deployment: { id: 'dpl_2', seq: 2 } },
      { redeploy_queued: true, deployment: { id: 'dpl_2', seq: 2, status: '' } },
      { redeploy_queued: false, deployment: {} },
    ];
    for (const answer of answers) {
      const { pt } = client(() => answer);
      const err = await pt.apps.update('app_1', { port: 81 }, { waitForLive: true }).catch((e) => e);
      expect(err).toBeInstanceOf(AppDeploymentNotLiveError);
      expect(err.deployment).toBeNull();
      expect(err.message).not.toContain('undefined');
      expect(err.message).toContain('did not go live');
    }
    // Nothing queued, nothing named: the edit changed nothing that runs.
    for (const answer of [{ redeploy_queued: false }, { redeploy_queued: false, deployment: null }, {}]) {
      const { pt } = client(() => answer);
      await expect(pt.apps.update('app_1', { name: 'n' }, { waitForLive: true })).resolves.toEqual(answer as any);
    }
  });

  test('listDeployments and githubInstall read their routes', async () => {
    const { pt, calls } = client((c) => (c.url.pathname.endsWith('/install') ? { url: 'https://github.com/apps/x/installations/new?state=s' } : []));
    expect(await pt.apps.listDeployments()).toEqual([]);
    expect((await pt.apps.githubInstall()).url).toContain('installations/new');
    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual(['GET /v1/apps/deployments', 'GET /v1/apps/github/install']);
  });

  test("env_mode is only 'replace' or 'merge', and an edit with no field this SDK knows is refused", async () => {
    const { pt, calls } = client();
    for (const env_mode of ['Merge', null, 'append', 1]) {
      await expect(pt.apps.update('app_1', { env_mode: env_mode as any, runtime_env: { A: 'x' } })).rejects.toThrow(/env_mode must be 'replace' or 'merge'/);
    }
    await expect(pt.apps.update('app_1', { colour: 'blue' } as any)).rejects.toThrow(/at least one field/);
    expect(calls).toHaveLength(0);
    await pt.apps.update('app_1', { colour: 'blue', port: 81 } as any);
    expect(calls[0].body).toEqual({ colour: 'blue', port: 81 });
  });
});
