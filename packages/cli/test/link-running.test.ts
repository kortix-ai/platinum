// Which link serves which box: two profiles can each have a box called `main`, and links of earlier versions are known
// by that name only. The link runs as users run it, built and on Node: its WebSocket library behaves differently on Bun.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, createServer } from 'node:net';
import { ApiError } from '../src/client';
import { boxGone, ensureLinkDaemon, linkOf, links, pidFile, stopLink } from '../src/commands/box/link/daemon';

const pkg = join(import.meta.dir, '..');
let dist = '', MAIN = '';
beforeAll(() => {
  mkdirSync(join(pkg, 'node_modules'), { recursive: true });
  dist = mkdtempSync(join(pkg, 'node_modules', '.link-test-'));   // in the package, where the build finds its dependencies
  const r = spawnSync(process.execPath, ['x', 'tsup', '--out-dir', dist], { cwd: pkg, env: { ...process.env, PT_CLI_BUILD: 'internal' }, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`tsup failed (${r.status}): ${r.stdout}\n${r.stderr}`);
  MAIN = join(dist, 'pt.js');
}, 120_000);
afterAll(() => { if (dist) rmSync(dist, { recursive: true, force: true }); });

let home: string, cfg: string, a: ReturnType<typeof api>, b: ReturnType<typeof api>;
const started: ChildProcess[] = [];
let background: number | undefined;

/** What the API answers to a read of the box instead of the box, and how often it was read. */
let answer: (() => Response) | undefined, reads = 0;
/** The port the box listens on. Without one, the link never gets further than preparing the box. */
let boxPort: number | undefined;
/** The box's state, what a start of it answers first, and what the first WebSocket handshakes answer. */
let boxName = 'main', state = 'running', starts: (() => Response)[] = [], handshakes: number[] = [];

/** An API with one box called main, and the box's link agent. */
const api = (id: string) => Bun.serve<string>({
  port: 0,
  websocket: { open: (ws) => { if (ws.data === '/ports') ws.send(JSON.stringify([boxPort])); }, message() {} },
  fetch: (req, server): Response | undefined => {
    const box = { id, name: `box-${boxName}`, state, cpu: 1, ram_mb: 1024, disk_gb: 10, metadata: {} };
    const path = new URL(req.url).pathname;
    if (path === '/v1/auth/me') return Response.json({ orgId: 'org_1', features: { ptxpEnabled: true } });
    if (path === '/v1/sandboxes') return Response.json({ data: [box], total: 1, has_more: false });
    if (path === `/v1/sandboxes/${id}`) { reads++; return answer?.() ?? Response.json(box); }
    if (path === `/v1/sandboxes/${id}/start` && !answer) { const no = starts.shift(); if (!no) state = 'running'; return no?.() ?? Response.json(box); }
    if (['/ports', '/link'].includes(path) && handshakes.length) return new Response('', { status: handshakes.shift() });
    if (boxPort && !answer) {
      if (path === `/v1/sandboxes/${id}/exec`) return Response.json({ exit_code: 0, stdout: '', stderr: '' });
      if (path === `/v1/sandboxes/${id}/expose`) return Response.json({ url: `http://127.0.0.1:${server.port}`, token: 't' });
      if (['/ports', '/link'].includes(path) && server.upgrade(req, { data: path })) return undefined;
    }
    return Response.json({ error: 'not here', code: 'not_found' }, { status: 404 });
  },
});

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pt-link-running-'));
  cfg = join(home, '.config', 'platinum');
  mkdirSync(cfg, { recursive: true });
  answer = undefined; boxPort = undefined; reads = 0; boxName = 'main'; state = 'running'; starts = []; handshakes = [];
  a = api('sbx_a'); b = api('sbx_b');
});
afterEach(() => {
  for (const p of started.splice(0)) p.kill('SIGKILL');
  if (background) try { process.kill(background, 'SIGKILL'); } catch { /* ended */ }
  background = undefined;
  a.stop(true); b.stop(true);
  rmSync(home, { recursive: true, force: true });
});

const env = (s: { port?: number }) => {
  const { PT_TOKEN: _t, PLATINUM_PROFILE: _p, PT_LINK_DAEMON: _d, XDG_CONFIG_HOME: _x, ...rest } = process.env;
  return { ...rest, HOME: home, PLATINUM_API_KEY: 'pt_live_test', PLATINUM_API_URL: `http://127.0.0.1:${s.port}` };
};
async function link(s: { port?: number }, ...args: string[]) {
  const p = Bun.spawn(['node', MAIN, 'box', 'link', boxName, ...args], { env: env(s), stdout: 'pipe', stderr: 'pipe' });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err };
}
const running = async (s: { port?: number }) => JSON.parse((await link(s, '--status', '-o', 'json')).out).running;
const gone = async (p: ChildProcess) => { for (let i = 0; i < 100 && p.exitCode === null && !p.signalCode; i++) await Bun.sleep(50); return p.exitCode !== null || !!p.signalCode; };
const pids = () => readdirSync(cfg).filter((f) => f.endsWith('.pid')).map((f) => Number(readFileSync(join(cfg, f), 'utf8')));

async function start(s: { port?: number }, ...words: string[]): Promise<ChildProcess> {
  if (!words.length) words = [boxName];
  const p = spawn('node', [MAIN, 'box', 'link', ...words], { env: env(s), stdio: 'ignore' });
  started.push(p);
  for (let i = 0; i < 200 && !pids().includes(p.pid!); i++) await Bun.sleep(50);
  expect(pids()).toContain(p.pid!);
  return p;
}
/** A process with this command line, in the file that earlier versions and ptxp use. */
const named = (...args: string[]) => recorded('link-main.pid', ...args);
function recorded(file: string, ...args: string[]): ChildProcess {
  const script = join(home, args[0] === 'link' ? 'ptxp' : 'wait.js');
  writeFileSync(script, 'setInterval(() => {}, 1000)');
  const p = spawn(process.execPath, [script, ...args], { stdio: 'ignore' });
  started.push(p);
  writeFileSync(join(cfg, file), String(p.pid));
  return p;
}

test('two boxes called main each have a link, and stop ends only its own', async () => {
  const one = await start(a);
  expect(await running(b)).toBe(false);
  const two = await start(b);
  expect([await running(a), await running(b)]).toEqual([true, true]);
  expect((await link(b)).err).toContain('already running');
  await link(a, '--stop');
  expect(await gone(one)).toBe(true);
  expect([await running(a), await running(b)]).toEqual([false, true]);
  expect(two.exitCode).toBeNull();
}, 60_000);

test('the link that attach starts in the background is for the box and API of attach, not those of the environment', async () => {
  const was = { ...process.env }, script = process.argv[1];
  Object.assign(process.env, env(a)); delete process.env.PT_TOKEN; process.argv[1] = MAIN;
  try { ensureLinkDaemon({ profile: 'other', apiUrl: `http://127.0.0.1:${b.port}` }, { id: 'sbx_b', name: 'main' }); }
  finally { process.argv[1] = script; for (const k of Object.keys(process.env)) if (!(k in was)) delete process.env[k]; Object.assign(process.env, was); }
  for (let i = 0; i < 200 && !(background = pids()[0]); i++) await Bun.sleep(50);
  expect([await running(a), await running(b)]).toEqual([false, true]);
  // By id, so that it does not look the name up again.
  expect(spawnSync('ps', ['-ww', '-o', 'command=', '-p', String(background)], { encoding: 'utf8' }).stdout).toContain('box link sbx_b');
}, 60_000);

test('a link of an earlier version is reported as unknown, and stop ends it', async () => {
  const old = named('box', 'link', 'main');
  const s = await link(a, '--status', '-o', 'json');
  expect(JSON.parse(s.out).running).toBeNull();
  expect(s.err).toContain(`pid ${old.pid}`);
  expect((await link(a, '--stop')).err).toContain('an older version started');
  expect(await gone(old)).toBe(true);
  expect(await running(a)).toBe(false);
}, 60_000);

test('a new link replaces one of an earlier version', async () => {
  const old = named('box', 'link', 'main');
  await start(a);
  expect(await gone(old)).toBe(true);
  expect(existsSync(join(cfg, 'link-main.pid'))).toBe(false);
  expect(await running(a)).toBe(true);
}, 60_000);

test('a ptxp link counts for the box it serves only', async () => {
  const other = named('link', 'main', '--daemon');
  writeFileSync(join(cfg, 'link-main.id'), 'sbx_a');
  expect([await running(a), await running(b)]).toEqual([true, false]);
  await link(b, '--stop');
  expect(other.exitCode).toBeNull();
}, 60_000);

test('a process that took over the number is not a link and is left alone', async () => {
  const other = named('something', 'else');
  expect(await running(a)).toBe(false);
  expect((await link(a, '--stop')).err).toContain('no link running');
  expect(other.exitCode).toBeNull();
}, 60_000);

test('a process that took over the number of a link of this version is not one either', async () => {
  const file = pidFile(`http://127.0.0.1:${a.port}`, 'sbx_a').split('/').pop()!;
  for (const args of [['something', 'else'], ['box', 'link', 'sbx_other'], ['box', 'link', 'other'], ['link', 'other', '--daemon']]) {
    const other = recorded(file, ...args);
    expect({ args, running: await running(a) }).toEqual({ args, running: false });
    expect((await link(a, '--stop')).err).toContain('no link running');
    expect(await Promise.race([gone(other), Bun.sleep(300)])).toBeUndefined();
    expect(existsSync(join(cfg, file))).toBe(false);
  }
  await start(a);   // and it keeps no link from starting
}, 60_000);

test('a process whose command cannot be read is not stopped', async () => {
  const was = process.env.HOME, url = `http://127.0.0.1:${a.port}`;
  const other = recorded(pidFile(url, 'sbx_a').split('/').pop()!, 'something', 'else');
  process.env.HOME = home;
  try {
    const found = links(url, { id: 'sbx_a', name: 'main' }, () => undefined);
    expect(found.map((l) => [l.pid, l.serves])).toEqual([[other.pid!, 'unknown']]);
    stopLink(found[0]!);
  } finally { process.env.HOME = was; }
  expect(await Promise.race([gone(other), Bun.sleep(300)])).toBeUndefined();
}, 60_000);

const refuse = (status: number, code: string) => () => Response.json({ error: 'refused', code }, { status });
const freePort = () => new Promise<number>((done) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => done(port)); }); });
const open = (port: number) => new Promise<boolean>((done) => { const c = connect(port, '127.0.0.1', () => { c.destroy(); done(true); }).on('error', () => done(false)); });

test('a link ends when its box is deleted, and frees its ports and its record', async () => {
  boxPort = await freePort();
  const p = await start(a);
  for (let i = 0; i < 200 && !(await open(boxPort)); i++) await Bun.sleep(50);
  expect(await open(boxPort)).toBe(true);
  answer = refuse(404, 'sandbox_not_found');
  const port = a.port; a.stop(true); a = Bun.serve({ port, fetch: () => refuse(404, 'sandbox_not_found')() }) as typeof a;   // drops the open sockets
  // Its ports are used meanwhile, which must not end it early.
  for (let i = 0; i < 600 && p.exitCode === null; i++) { await open(boxPort); await Bun.sleep(50); }
  expect(p.exitCode).toBe(0);
  expect(await open(boxPort)).toBe(false);
  expect(pids()).toEqual([]);
}, 60_000);

test('a link outlives an outage and a refused key', async () => {
  const p = await start(a);
  for (const [status, code] of [[500, 'internal'], [401, 'unauthorized'], [404, 'not_found']] as const) {
    answer = refuse(status, code);
    const before = reads;
    for (let i = 0; i < 400 && reads < before + 1; i++) await Bun.sleep(50);
    expect(reads).toBeGreaterThan(before);
  }
  await Bun.sleep(200);
  expect(p.exitCode).toBeNull();
}, 60_000);

test('only the API saying that this box is gone counts as deleted', () => {
  const path = '/v1/sandboxes/sbx_a';
  expect(boxGone(new ApiError(404, 'x', 'sandbox_not_found', undefined, path), 'sbx_a')).toBe(true);
  for (const e of [
    new ApiError(404, 'x', 'sandbox_not_found', undefined, '/v1/sandboxes/sbx_b'), new ApiError(404, 'x', 'not_found', undefined, path), new ApiError(404, 'x', undefined, undefined, path),
    new ApiError(401, 'x', 'unauthorized', undefined, path), new ApiError(403, 'x', 'forbidden', undefined, path), new ApiError(503, 'x', 'sandbox_not_found', undefined, path), new ApiError(0, 'x', 'network'), new Error('sandbox_not_found'),
  ]) expect(boxGone(e, 'sbx_a')).toBe(false);
});

const opens = async (port: number) => { for (let i = 0; i < 300 && !(await open(port)); i++) await Bun.sleep(50); return open(port); };

for (const status of [404, 502, 503]) test(`a link connects again after a handshake answered with ${status}`, async () => {
  boxPort = await freePort();
  handshakes = [status, status, status];
  const p = await start(a);
  expect(await opens(boxPort)).toBe(true);
  expect(p.exitCode).toBeNull();
}, 60_000);

test('a box that does not start at once does not end its link', async () => {
  boxPort = await freePort(); state = 'stopped'; starts = [refuse(503, 'unavailable'), refuse(503, 'unavailable')];
  const p = await start(a);
  expect(await opens(boxPort)).toBe(true);
  expect(p.exitCode).toBeNull();
}, 60_000);

test('a box deleted before its link first wakes it ends the link and its record', async () => {
  state = 'stopped'; answer = refuse(404, 'sandbox_not_found');
  const p = spawn('node', [MAIN, 'box', 'link', 'main'], { env: env(a), stdio: 'ignore' });
  started.push(p);
  await gone(p);
  expect(p.exitCode).toBe(0);
  expect(pids()).toEqual([]);
}, 60_000);

test('the command lines that are links, and the box each is for', () => {
  for (const [cmd, by, box] of [
    ['node /usr/bin/pt box link sbx_a1', 'id', 'sbx_a1'], ['node /usr/bin/pt box link --profile side sbx_a1', 'id', 'sbx_a1'],
    ['node /usr/bin/pt box link main', 'name', 'main'], ['/usr/bin/node /home/me/ptxp/dist/pt.js box link main', 'name', 'main'], ['node pt box link', 'name', ''],
    ['node pt box link --profile side -o json', 'name', ''], ['node pt box link --profile=side main --allow-write', 'name', 'main'], ['node pt box link --no-input Design Review -o json', 'name', 'Design Review'],
    ['/usr/local/bin/ptxp link main --daemon', 'ptxp', 'main'], ['ptxp --profile side link main', 'ptxp', 'main'],
  ] as const) expect({ cmd, ...linkOf(cmd) }).toEqual({ cmd, by, box });
  for (const cmd of ['vim link main', 'node pt box link-agent', 'node pt box attach main', 'npm link main', '']) expect({ cmd, link: linkOf(cmd) }).toEqual({ cmd, link: undefined });
});

test('a box name with spaces: status finds its link, and stop ends it', async () => {
  boxName = 'Design Review';
  const p = await start(a);
  expect([await running(a), await running(a)]).toEqual([true, true]);
  expect((await link(a, '--stop')).err).toContain('stopped the link to Design Review');
  expect(await gone(p)).toBe(true);
  expect(await running(a)).toBe(false);
}, 60_000);

test('a link whose box cannot be told from its command line is neither stopped nor forgotten', async () => {
  boxName = 'Design';
  const p = await start(a, 'Design', 'Review');   // the second word is not read
  expect(await running(a)).toBeNull();
  expect((await link(a, '--stop')).err).toContain('It was not stopped');
  expect(p.exitCode).toBeNull();
  expect(pids()).toEqual([p.pid!]);
}, 60_000);

test('a box name with control characters is printed safely', async () => {
  boxName = 'a\x1b[2J';
  recorded(`link-${boxName}.pid`, 'box', 'link', boxName);   // one of an earlier version
  const said = [(await link(a, '--status')).err, (await link(a, '--stop')).err];
  await start(a);
  said.push((await link(a)).err, (await link(a, '--stop')).err);
  expect(said.map((s) => [s.includes('\x1b'), s.includes('a?[2J')])).toEqual(said.map(() => [false, true]));
}, 60_000);
