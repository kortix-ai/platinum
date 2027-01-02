// platinum.toml, the settings beside an app's code: how it is read, and what `pt app deploy .` makes of it.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAppFile } from '../src/commands/appConfig';
import { changesTo } from '../src/commands/appSettings';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
let root = '', dir = '', n = 0;
beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'pt-app-config-')); });
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => { dir = join(root, `f${n++}`); mkdirSync(dir); writeFileSync(join(dir, 'Dockerfile'), 'FROM nginx:1.27\nEXPOSE 8080\n'); });
const toml = (text: string | Uint8Array) => writeFileSync(join(dir, 'platinum.toml'), text);

const FULL = `# shop
name = "shop"
port = 3000
extra_port = "admin=9000"
health_path = "healthz"
cpu = 2
ram = 1024
replicas = 2
region = "eu"
dockerfile = "docker/web.Dockerfile"
start_cmd = "node worker.js --name 'a b'"
release_cmd = "psql postgres://shop:$DB_PASSWORD@db/shop -f up.sql"
start_timeout = 10
release_timeout = 0
volumes = ["uploads:/data", "assets:/srv/assets:ro:subdir=/img"]
sleep = 15
access = "password"

[env]
LOG_LEVEL = "info"
LIST = "a,b=c"
EMPTY = ""
`;

test('the file reads as the flags it stands for, and its variables whole', () => {
  toml(FULL);
  expect(readAppFile(dir)).toMatchObject({
    args: { app: 'shop', port: '3000', 'extra-port': 'admin=9000', 'health-path': 'healthz', cpu: '2', ram: '1024', replicas: '2', region: 'eu', dockerfile: 'docker/web.Dockerfile',
      'start-cmd': "node worker.js --name 'a b'", 'release-cmd': 'psql postgres://shop:$DB_PASSWORD@db/shop -f up.sql', 'start-timeout': '10', 'release-timeout': '0',
      volume: ['uploads:/data', 'assets:/srv/assets:ro:subdir=/img'], 'sleep-after': '15', access: 'password' },
    env: { LOG_LEVEL: 'info', LIST: 'a,b=c', EMPTY: '' },
  });
  toml('access = "none"\nhealth_cmd = "pg_isready -q"\nhealth_path = "none"\n');
  expect(readAppFile(dir).args).toEqual({ access: 'none', 'health-cmd': 'pg_isready -q', 'health-path': 'none' });
  rmSync(join(dir, 'platinum.toml'));
  expect(readAppFile(dir)).toMatchObject({ args: {}, env: {} });
  toml('\ufeff');
  expect(readAppFile(dir)).toMatchObject({ args: {}, env: {} });
});

const S = 'hunter2value';
test('what it cannot mean is refused by name and line, and no value is repeated', () => {
  for (const [text, says, line] of [
    [`name = "shop"\n\nprot = "${S}"\n`, 'unknown key "prot"', 3], [`name = "shop"\n[enviroment]\nA = "${S}"\n`, 'unknown key "enviroment"', 2], [`# x\nname = """\n${S}"""\nslepe = "${S}"`, 'unknown key "slepe"', 4],
    [`start_cmd = ["node", "${S}"]`, 'start_cmd must be text, in quotes', 1], [`port = 80\nrelease_cmd = ""`, 'release_cmd is empty', 2],
    [`port = 80\nvolumes = "${S}:/data"`, 'volumes must be a list of texts', 2], [`volumes = ["a:/data", 5]`, 'volumes must be a list of texts', 1], [`[volumes]\nA = "${S}"`, 'volumes must be a list of texts', 1],
    [`port = 80\nvolumes = ["a:/data", "a:/b:${S}"]`, '--volume number 2: an app\'s mount takes ro and subdir', 2], [`volumes = ["a:/data", "b:/data"]`, '--volume number 2: another volume is mounted at the same place', 1],
    [`replicas = ["${S}"]`, 'replicas must be a number like 2, or a range in quotes', 1], [`replicas = ""`, 'replicas is empty', 1], [`replicas = 2\nreplicas_cpu = "${S}"`, 'replicas_cpu must be a whole number', 2],
    [`sleep = "${S}"`, 'sleep must be a whole number, without quotes', 1], [`port = 80\naccess = "${S}"`, 'access is public, password, token or none', 2], [`access = { password = "${S}" }`, 'access must be text, in quotes', 1],
    [`port = "${S}"`, 'port must be a whole number, without quotes', 1], [`cpu = 2\nname = 5`, 'name must be text, in quotes', 2], [`region = ["${S}"]`, 'region must be text, in quotes', 1], [`name = ""`, 'name is empty', 1],
    [`port = 3000\nname = "${S}"\nport = 80`, '"port" is there twice', 3], [`[env]\nA = "${S}"\nB = "x"\n"A" = "${S}"`, '"A" is there twice', 4], [`[env]\nA = "${S}"\n[env]\nB = "x"`, '"env" is there twice', 3],
    [`env = "${S}"`, 'env must be a table: [env]', 1], [`[[env]]\nA = "${S}"`, 'env must be a table: [env]', 1],
    [`[env]\nA = "x"\nPORT = 3000`, 'PORT in [env] must be text, in quotes', 3], [`[env.web]\nA = "${S}"`, 'web in [env] must be text, in quotes', 1], [`[env]\n\n"1A" = "${S}"`, '"1A" in [env] is not a variable name', 3],
    [`[env]\n__proto__ = "${S}"`, '"__proto__" in [env] is not a variable name', 2], [`[env]\nA = "${S}\\u0000"`, 'A in [env] must not contain NUL', 2],
    [`port = 3000\nname = "${S}`, 'not valid TOML', 2], [`port = 3000\n${S}`, 'not valid TOML', 2],
  ] as const) {
    toml(text);
    let said = '';
    try { readAppFile(dir); } catch (e: any) { said = `${e.message}\n${e.hint ?? ''}`; }
    expect([text, said.includes(`platinum.toml line ${line}: ${says}`) || said, said.includes(S)]).toEqual([text, true, false]);
  }
  toml(new Uint8Array([0x61, 0xff]));
  expect(() => readAppFile(dir)).toThrow('platinum.toml is not UTF-8 text');
  rmSync(join(dir, 'platinum.toml'));
  mkdirSync(join(dir, 'platinum.toml'));
  expect(() => readAppFile(dir)).toThrow('platinum.toml cannot be read');
});

test('a secret is refused wherever it is put, and says where it goes', () => {
  for (const [text, line] of [
    [`[secrets]\nA = "${S}"`, 1], [`port = 80\n[secret]\nA = "${S}"`, 2], [`API_KEY = "${S}"`, 1], [`access = "password"\naccess_secret = "${S}"`, 2],
    ...['API_KEY', 'STRIPE_SECRET', 'DB_PASSWORD', 'GITHUB_TOKEN', 'SECRET_KEY_BASE', 'AWS_ACCESS_KEY_ID', 'apiKey', 'privateKey', 'DB_PWD', 'GCP_CREDENTIALS'].map((k) => [`[env]\n${k} = "${S}"`, 2] as const),
    [`[env]\nDATABASE_URL = "postgres://me:${S}@db.example.com/shop"`, 2], [`[env]\nX = "redis://:${S}@cache:6379"`, 2],
    [`port = 80\nrelease_cmd = "psql 'postgres://me:${S}@db/shop' -f up.sql"`, 2], [`start_cmd = "DB=postgres://me:${S}@db/shop node a.js"`, 1],
  ] as const) {
    toml(text);
    let e: any;
    try { readAppFile(dir); } catch (x) { e = x; }
    expect([text, e?.message.startsWith(`platinum.toml line ${line}: `), e?.hint?.includes('pt app env'), e?.hint?.includes('--secret'), `${e?.message}${e?.hint}`.includes(S)]).toEqual([text, true, true, true, false]);
  }
  toml('[env]\nMAX_TOKENS = "5"\nTOKEN_LIMIT = "5"\nSTRIPE_PUBLISHABLE_KEY = "pk"\nNEXT_PUBLIC_API_KEY = "x"\nDATABASE_URL = "postgres://db.example.com/shop"\nMONKEY = "x"\nAUTHOR = "me"\nSITE = "https://a.example/x:y@z"');
  expect(Object.keys(readAppFile(dir).env)).toHaveLength(8);
});

// ── the deploy, against an API that answers as apps/api does ──
let server: ReturnType<typeof Bun.serve>;
let calls: { method: string; path: string; body: any }[] = [];
let app: Record<string, any> | null = null;
const VOLUMES: Record<string, string> = { uploads: 'vol_01TEST00000000000000000001', assets: 'vol_01TEST00000000000000000002', vol_x: 'vol_01TEST00000000000000000003' };
const LIVE = {
  id: 'app_9', slug: 'shop', url: 'https://shop.apps.test/', source: { kind: 'source', context_s3_key: 'old' }, region: null, stopped_at: null,
  port: 8080, healthPath: '/', cpu: null, ramMb: null, runtime_env: { LOG_LEVEL: { secret: false, value: 'debug' }, MINE: { secret: false, value: 'kept' }, TOKEN: { secret: true } }, build_env: {},
};
beforeAll(() => {
  server = Bun.serve({ port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === '/') return new Response('');   // something on the machine that looks at every port that opens
    if (path === '/upload') { calls.push({ method: 'PUT', path, body: null }); return new Response(''); }
    const body = req.method === 'GET' ? null : await req.json().catch(() => null);
    calls.push({ method: req.method, path, body });
    const deployment = { id: 'dpl_1', seq: 4, status: 'queued' };
    if (path.endsWith('/presign')) return Response.json({ context_s3_key: 'new', upload_url: `http://127.0.0.1:${server.port}/upload` });
    const volume = path.startsWith('/v1/volumes/') && decodeURIComponent(path.slice('/v1/volumes/'.length));
    if (volume === 'hidden') return Response.json({ error: 'needs volumes:read', code: 'insufficient_scope' }, { status: 403 });
    if (volume) return VOLUMES[volume] ? Response.json({ id: VOLUMES[volume], name: volume }) : Response.json({ error: 'volume not found', code: 'volume_not_found' }, { status: 404 });
    if (req.method === 'GET') return Response.json(app ? [app] : []);
    // An edit of a stopped app is kept for its start: it queues no release.
    if (req.method === 'PATCH') return Response.json(app!.stopped_at ? { ...app, redeploy_queued: false } : { ...app, redeploy_queued: true, deployment });
    return Response.json({ id: 'app_9', slug: 'shop', deployment, start_cmd: body?.start_cmd, release_cmd: body?.release_cmd, ports: body?.ports,
      start_timeout_minutes: body?.start_timeout_minutes, release_timeout_minutes: body?.release_timeout_minutes }, { status: 202 });
  } });
});
afterAll(() => server?.stop(true));
afterEach(() => { calls = []; app = null; });
const deploy = (...flags: string[]) => deployWith({}, ...flags);
async function deployWith(env: Record<string, string>, ...flags: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, 'app', 'deploy', dir, ...flags], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, PT_APP_ACCESS_SECRET: '', PLATINUM_API_KEY: 'pt_live_test', PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, PLATINUM_OUTPUT: 'json', NO_COLOR: '1', HOME: root, ...env },
  });
  const [, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, err };
}
const writes = () => calls.filter((c) => c.path.startsWith('/v1/apps') && c.method !== 'GET');
const NEW = { kind: 'source', context_s3_key: 'new' };

test('the first deploy creates the app the file describes; a flag wins over it', async () => {
  mkdirSync(join(dir, 'docker'));
  writeFileSync(join(dir, 'docker/web.Dockerfile'), 'FROM nginx:1.27\n');
  toml(FULL.replace('access = "password"', 'access = "public"'));
  const r = await deploy();
  expect([r.code, writes()]).toEqual([0, [{ method: 'POST', path: '/v1/apps', body: {
    slug: 'shop', port: 3000, ports: { admin: 9000 }, health_path: '/healthz', cpu: 2, ram_mb: 1024, replicas: 2, region: 'eu',
    start_cmd: ['sh', '-c', "node worker.js --name 'a b'"], release_cmd: ['sh', '-c', 'psql postgres://shop:$DB_PASSWORD@db/shop -f up.sql'],
    start_timeout_minutes: 10, release_timeout_minutes: null, sleep_after_minutes: 15, access_mode: 'public', volumes: { '/data': { volume: VOLUMES.uploads }, '/srv/assets': { volume: VOLUMES.assets, read_only: true, subdir: '/img' } },
    runtime_env: { LOG_LEVEL: { value: 'info' }, LIST: { value: 'a,b=c' }, EMPTY: { value: '' } } } },
    // Its code goes in once the answer has the setting: a server from before it would run the app without.
    { method: 'POST', path: '/v1/apps/app_9/deploy', body: { source: { ...NEW, dockerfile: 'docker/web.Dockerfile' } } }]]);
  calls = [];
  await deploy('--app', 'other', '--port', '81', '--dockerfile', 'Dockerfile', '--env', 'LOG_LEVEL=warn', '--secret', 'EMPTY=x');
  expect(writes()[0]!.body).toMatchObject({ slug: 'other', port: 81, health_path: '/healthz',
    runtime_env: { LOG_LEVEL: { value: 'warn' }, LIST: { value: 'a,b=c' }, EMPTY: { value: 'x', secret: true } } });
  expect(writes()[1]!.body).toEqual({ source: { ...NEW, dockerfile: 'Dockerfile' } });
}, 30_000);

test('a later deploy changes what differs in the same release, says what, and leaves the rest', async () => {
  app = LIVE;
  toml('name = "shop"\nport = 3000\nhealth_path = "/"\n[env]\nLOG_LEVEL = "info"\nNEW = "1"\n');
  const r = await deploy();
  expect(r.code).toBe(0);
  // One request, so one release. MINE is only on the app: kept, by a control plane that knows env_mode and by one that does not.
  expect(writes()).toEqual([{ method: 'PATCH', path: '/v1/apps/app_9', body: { source: NEW, port: 3000, env_mode: 'merge',
    runtime_env: { LOG_LEVEL: { value: 'info' }, MINE: { keep: true }, TOKEN: { keep: true }, NEW: { value: '1' } } } }]);
  expect(r.err).toContain('changes port, LOG_LEVEL, NEW');
  expect(r.err).toContain('release 4 (dpl_1)');
  calls = [];
  toml('name = "shop"\nport = 8080\n[env]\nLOG_LEVEL = "debug"\n');
  const same = await deploy();
  expect(writes()).toEqual([{ method: 'POST', path: '/v1/apps/app_9/deploy', body: { source: NEW } }]);
  expect(same.err).not.toContain('changes');
  calls = [];
  await deploy('--port', '90', '--secret', 'TOKEN=t2');
  expect(writes()).toEqual([{ method: 'PATCH', path: '/v1/apps/app_9', body: { source: NEW, port: 90, env_mode: 'merge',
    runtime_env: { LOG_LEVEL: { keep: true }, MINE: { keep: true }, TOKEN: { value: 't2', secret: true } } } }]);
}, 30_000);

test('a setting the API answers in snake case, or as a list or a map, is a change only when it differs', () => {
  const is = { ramMb: 1024, sleep_after_minutes: 15, release_cmd: ['sh', '-c', 'npm run migrate'], volumes: { '/data': { volume: 'vol_1', read_only: true }, '/b': { volume: 'vol_2' } }, access_mode: 'token' };
  const same = { ram_mb: 1024, sleep_after_minutes: 15, release_cmd: ['sh', '-c', 'npm run migrate'], volumes: { '/b': { volume: 'vol_2' }, '/data': { read_only: true, volume: 'vol_1' } }, access_mode: 'token' };
  expect(changesTo(is, same)).toEqual({ edit: {}, names: [] });
  const other = { ram_mb: 2048, sleep_after_minutes: null, release_cmd: ['sh', '-c', 'x'], volumes: { '/data': { volume: 'vol_1' } }, access_mode: 'public' };
  expect(changesTo(is, other)).toEqual({ edit: other, names: ['ram', 'sleep_after_minutes', 'release_cmd', 'volumes', 'access'] });
  // Not set on the app, whether the API says null or nothing.
  expect(changesTo({ sleep_after_minutes: null }, { sleep_after_minutes: null, region: null }).names).toEqual([]);
});

test('a flag changes an app that exists, as on its first deploy: who can open it too, but not a secret only the environment has', async () => {
  const env = { PT_APP_ACCESS_SECRET: 'open-sesame' }, guarded = { ...LIVE, access_mode: 'token', has_access_secret: true };
  const PATCH = (edit: object) => [{ method: 'PATCH', path: '/v1/apps/app_9', body: { source: NEW, ...edit } }];
  for (const [on, vars, flags, wrote, says] of [
    [guarded, env, [], [{ method: 'POST', path: '/v1/apps/app_9/deploy', body: { source: NEW } }], null],
    [guarded, env, ['--port', '90'], PATCH({ port: 90 }), 'changes port\n'],
    [guarded, env, ['--access', 'password'], PATCH({ access_mode: 'password', access_secret: 'open-sesame' }), 'changes access\n'],
    [guarded, env, ['--access', 'token'], PATCH({ access_secret: 'open-sesame' }), 'changes access secret\n'],
    [guarded, env, ['--access', 'public'], PATCH({ access_mode: 'public' }), 'changes access\n'],
    [{ ...LIVE, sleep_after_minutes: 15 }, {}, ['--sleep-after', '0'], PATCH({ sleep_after_minutes: null }), 'changes sleep_after_minutes\n'],
    [{ ...LIVE, replicas: 1 }, {}, ['--replicas', '3'], PATCH({ replicas: 3 }), 'changes replicas\n'],
    [{ ...LIVE, replicas: 3 }, {}, ['--replicas', '3'], [{ method: 'POST', path: '/v1/apps/app_9/deploy', body: { source: NEW } }], null],
    [{ ...LIVE, sleep_after_minutes: 15 }, {}, ['--sleep-after', '15'], [{ method: 'POST', path: '/v1/apps/app_9/deploy', body: { source: NEW } }], null],
    [{ ...LIVE, access_mode: 'public', has_access_secret: false }, {}, ['--access', 'public'], [{ method: 'POST', path: '/v1/apps/app_9/deploy', body: { source: NEW } }], null],
  ] as const) {
    app = on; calls = [];
    const r = await deployWith(vars, '--app', 'shop', ...flags);
    expect([flags, r.code, writes(), says ? r.err.includes(says) || r.err : r.err.includes('changes'), r.err.includes('open-sesame')]).toEqual([flags, 0, wrote as any, !!says, false]);
  }
  // Nothing is uploaded for what cannot be: no secret for the rule, or an API from before rules, or from before apps slept.
  for (const [on, vars, flags, says] of [
    [guarded, {}, ['--access', 'password'], '--access password needs the password'], [LIVE, env, ['--access', 'password'], 'does not support --access'], [LIVE, {}, ['--sleep-after', '5'], 'does not support apps that sleep'],
    [LIVE, {}, ['--replicas', '2'], 'does not support apps on several VMs'],
  ] as const) {
    app = on; calls = [];
    expect((await deployWith(vars, '--app', 'shop', ...flags)).err).toContain(says);
    expect(calls.map((c) => c.method)).toEqual(['GET']);
  }
}, 60_000);

test('sleep and access in the file change the app once, and a deploy with nothing new sends neither', async () => {
  toml('name = "shop"\nsleep = 15\naccess = "password"\n');
  app = { ...LIVE, sleep_after_minutes: 15, access_mode: 'password', has_access_secret: true };
  // The app has its password already: none is asked for, and the environment's does not replace it.
  for (const env of [{}, { PT_APP_ACCESS_SECRET: 'open-sesame' }] as Record<string, string>[]) {
    calls = [];
    const r = await deployWith(env);
    expect([r.code, r.err.includes('changes'), writes()]).toEqual([0, false, [{ method: 'POST', path: '/v1/apps/app_9/deploy', body: { source: NEW } }]]);
  }
  app = { ...LIVE, sleep_after_minutes: null, access_mode: 'public', has_access_secret: false };
  calls = [];
  const r = await deployWith({ PT_APP_ACCESS_SECRET: 'open-sesame' });
  expect([r.code, writes()]).toEqual([0, [{ method: 'PATCH', path: '/v1/apps/app_9', body: { source: NEW, sleep_after_minutes: 15, access_mode: 'password', access_secret: 'open-sesame' } }]]);
  expect(r.err).toContain('changes sleep_after_minutes, access\n');
  // 0 is always on.
  toml('name = "shop"\nsleep = 0\n');
  app = { ...LIVE, sleep_after_minutes: 15 };
  calls = [];
  await deploy();
  expect(writes()[0]!.body).toEqual({ source: NEW, sleep_after_minutes: null });
}, 60_000);

test('the commands in the file change the app once; left out, they stay', async () => {
  const has = { ...LIVE, start_cmd: ['sh', '-c', 'node a.js'], release_cmd: null }, SAME = { method: 'POST', path: '/v1/apps/app_9/deploy', body: { source: NEW } };
  for (const [on, text, wrote] of [
    [has, 'start_cmd = "node a.js"', SAME], [has, 'port = 8080', SAME],
    [has, 'start_cmd = "node b.js"\nrelease_cmd = "npm run migrate"', { method: 'PATCH', path: '/v1/apps/app_9', body: { source: NEW, start_cmd: ['sh', '-c', 'node b.js'], release_cmd: ['sh', '-c', 'npm run migrate'] } }],
  ] as const) {
    app = on; calls = []; toml(`name = "shop"\n${text}\n`);
    const r = await deploy();
    expect([text, r.code, writes()]).toEqual([text, 0, [wrote]]);
  }
  // From a server that has no such setting nothing is uploaded, and what is too long is said with its line.
  for (const [on, text, says] of [[LIVE, 'start_cmd = "node a.js"', 'this server does not support start commands'], [has, `port = 80\nrelease_cmd = "${'x'.repeat(4097)}"`, 'platinum.toml line 3: --release-cmd']] as const) {
    app = on; calls = []; toml(`name = "shop"\n${text}\n`);
    const r = await deploy();
    expect([r.code, r.err.includes(says) || r.err, calls.map((c) => c.method)]).toEqual([1, true, ['GET']]);
  }
}, 60_000);

test('the extra port in the file changes the app once; left out, it stays', async () => {
  const has = { ...LIVE, ports: { admin: 9000 }, port_urls: { admin: 'https://shop--admin.apps.test/' } }, SAME = { method: 'POST', path: '/v1/apps/app_9/deploy', body: { source: NEW } };
  for (const [text, wrote] of [
    ['extra_port = "admin=9000"', SAME], ['port = 8080', SAME],
    ['extra_port = "admin=9001"', { method: 'PATCH', path: '/v1/apps/app_9', body: { source: NEW, ports: { admin: 9001 } } }],
  ] as const) {
    app = has; calls = []; toml(`name = "shop"\n${text}\n`);
    const r = await deploy();
    expect([text, r.code, writes()]).toEqual([text, 0, [wrote]]);
  }
  for (const [on, text, says] of [
    [LIVE, 'extra_port = "admin=9000"', 'this server does not support'], [has, 'port = 80\nextra_port = "admin=80"', 'platinum.toml line 3: --extra-port: 80 is the main port already'],
    [has, 'port = 80\nextra_port = "Admin=9000"', 'platinum.toml line 3: --extra-port: its name is part of the address'],
  ] as const) {
    app = on; calls = []; toml(`name = "shop"\n${text}\n`);
    const r = await deploy();
    expect([text, r.code, r.err.includes(says) || r.err, calls.map((c) => c.method)]).toEqual([text, 1, true, ['GET']]);
  }
  // What is not name=port at all is said as for the flag.
  toml('name = "shop"\nextra_port = "9000"\n');
  calls = [];
  const r = await deploy();
  expect([r.code, r.err.includes('write it as NAME=PORT'), writes()]).toEqual([1, true, []]);
}, 60_000);

test('a volume named in the file is the one the app has by id: only a mount that differs is a change', async () => {
  const has = { '/data': { volume: VOLUMES.uploads }, '/img': { volume: VOLUMES.assets, read_only: true, subdir: '/a/b' } };
  const SAME = { method: 'POST', path: '/v1/apps/app_9/deploy', body: { source: NEW } };
  const PATCH = (volumes: object) => ({ method: 'PATCH', path: '/v1/apps/app_9', body: { source: NEW, volumes } });
  for (const [volumes, wrote] of [
    ['["uploads:/data", "assets:/img:ro:subdir=/a//x/../b/"]', SAME], [`["assets:/img:subdir=/a/b:ro", "${VOLUMES.uploads}:/data:rw:subdir=/"]`, SAME],
    ['["uploads:/data"]', PATCH({ '/data': { volume: VOLUMES.uploads } })], ['["uploads:/data:ro", "assets:/img:ro:subdir=/a/b"]', PATCH({ ...has, '/data': { volume: VOLUMES.uploads, read_only: true } })],
    ['["vol_x:/data"]', PATCH({ '/data': { volume: VOLUMES.vol_x } })], ['["hidden:/data"]', PATCH({ '/data': { volume: 'hidden' } })], ['[]', PATCH({})],
  ] as const) {
    app = { ...LIVE, volumes: has }; calls = [];
    toml(`name = "shop"\nvolumes = ${volumes}\n`);
    const r = await deploy();
    expect([volumes, r.code, writes(), r.err.includes('changes volumes\n')]).toEqual([volumes, 0, [wrote], wrote !== SAME]);
  }
  // The flag is the same setting, and wins over the file.
  toml('name = "shop"\nvolumes = []\n');
  for (const [flags, wrote] of [[['--volume', 'uploads:/data', '-v', 'assets:/img:ro:subdir=/a/b'], SAME], [['--volume', 'assets:/data'], PATCH({ '/data': { volume: VOLUMES.assets } })]] as const) {
    app = { ...LIVE, volumes: has }; calls = [];
    const r = await deploy('--app', 'shop', ...flags);
    expect([flags, r.code, writes()]).toEqual([flags, 0, [wrote]]);
  }
  calls = [];
  expect((await deploy('--app', 'shop', '--volume', 'nowhere:/data')).err).toContain('--volume: there is no such volume');
  expect(writes()).toEqual([]);
}, 60_000);

test('what volumes, sleep and access ask for and cannot have is said with its line, before anything is uploaded', async () => {
  for (const [on, text, says] of [
    [null, 'name = "shop"\naccess = "token"', 'platinum.toml line 2: --access token needs the token: give --access-secret, or set PT_APP_ACCESS_SECRET'],
    [null, 'name = "shop"\nsleep = 5000', 'platinum.toml line 2: --sleep-after must be a whole number'],
    [null, 'name = "shop"\nvolumes = ["uploads:/etc/x"]', 'platinum.toml line 2: --volume: the mount path is in /etc'], [null, 'name = "shop"\nvolumes = ["uploads:/a", "assets:/a/b"]', 'platinum.toml line 2: --volume number 2: its mount path is inside'],
    ...['volumes = ["uploads:/data"]', 'sleep = 5', 'access = "public"'].map((k) => [LIVE, `name = "shop"\n${k}`, 'this server does not support'] as const),
  ] as const) {
    app = on as any; calls = []; toml(text);
    const r = await deploy();
    expect([text, r.code, r.err.includes(says) || r.err, calls.map((c) => c.method)]).toEqual([text, 1, true, ['GET']]);
  }
  for (const on of [null, { ...LIVE, volumes: {} }]) {
    app = on; calls = []; toml('name = "shop"\nport = 80\nvolumes = ["uploads:/data", "nowhere:/b"]');
    const r = await deploy();
    expect([r.code, r.err.includes('platinum.toml line 3: --volume number 2: there is no such volume') || r.err, calls.every((c) => c.method === 'GET')]).toEqual([1, true, true]);
  }
}, 60_000);

/** Runs argv on a terminal of its own, types what stdin says once it is asked, and prints all that the terminal showed. */
const TERMINAL = `import os,pty,sys
typed=sys.stdin.buffer.read(); pid,fd=pty.fork()
if pid==0: os.execvp(sys.argv[1],sys.argv[1:])
out=b''; sent=False
while True:
    try: b=os.read(fd,4096)
    except OSError: break
    if not b: break
    out+=b
    if not sent and b'(not echoed)' in out: os.write(fd,typed+b'\\r'); sent=True
code=os.waitstatus_to_exitcode(os.waitpid(pid,0)[1]); sys.stdout.buffer.write(out); sys.exit(code)`;
test('on a terminal the password the file only names is asked for, and not shown', async () => {
  toml('name = "shop"\naccess = "password"\n');
  app = { ...LIVE, access_mode: 'public', has_access_secret: false };
  const run = async (...flags: string[]) => {
    const p = Bun.spawn(['python3', '-c', TERMINAL, process.execPath, MAIN, 'app', 'deploy', dir, ...flags], {
      stdin: new TextEncoder().encode('typed-sesame'), stdout: 'pipe', stderr: 'pipe', env: { ...process.env, PT_APP_ACCESS_SECRET: '', PLATINUM_API_KEY: 'pt_live_test', PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, PLATINUM_OUTPUT: 'json', NO_COLOR: '1', HOME: root },
    });
    return { shown: await new Response(p.stdout).text(), code: await p.exited };
  };
  const r = await run();
  expect([r.code, r.shown.includes('the password that opens shop (not echoed)'), r.shown.includes('typed-sesame')]).toEqual([0, true, false]);
  expect(writes()[0]!.body).toEqual({ source: NEW, access_mode: 'password', access_secret: 'typed-sesame' });
  calls = [];
  const no = await run('--no-input');
  expect([no.code, no.shown.includes('needs the password'), writes()]).toEqual([1, true, []]);
}, 60_000);

test('replicas is a number or a range; a flag wins over it, and what the app has already is no change', async () => {
  const range = { min: 1, max: 5, cpu: 60 };
  for (const [has, text, flags, body] of [
    [{ replicas: 1, autoscale: null }, 'replicas = 3', [], { source: NEW, replicas: 3 }], [{ replicas: 2, autoscale: range }, 'replicas = 3', [], { source: NEW, replicas: 3, autoscale: null }],
    [{ replicas: 2, autoscale: null }, 'replicas = "1-5"\nreplicas_cpu = 60', [], { source: NEW, autoscale: range }], [{ replicas: 2, autoscale: range }, 'replicas = "1-5"', [], { source: NEW }],
    [{ replicas: 2, autoscale: range }, 'replicas = "1-5"\nreplicas_cpu = 60', ['--replicas', '4'], { source: NEW, replicas: 4, autoscale: null }],
    [{ replicas: 2, autoscale: null }, 'replicas = 2', ['--replicas', '2-4', '--replicas-cpu', '80'], { source: NEW, autoscale: { min: 2, max: 4, cpu: 80 } }],
  ] as const) {
    app = { ...LIVE, ...has }; calls = []; toml(`name = "shop"\n${text}\n`);
    const r = await deploy(...flags);
    expect([text, flags, r.code, writes().map((c) => c.body)]).toEqual([text, flags as any, 0, [body as any]]);
  }
}, 60_000);

test('a stopped app takes the change and then the deploy that starts it: still one release', async () => {
  app = { ...LIVE, stopped_at: '2026-12-21T00:00:00Z' };
  toml('name = "shop"\nport = 3000\n');
  const r = await deploy();
  expect(writes()).toEqual([{ method: 'PATCH', path: '/v1/apps/app_9', body: { source: NEW, port: 3000 } }, { method: 'POST', path: '/v1/apps/app_9/deploy', body: {} }]);
  expect([r.code, r.err.includes('release 4 (dpl_1)')]).toEqual([0, true]);
}, 30_000);

test('what cannot be applied is refused before anything is uploaded or changed, with the line it is on', async () => {
  for (const [on, text, says, asked] of [
    [null, 'name = "shop"\nprot = 1', 'platinum.toml line 2: unknown key "prot"', 0], [null, 'name = "shop"\n\nport = 99999', 'the port must be a whole number from 1 to 65535', 1], [null, 'name = "shop"\nport = 80\nreplicas = "5-1"', 'platinum.toml line 3: --replicas takes a range', 1], [null, 'name = "My Shop"', 'an app name is', 1],
    [null, 'name = "shop"\ndockerfile = "nope"', 'platinum.toml line 2', 0],
    [LIVE, 'name = "shop"\nregion = "eu"', 'platinum.toml line 2: the region is fixed when an app is created', 1], [LIVE, 'name = "shop"\n[env]\nTOKEN_A = "1"\nTOKEN = "x"', 'platinum.toml line 4', 0],
    [{ ...LIVE, runtime_env: { MODE: { secret: true } } }, 'name = "shop"\n[env]\nMODE = "x"', 'platinum.toml line 3: MODE is a secret on the app', 1],
    [{ ...LIVE, source: { kind: 'git' } }, 'name = "shop"', 'deploys from a repository', 1],
  ] as const) {
    app = on as any; calls = []; toml(text);
    const r = await deploy();
    expect([text, r.code, r.err.includes(says) || r.err, calls.map((c) => c.method)]).toEqual([text, 1, true, asked ? ['GET'] : []]);
  }
  calls = []; app = null;
  toml('name = "shop"\n\nport = 99999');
  expect((await deploy()).err).toContain('platinum.toml line 3');
  expect((await deploy('--port', '99999')).err).not.toContain('platinum.toml line');
}, 60_000);
