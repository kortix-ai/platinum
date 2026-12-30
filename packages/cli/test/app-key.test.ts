// A key bound to one app: how `pt key create` asks for it and what it says of it, and who the CLI says is signed in with it.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const APP = 'app_01MB192BGWFNNPKQ4MJ49RRPG9';
let server: ReturnType<typeof Bun.serve>, dir = '', asked: any[] = [], app: object | undefined;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'pt-app-key-'));
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const { pathname: path } = new URL(req.url);
      if (path === '/v1/auth/me') return Response.json({ userId: null, user: null, orgs: [], orgId: 'org_1', activeOrg: { id: 'org_1', name: 'Acme' }, role: 'org', orgRole: null, features: {}, ...(app ? { app } : {}) });
      if (req.method === 'POST' && path === '/v1/auth/api-keys') {
        const body = await req.json() as { scopes: string[] };
        asked.push(body);
        // The API keeps the app's id.
        return Response.json({ id: 'key_1', token: 'pt_live_new_secret', ...body, scopes: body.scopes.map((s) => s.replace(/^app:my-app/, `app:${APP}`)) });
      }
      return new Response(null, { status: 404 });
    },
  });
});
afterAll(() => { server?.stop(true); rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { asked = []; app = undefined; });

async function pt(args: string[], key: string | undefined = 'pt_live_test_key'): Promise<{ code: number; out: string; err: string }> {
  const { PLATINUM_API_KEY: _, PT_TOKEN: __, ...env } = process.env;
  const p = Bun.spawn([process.execPath, MAIN, ...args], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    env: { ...env, ...(key ? { PLATINUM_API_KEY: key } : {}), XDG_CONFIG_HOME: dir, PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, PLATINUM_OUTPUT: 'table', NO_COLOR: '1' },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

test('one for an app is asked for by its name, and what it can do besides is said; only the token is in stdout', async () => {
  const r = await pt(['key', 'create', '--name', 'ci', '--scope', 'app:my-app']);
  expect([r.code, r.out, asked]).toEqual([0, 'pt_live_new_secret\n', [{ name: 'ci', scopes: ['app:my-app'] }]]);
  expect(r.err).toContain(`scopes: app:${APP}`);
  expect(r.err).toContain('it can run commands in the app, so it can read all its variables, secret ones too, and all that is on its disks');
  expect(r.err).toContain('machine size and number of VMs');
  for (const scope of ['app:my-app:read', 'apps:write']) expect([scope, (await pt(['key', 'create', '--name', 'ci', '--scope', scope])).err.includes('variables')]).toEqual([scope, false]);
}, 30_000);

test('nobody\'s account goes with it, and the CLI says so by a name', async () => {
  const who = await pt(['whoami']);
  expect([who.code, who.err]).toEqual([0, expect.stringContaining('authenticated as an API key @ Acme')]);
  for (const [args, says] of [
    [['login', '--token', 'pt_live_test_key'], 'logged in as an API key @ Acme'],
    [['configure', '--token', 'pt_live_test_key', '--profile', 'ci'], 'an API key @ Acme'],
    [['init'], 'already logged in as an API key @ Acme'],
  ] as const) expect((await pt([...args], undefined)).err).toContain(says);
}, 30_000);

test('what to do next is with the app that the key is for, and only what the key may do', async () => {
  const next = async (args: string[], key?: string) => { const r = await pt(['init', ...args], key); expect(r.code).toBe(0); return [...r.err.matchAll(/^  (pt [a-z]+ [a-z]+(?: \S+)?)  /gm)].map((m) => m[1]!.trim()); };
  app = { id: APP, may: 'write' };
  const steps = [`pt app deploy ${APP}`, `pt app deployments ${APP}`, `pt app logs ${APP}`];
  expect(await next(['--token', 'pt_live_test_key'])).toEqual(steps);
  expect(await next([])).toEqual(steps);
  app = { id: APP, may: 'read' };
  expect(await next([])).toEqual(steps.slice(1));
  app = undefined;
  expect(await next([])).toEqual(['pt sandbox create', 'pt sandbox list', 'pt template list']);
}, 30_000);
