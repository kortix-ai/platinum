// `pt app project`, and `--project` on an app: what each command asks of the API and what it tells the user.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
let server: ReturnType<typeof Bun.serve>;
let calls: { method: string; path: string; body: any }[] = [];
/** An API from before projects: it takes the word for an app's id, and leaves out what it does not know. */
let old = false;
/** One that has projects, and takes no app into one yet: it does not say which are in it, nor what they share. */
let bare = false;
const NOTHING = { status: 200, body: { deployments: [], refused: [] } };
/** What a deploy of the project answers, by the app it is to go on after. */
let deployed: Record<string, { status: number; body: object }> = {};
const API = { id: 'app_1', slug: 'api', name: null, changes_not_deployed: true }, WEB = { id: 'app_2', slug: 'web', name: null, changes_not_deployed: false };
const shop = { id: 'prj_1', name: 'Shop', apps: [API, WEB], runtime_env: { TOKEN: { secret: true } }, build_env: { ARG: { secret: false, value: 'b' } } };

beforeAll(() => {
  server = Bun.serve({ port: 0, async fetch(req) {
    const u = new URL(req.url), body = req.method === 'GET' ? null : await req.json().catch(() => null);
    if (!u.pathname.startsWith('/v1/')) return new Response('');   // something on the machine that looks at every port that opens
    calls.push({ method: req.method, path: u.pathname, body });
    if (u.pathname.startsWith('/v1/apps/projects')) {
      if (old) return Response.json({ error: 'app not found' }, { status: 404 });
      if (u.pathname.endsWith('/prj_gone')) return Response.json({ error: 'project not found', code: 'project_not_found' }, { status: 404 });
      if (u.pathname.endsWith('/deploy')) { const { status, body } = deployed[u.searchParams.get('after') ?? ''] ?? NOTHING; return Response.json(body, { status }); }
      if (req.method === 'DELETE') return u.pathname.endsWith('/prj_2') ? Response.json({ id: 'prj_2', deleted: true }) : Response.json({ error: 'the project still has 2 apps; take them out or delete them first', code: 'project_has_apps', apps: ['api', 'web'] }, { status: 409 });
      if (u.pathname === '/v1/apps/projects' && req.method === 'GET') return Response.json([shop, { ...shop, id: 'prj_2', name: 'Blog', apps: [] }].map(({ apps, runtime_env, build_env, ...p }) => (bare ? p : { ...p, apps, runtime_env, build_env })));
      if (bare) return Response.json({ id: shop.id, name: shop.name });
      return Response.json({ ...shop, ...(body?.name ? { name: body.name } : {}) }, { status: req.method === 'POST' ? 201 : 200 });
    }
    if (u.pathname.endsWith('/rollback')) return Response.json({ rolling_back_to: 1, deployment: { id: 'dpl_3', seq: 3, status: 'queued' }, ...(body.to_release ? {} : { no_longer_shared: { runtime_env: ['TOKEN'], build_env: ['ARG', 'TOKEN'] } }) }, { status: 202 });
    if (req.method === 'PATCH') return Response.json({ id: 'app_1', redeploy_queued: false, ...(old ? {} : { project_id: body.project_id }) });
    return Response.json({ id: 'app_1', slug: 'api', deployment: { id: 'dpl_1', seq: 1, status: 'queued' } }, { status: 201 });
  } });
});
afterAll(() => server?.stop(true));
beforeEach(() => { calls = []; old = bare = false; deployed = {}; });

async function pt(args: string[], stdin = '', output = 'table'): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn([process.execPath, MAIN, 'app', ...args, '--api-url', `http://127.0.0.1:${server.port}`], {
    stdin: new TextEncoder().encode(stdin), stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: output },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

test('ls, get, create and rename', async () => {
  const list = await pt(['project', 'ls']);
  expect(list.out).toMatch(/Shop\s+api, web\s+prj_1/);
  expect(list.out).toMatch(/Blog\s+-\s+prj_2/);
  expect(JSON.parse((await pt(['project', 'get', 'prj_1'], '', 'json')).out)).toEqual(shop);
  calls = [];
  const made = await pt(['project', 'create', 'My shop']);
  expect([made.code, made.err]).toEqual([0, expect.stringContaining('created My shop → prj_1')]);
  await pt(['project', 'rename', 'prj_1', 'The shop']);
  expect(calls).toEqual([{ method: 'POST', path: '/v1/apps/projects', body: { name: 'My shop' } }, { method: 'PATCH', path: '/v1/apps/projects/prj_1', body: { name: 'The shop' } }]);
  expect((await pt(['project', 'get', 'prj_gone'])).err).toContain('project not found');
});

test('env sends only what is named, a secret from a pipe, and says which apps wait for it', async () => {
  const r = await pt(['project', 'env', 'prj_1', '--set', 'A=1', '--secret', 'TOKEN', '--unset', 'OLD'], 'shh\n');
  expect(calls).toEqual([{ method: 'PATCH', path: '/v1/apps/projects/prj_1', body: { env_mode: 'merge', runtime_env: { A: { value: '1' }, TOKEN: { value: 'shh', secret: true }, OLD: null } } }]);
  expect(r.err).toContain('not deployed yet to api: pt app project deploy prj_1');
  expect(r.err).not.toContain('shh');
  await pt(['project', 'env', 'prj_1', '--build', '--set', 'ARG=2']);
  expect(calls[1]!.body).toEqual({ env_mode: 'merge', build_env: { ARG: { value: '2' } } });
  // From a file, as an app's are: each a secret.
  const file = join(mkdtempSync(join(tmpdir(), 'pt-env-')), '.env');
  writeFileSync(file, 'KEY=file-secret\n');
  const from = await pt(['project', 'env', 'prj_1', '--env-file', file]);
  expect([calls[2]!.body, from.err]).toEqual([{ env_mode: 'merge', runtime_env: { KEY: { value: 'file-secret', secret: true } } }, expect.stringContaining('KEY (secret)')]);
  // With nothing to change it shows them.
  expect([JSON.parse((await pt(['project', 'env', 'prj_1'], '', 'json')).out), JSON.parse((await pt(['project', 'env', 'prj_1', '--build'], '', 'json')).out)]).toEqual([shop.runtime_env, shop.build_env]);
  calls = [];
  expect((await pt(['project', 'env', 'prj_1', '--set', 'A'])).code).toBe(1);
  expect(calls).toEqual([]);
});

test('deploy says what went and what was refused, and fails when any was', async () => {
  expect(await pt(['project', 'deploy', 'prj_1'])).toMatchObject({ code: 0, err: expect.stringContaining('nothing to deploy') });
  const went = { app_id: 'app_1', slug: 'api', deployment: { id: 'dpl_1', seq: 4, status: 'queued' } }, not = { app_id: 'app_2', slug: 'web', error: 'no such volume', code: 'volume_not_found' };
  deployed = { '': { status: 202, body: { deployments: [went], refused: [] } } };
  expect(await pt(['project', 'deploy', 'prj_1'])).toMatchObject({ code: 0, err: expect.stringContaining('api: deploying release 4') });
  deployed = { '': { status: 202, body: { deployments: [went], refused: [not] } } };
  expect(await pt(['project', 'deploy', 'prj_1'])).toMatchObject({ code: 1, err: expect.stringMatching(/api: deploying release 4\n.*web: no such volume/) });
  deployed = { '': { status: 409, body: { deployments: [], refused: [not] } } };
  expect(await pt(['project', 'deploy', 'prj_1'])).toMatchObject({ code: 1, err: expect.stringContaining('web: no such volume') });
});

test('deploy goes on where the answer says, past apps that are refused each time', async () => {
  const not = { app_id: 'app_1', slug: 'api', error: 'no such volume', code: 'volume_not_found' }, went = { app_id: 'app_2', slug: 'web', deployment: { id: 'dpl_1', seq: 4, status: 'queued' } };
  deployed = { '': { status: 409, body: { deployments: [], refused: [not], not_asked: 1, next: 'api' } }, api: { status: 202, body: { deployments: [went], refused: [] } } };
  const r = await pt(['project', 'deploy', 'prj_1'], '', 'json');
  expect([r.code, JSON.parse(r.out), calls.length]).toEqual([1, { deployments: [went], refused: [not] }, 2]);
  // One that fails on the way does not hide what the ones before it did.
  deployed = { '': { status: 202, body: { deployments: [went], refused: [], not_asked: 1, next: 'web' } }, web: { status: 402, body: { error: 'insufficient credits', code: 'insufficient_credits' } } };
  const cut = await pt(['project', 'deploy', 'prj_1'], '', 'json');
  expect([cut.code, JSON.parse(cut.out).deployments, cut.err]).toEqual([1, [went], expect.stringContaining('insufficient credits')]);
});

test('rm of a project with apps names them and how to take one out', async () => {
  const r = await pt(['project', 'rm', 'prj_1']);
  expect([r.code, r.err]).toEqual([1, expect.stringMatching(/still has 2 apps[\s\S]*api, web[\s\S]*--clear-project/)]);
  expect(await pt(['project', 'rm', 'prj_2'])).toMatchObject({ code: 0, err: expect.stringContaining('deleted prj_2') });
});

test('an app is put in a project by set and create, and taken out', async () => {
  expect(await pt(['set', 'app_1', '--project', 'prj_1'])).toMatchObject({ code: 0, err: expect.stringContaining('no redeploy needed') });
  await pt(['set', 'app_1', '--clear-project']);
  expect(calls.map((c) => c.body)).toEqual([{ project_id: 'prj_1' }, { project_id: null }]);
  calls = [];
  expect(await pt(['set', 'app_1', '--project', 'prj_1', '--clear-project'])).toMatchObject({ code: 1, err: expect.stringContaining('give one') });
  expect(calls).toEqual([]);
  expect((await pt(['create', 'api', '--image', 'nginx:1.27', '--port', '80', '--project', 'prj_1'])).code).toBe(0);
  expect(calls.at(-1)).toEqual({ method: 'POST', path: '/v1/apps', body: { slug: 'api', port: 80, project_id: 'prj_1', source: { kind: 'image', image: 'nginx:1.27' } } });
  calls = [];
  expect(await pt(['create', 'api', '--image', 'nginx:1.27', '--port', '80', '--project', 'prj_gone'])).toMatchObject({ code: 1, err: expect.stringContaining('project not found') });
  expect(calls.map((c) => c.method)).toEqual(['GET']);
});

test('a rollback names what its release has from a project that does not share it any more', async () => {
  expect(await pt(['rollback', 'app_1'])).toMatchObject({ code: 0, err: expect.stringContaining('has TOKEN, ARG from a project that does not share them any more; the next one will not') });
  const r = await pt(['rollback', 'app_1', '--release', '1']);
  expect([r.code, r.err.includes('any more')]).toEqual([0, false]);
});

test('a server that has projects and takes no app into one yet still lists them, and is told that it shares nothing', async () => {
  bare = true;
  expect((await pt(['project', 'ls'])).out).toMatch(/Shop\s+-\s+prj_1/);
  expect(await pt(['project', 'env', 'prj_1'])).toMatchObject({ code: 1, err: expect.stringContaining('cannot share variables in a project yet') });
});

test('a server from before projects is told apart, and no app is made there', async () => {
  old = true;
  for (const line of [['project', 'ls'], ['project', 'create', 'x'], ['project', 'deploy', 'prj_1'], ['create', 'api', '--image', 'nginx:1.27', '--port', '80', '--project', 'prj_1']]) {
    expect(await pt(line)).toMatchObject({ code: 1, err: expect.stringContaining('this server has no projects yet') });
  }
  expect(calls.filter((c) => c.path === '/v1/apps')).toEqual([]);
  expect(await pt(['set', 'app_1', '--project', 'prj_1'])).toMatchObject({ code: 1, err: expect.stringContaining('does not support projects') });
});
