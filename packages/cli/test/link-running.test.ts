// Which link serves which box: two profiles can each have a box called `main`, and links of earlier versions are known
// by that name only.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureLinkDaemon } from '../src/commands/box/link/daemon';

const MAIN = join(import.meta.dir, '../src/main.ts');
let home: string, cfg: string, a: ReturnType<typeof api>, b: ReturnType<typeof api>;
const started: ChildProcess[] = [];
let background: number | undefined;

/** An API with one box called main. Its link gets as far as preparing the box, which never answers. */
const api = (id: string) => Bun.serve({
  port: 0,
  fetch: (req) => {
    const box = { id, name: 'box-main', state: 'running', cpu: 1, ram_mb: 1024, disk_gb: 10, metadata: {} };
    const path = new URL(req.url).pathname;
    if (path === '/v1/auth/me') return Response.json({ orgId: 'org_1', features: { ptxpEnabled: true } });
    if (path === '/v1/sandboxes') return Response.json({ data: [box] });
    if (path === `/v1/sandboxes/${id}`) return Response.json(box);
    return Response.json({ error: 'not here', code: 'not_found' }, { status: 404 });
  },
});

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pt-link-running-'));
  cfg = join(home, '.config', 'platinum');
  mkdirSync(cfg, { recursive: true });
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
  const p = Bun.spawn([process.execPath, MAIN, 'box', 'link', 'main', ...args], { env: env(s), stdout: 'pipe', stderr: 'pipe' });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err };
}
const running = async (s: { port?: number }) => JSON.parse((await link(s, '--status', '-o', 'json')).out).running;
const gone = async (p: ChildProcess) => { for (let i = 0; i < 100 && p.exitCode === null && !p.signalCode; i++) await Bun.sleep(50); return p.exitCode !== null || !!p.signalCode; };
const pids = () => readdirSync(cfg).filter((f) => f.endsWith('.pid')).map((f) => Number(readFileSync(join(cfg, f), 'utf8')));

async function start(s: { port?: number }): Promise<ChildProcess> {
  const p = spawn(process.execPath, [MAIN, 'box', 'link', 'main'], { env: env(s), stdio: 'ignore' });
  started.push(p);
  for (let i = 0; i < 200 && !pids().includes(p.pid!); i++) await Bun.sleep(50);
  expect(pids()).toContain(p.pid!);
  return p;
}
/** A process with this command line, under the file name that earlier versions and ptxp use. */
function named(...args: string[]): ChildProcess {
  const script = join(home, 'wait.js');
  writeFileSync(script, 'setInterval(() => {}, 1000)');
  const p = spawn(process.execPath, [script, ...args], { stdio: 'ignore' });
  started.push(p);
  writeFileSync(join(cfg, 'link-main.pid'), String(p.pid));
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
