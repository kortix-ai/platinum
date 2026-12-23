// --profile against a key in the environment (../src/context.ts, refuseOtherKey), with the real CLI, a throwaway config
// folder and a server that records which key each request carries.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const SIDE = 'pt_live_side_aaaaaaaa', OTHER = 'pt_live_other_bbbbbbbb';

let server: ReturnType<typeof Bun.serve>, home: string, keys: string[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      if (!new URL(req.url).pathname.startsWith('/v1/')) return new Response(null, { status: 404 });
      keys.push((req.headers.get('authorization') ?? '').replace('Bearer ', ''));
      return Response.json({ userId: 'usr_1', orgId: 'org_A', orgRole: 'owner' });
    },
  });
});
beforeEach(() => {
  keys = [];
  if (home) rmSync(home, { recursive: true, force: true });
  home = mkdtempSync(join(tmpdir(), 'pt-profile-key-'));
  mkdirSync(join(home, 'platinum'));
  writeFileSync(join(home, 'platinum', 'credentials'), `side = ${SIDE}\n`, { mode: 0o600 });
});
afterAll(() => { server?.stop(true); rmSync(home, { recursive: true, force: true }); });

async function pt(args: string[], extra: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = { ...process.env, XDG_CONFIG_HOME: home, PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, NO_COLOR: '1' };
  for (const k of ['PLATINUM_API_KEY', 'PT_TOKEN', 'PLATINUM_PROFILE', 'PLATINUM_OUTPUT']) delete env[k];
  const p = Bun.spawn([process.execPath, MAIN, ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...env, ...extra } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}
const stored = () => readFileSync(join(home, 'platinum', 'credentials'), 'utf8');

test('a profile with a key of its own is refused beside another key in the environment, and nothing is sent', async () => {
  for (const name of ['PLATINUM_API_KEY', 'PT_TOKEN']) {
    for (const args of [
      ['whoami', '--profile', 'side'], ['--profile', 'side', 'whoami', '--debug'], ['key', 'rm', 'key_1', '--profile=side'],
      ['app', 'list', '--profile', 'side'], ['api', 'GET', '/v1/auth/me', '--profile', 'side', '-o', 'json'],
      ['init', '--profile', 'side', '--no-input'], ['mcp', 'config', '--with-token', '--profile', 'side'],
    ]) {
      const r = await pt(args, { [name]: OTHER });
      expect({ args, code: r.code, out: r.out }).toEqual({ args, code: 1, out: '' });
      expect(r.err).toContain(`--profile side has its own stored key, and ${name} holds a different one`);
      expect(r.err).toContain(`unset ${name}`);
      expect(r.err).not.toMatch(/pt_live_/);
    }
  }
  expect(keys).toEqual([]);
}, 60_000);

test('what named no other key works as before', async () => {
  for (const [args, env, key] of [
    [['--profile', 'side'], {}, SIDE],                                        // the profile alone
    [['--profile', 'side'], { PLATINUM_API_KEY: SIDE }, SIDE],                // the same key twice
    [['--profile', 'none'], { PLATINUM_API_KEY: OTHER }, OTHER],              // a profile with no stored key
    [[], { PLATINUM_API_KEY: OTHER, PLATINUM_PROFILE: 'side' }, OTHER],       // the profile from the environment
    [[], { PLATINUM_API_KEY: OTHER }, OTHER],
  ] as [string[], Record<string, string>, string][]) {
    keys = [];
    const r = await pt(['whoami', ...args], env);
    expect({ args, env, code: r.code, keys }).toEqual({ args, env, code: 0, keys: [key] });
  }
}, 30_000);

test('commands that set or show a profile still work on it', async () => {
  const env = { PLATINUM_API_KEY: OTHER };
  expect((await pt(['login', '--profile', 'side', '--token', 'pt_live_new_cccccccc'], env)).code).toBe(0);
  expect(stored()).toContain('side = pt_live_new_cccccccc');
  expect((await pt(['configure', '--profile', 'side', '--token', SIDE], env)).code).toBe(0);
  expect(keys).toEqual(['pt_live_new_cccccccc', SIDE]);
  expect((await pt(['config', 'set', 'region', 'eu', '--profile', 'side'], env)).code).toBe(0);
  expect((await pt(['config', 'get', '--profile', 'side'], env)).out).toMatch(/region\s+eu/);
  expect((await pt(['mcp', 'config', '--profile', 'side'], env)).code).toBe(0);
  expect((await pt(['logout', '--profile', 'side'], env)).code).toBe(0);
  expect(stored()).not.toContain('side');
}, 30_000);
