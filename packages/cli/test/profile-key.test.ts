// --profile against a key in the environment (../src/context.ts, refuseOtherKey), with the real CLI, a throwaway config
// folder and a server that records which key each request carries.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const SIDE = 'pt_live_k7Qx2_Zr9Wm4Tb8Vn3', OTHER = 'pt_live_h5Jd6_Lc1Yf0Gs7Pk2';
/** A key, or five characters in a row of what makes it one. */
const leaks = (text: string) => [SIDE, OTHER].some((k) => Array.from({ length: k.length - 12 }, (_, i) => k.slice(i + 8, i + 13)).some((part) => text.includes(part)));

let server: ReturnType<typeof Bun.serve>, home: string, keys: string[] = [], bodies: any[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (!new URL(req.url).pathname.startsWith('/v1/')) return new Response(null, { status: 404 });
      keys.push((req.headers.get('authorization') ?? '').replace('Bearer ', ''));
      if (req.method === 'POST') bodies.push(await req.json().catch(() => null));
      if (req.url.endsWith('/v1/refuse/v1/auth/me')) return Response.json({ error: 'no' }, { status: 403 });
      return Response.json({ userId: 'usr_1', orgId: 'org_A', orgRole: 'owner' });
    },
  });
});
beforeEach(() => {
  keys = []; bodies = [];
  if (home) rmSync(home, { recursive: true, force: true });
  home = mkdtempSync(join(tmpdir(), 'pt-profile-key-'));
  mkdirSync(join(home, 'platinum'));
  writeFileSync(join(home, 'platinum', 'credentials'), `side = ${SIDE}\n`, { mode: 0o600 });
  writeFileSync(join(home, 'platinum', 'config.toml'), '[profile.side]\nregion = "eu-side"\noutput = "json"\n[profile.none]\nregion = "eu-none"\n');
});
afterAll(() => { server?.stop(true); rmSync(home, { recursive: true, force: true }); });

/** Runs pt. No key, nor part of one, may be in what it prints; `shows` is for the one command asked to print it. */
async function pt(args: string[], extra: Record<string, string> = {}, shows = false) {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, XDG_CONFIG_HOME: home, XDG_STATE_HOME: home, PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, NO_COLOR: '1' };
  for (const k of ['PLATINUM_API_KEY', 'PT_TOKEN', 'PLATINUM_PROFILE', 'PLATINUM_OUTPUT', 'PLATINUM_REGION']) delete env[k];
  const p = Bun.spawn([process.execPath, MAIN, ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...env, ...extra } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (!shows) expect({ args, leaks: leaks(out + err) }).toEqual({ args, leaks: false });
  return { code, out, err };
}
const stored = () => readFileSync(join(home, 'platinum', 'credentials'), 'utf8');

test('a profile with a key of its own is refused beside another key in the environment, and nothing is sent', async () => {
  for (const name of ['PLATINUM_API_KEY', 'PT_TOKEN']) {
    for (const args of [
      ['whoami', '--profile', 'side'], ['--profile', 'side', 'whoami', '--debug'], ['key', 'rm', 'key_1', '--profile=side'],
      ['app', 'list', '--profile', 'side'], ['--profile=side', 'app', 'list'], ['--debug', '--profile', 'side', '-o', 'json', 'sandbox', 'list'],
      ['whoami', '--profile', 'side', '--profile', 'side'], ['--profile', 'side', 'app', 'list', '--profile', 'side'],
      ['vol', 'mount', 'data', join(home, 'mnt'), '--profile', 'side'], ['mcp', 'start', '--profile', 'side'], ['box', 'attach', '--from-hook', '--profile', 'side'], ['api', 'GET', '/v1/auth/me', '--profile', 'side', '-o', 'json'],
      ['init', '--profile', 'side', '--no-input'], ['mcp', 'config', '--with-token', '--profile', 'side'],
    ]) {
      const r = await pt(args, { [name]: OTHER });
      expect({ args, code: r.code, out: r.out }).toEqual({ args, code: 1, out: '' });
      expect(r.err).toContain(`--profile side has its own stored key, and ${name} holds a different one`);
      if (!args.includes('--from-hook')) expect(r.err).toContain(`unset ${name}`);   // the shell hook prints one line, no hint
    }
  }
  // Both variables: the one that would be used is named.
  expect((await pt(['whoami', '--profile', 'side'], { PLATINUM_API_KEY: OTHER, PT_TOKEN: SIDE })).err).toContain('and PLATINUM_API_KEY holds');
  expect(keys).toEqual([]);
}, 120_000);

test('what named no other key works as before', async () => {
  for (const [args, env, key] of [
    [['--profile', 'side'], {}, SIDE],                                        // the profile alone
    [['--profile', 'side'], { PLATINUM_API_KEY: SIDE }, SIDE],                // the same key twice
    [['--profile', 'side', '--debug'], { PT_TOKEN: SIDE }, SIDE],
    [['--profile', 'none'], { PT_TOKEN: OTHER }, OTHER],
    [['--profile', 'none'], { PLATINUM_API_KEY: OTHER }, OTHER],              // a profile with no stored key
    [[], { PLATINUM_API_KEY: OTHER, PLATINUM_PROFILE: 'side' }, OTHER],       // the profile from the environment
    [[], { PLATINUM_API_KEY: OTHER }, OTHER],
  ] as [string[], Record<string, string>, string][]) {
    for (const line of [['whoami', ...args], [...args, 'whoami']]) {
      keys = [];
      const r = await pt(line, env);
      expect({ line, env, code: r.code, keys }).toEqual({ line, env, code: 0, keys: [key] });
    }
  }
}, 60_000);

test('a global flag given twice: the same value is that value, different ones are refused and nothing is sent', async () => {
  const twice = ['--profile', 'side', '--profile', 'side'];
  for (const line of [['config', 'get', ...twice], [...twice, 'config', 'get'], ['--profile', 'side', 'config', 'get', '--profile=side']]) {
    const r = await pt(line);
    expect({ line, ...JSON.parse(r.out) }).toMatchObject({ line, profile: 'side', region: 'eu-side' });
  }
  await pt(['sandbox', 'create', '--no-wait', '-t', 'tpl_1', ...twice]);
  expect(bodies.map((b) => b.region)).toEqual(['eu-side']);
  expect(new Set(keys)).toEqual(new Set([SIDE]));
  keys = [];
  for (const line of [['whoami', ...twice], ['app', 'list', ...twice], ['--profile', 'side', 'app', 'list', '--profile', 'side']]) await pt(line);
  expect(new Set(keys)).toEqual(new Set([SIDE]));
  const url = `http://127.0.0.1:${server.port}`;
  expect((await pt(['whoami', '--profile', 'side', '--api-url', url, '--api-url', url, '-o', 'json', '-o', 'json'])).code).toBe(0);
  expect((await pt(['whoami', '--profile', 'side', '-o', 'table', '--quiet=false', '--quiet=false'])).err).toContain('authenticated as');

  keys = [];
  for (const [name, a, b] of [['profile', 'side', 'none'], ['profile', 'none', 'side'], ['api-url', url, `${url}/x`], ['output', 'json', 'yaml']] as const) {
    for (const line of [['whoami', `--${name}`, a, `--${name}`, b], [`--${name}`, a, 'whoami', `--${name}`, b], ['app', 'list', `--${name}`, a, `--${name}`, b], ['config', 'set', 'region', 'x', `--${name}`, a, `--${name}`, b]]) {
      const r = await pt(line, { PLATINUM_API_KEY: SIDE });
      expect({ line, code: r.code, out: r.out }).toEqual({ line, code: 1, out: '' });
      expect(r.err).toContain(`--${name} was given more than once`);
    }
  }
  expect(keys).toEqual([]);
}, 90_000);

test('commands that never use a key run beside another one, and send none', async () => {
  for (const name of ['PLATINUM_API_KEY', 'PT_TOKEN']) {
    for (const line of [
      ['config', 'list'], ['config', 'get'], ['config', 'url', `http://127.0.0.1:${server.port}`], ['completion', 'bash'], ['mcp', 'config'], ['mcp', 'init', 'cursor'],
      ['open'], ['box', 'hook', 'status'], ['box', 'repos', home],
    ]) {
      for (const args of [[...line, '--profile', 'side'], ['--profile', 'side', ...line]]) {
        const r = await pt(args, { [name]: OTHER, PATH: '/nonexistent' });
        expect({ args, code: r.code, err: r.err.includes('stored key') }).toEqual({ args, code: 0, err: false });
      }
    }
    expect((await pt(['vol', 'unmount', join(home, 'mnt'), '--profile', 'side'], { [name]: OTHER })).err).not.toContain('stored key');
  }
  expect(keys).toEqual([]);
}, 120_000);

// What pt starts itself. It starts no ssh proxy and no credential helper: `pt sandbox ssh` and `pt runner ssh` hold the connection
// in this process. Left are the mount, the link of `pt box attach`, and `pt mcp start`, which an agent starts from the written config.
const VALID: [string[], Record<string, string>, string, string][] = [
  [['--profile', 'side'], {}, SIDE, 'side'], [['--profile', 'side'], { PLATINUM_API_KEY: SIDE }, SIDE, 'side'], [['--profile', 'side'], { PT_TOKEN: SIDE }, SIDE, 'side'],
  [['--profile', 'none'], { PLATINUM_API_KEY: OTHER }, OTHER, 'none'], [[], { PLATINUM_API_KEY: OTHER, PLATINUM_PROFILE: 'side' }, OTHER, 'side'],
];

test('a mount gets the key and the API of the command that started it', async () => {
  const bin = join(home, 'ptfs'), seen = join(home, 'seen');
  writeFileSync(bin, `#!/bin/sh\nprintf '%s %s' "$PT_API_KEY" "$*" > "${seen}"\necho "ptfs: mounted data (rw)"\nexec sleep 1\n`, { mode: 0o755 });
  for (const [i, [args, env, key]] of VALID.entries()) {
    const dir = join(home, `mnt${i}`), r = await pt(['vol', 'mount', 'data', dir, ...args], { ...env, PT_PTFS_BIN: bin });
    expect({ args, env, code: r.code }).toEqual({ args, env, code: 0 });
    expect(readFileSync(seen, 'utf8')).toBe(`${key} mount --api http://127.0.0.1:${server.port} data ${dir}`);
  }
}, 60_000);

test('the link that attach starts has the key, profile and API of the command', async () => {
  for (const [args, env, key, profile] of VALID) {
    // As `pt box attach` does it. The API refuses the link's first request, so it ends there.
    const script = `import { resolveCtx } from '${join(import.meta.dir, '../src/context.ts')}'; import { ensureLinkDaemon } from '${join(import.meta.dir, '../src/commands/box/link/daemon.ts')}';
      process.argv[1] = '${MAIN}'; process.execArgv.length = 0; ensureLinkDaemon(resolveCtx(${JSON.stringify({ profile: args[1], 'api-url': `http://127.0.0.1:${server.port}/v1/refuse` })}), { id: 'sbx_main', name: 'main' });`;
    const all: Record<string, string | undefined> = { ...process.env, HOME: home, XDG_CONFIG_HOME: home, ...env };
    for (const k of ['PLATINUM_API_KEY', 'PT_TOKEN', 'PLATINUM_PROFILE', 'PLATINUM_API_URL']) if (!(k in env)) delete all[k];
    keys = [];
    const p = Bun.spawn([process.execPath, '-e', script], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: all });
    expect((await new Response(p.stderr).text()) + (await new Response(p.stdout).text())).toBe('');
    for (let n = 0; !keys.length && n < 200; n++) await Bun.sleep(50);
    expect({ profile, keys }).toEqual({ profile, keys: [key] });
  }
}, 90_000);

test('a config written with a key starts the server beside it', async () => {
  const written = JSON.parse((await pt(['mcp', 'config', '--with-token', '--profile', 'side', '-o', 'table'], {}, true)).out).mcpServers.platinum;
  expect(written.env.PT_TOKEN).toBe(SIDE);
  const r = await pt(written.args, written.env);
  expect({ code: r.code, ready: r.err.includes('[platinum-mcp] ready') }).toEqual({ code: 0, ready: true });
}, 30_000);

test('commands that set or show a profile still work on it', async () => {
  const env = { PLATINUM_API_KEY: OTHER }, NEW = 'pt_live_new_cccccccc';
  expect((await pt(['login', '--profile', 'side', '--token', NEW], env)).code).toBe(0);
  expect(stored()).toContain(`side = ${NEW}`);
  expect((await pt(['configure', '--profile', 'side', '--token', SIDE], env)).code).toBe(0);
  expect(keys).toEqual([NEW, SIDE]);
  expect((await pt(['config', 'set', 'region', 'eu', '--profile', 'side'], env)).code).toBe(0);
  expect((await pt(['config', 'get', '--profile', 'side'], env)).out).toMatch(/"region": "eu"/);
  expect((await pt(['logout', '--profile', 'side'], env)).code).toBe(0);
  expect(stored()).not.toContain('side');
}, 30_000);

/** Two ways a credentials file is there and cannot be read. A mode stops nobody who is root. */
const BROKEN: [string, () => void][] = [
  ['EISDIR', () => { const f = join(home, 'platinum', 'credentials'); renameSync(f, `${f}.old`); mkdirSync(f); renameSync(`${f}.old`, join(f, 'keys')); }],
  ...(process.getuid?.() === 0 ? [] : [['EACCES', () => chmodSync(join(home, 'platinum', 'credentials'), 0)] as [string, () => void]]),
];
const fresh = () => {
  rmSync(join(home, 'platinum'), { recursive: true, force: true }); mkdirSync(join(home, 'platinum'));
  writeFileSync(join(home, 'platinum', 'credentials'), `side = ${SIDE}\n`, { mode: 0o600 });
};

test('stored keys that cannot be read are an error, not a profile without a key', async () => {
  for (const [code, spoil] of BROKEN) {
    fresh(); spoil();
    for (const [args, env] of [
      [['whoami', '--profile', 'side'], { PLATINUM_API_KEY: OTHER }], [['app', 'list', '--profile', 'side'], { PT_TOKEN: OTHER }],
      [['whoami', '--profile', 'side'], {}], [['app', 'list'], {}], [['init', '--no-input'], {}], [['logout', '--profile', 'side'], {}],
      [['mcp', 'config', '--with-token'], {}],
    ] as [string[], Record<string, string>][]) {
      const r = await pt(args, env);
      expect({ args, code: r.code, out: r.out }).toEqual({ args, code: 1, out: '' });
      expect(r.err).toContain('the stored keys could not be read: ');
      expect(r.err).toContain(`(${code})`);
    }
  }
  expect(keys).toEqual([]);
}, 60_000);

test('beside stored keys that cannot be read, a key in the environment and commands without one still work', async () => {
  for (const [, spoil] of BROKEN) {
    fresh(); spoil(); keys = [];
    expect((await pt(['whoami'], { PLATINUM_API_KEY: OTHER })).code).toBe(0);
    expect(keys).toEqual([OTHER]);
    for (const args of [['config', 'get'], ['mcp', 'config'], ['--version']]) expect({ args, code: (await pt(args)).code }).toEqual({ args, code: 0 });
  }
}, 60_000);

test('signing in beside stored keys that cannot be read makes no key and changes nothing', async () => {
  const bin = join(home, 'bin'), opened = join(home, 'opened'), dir = join(home, 'platinum');
  mkdirSync(bin);
  for (const name of ['open', 'xdg-open']) writeFileSync(join(bin, name), `#!/bin/sh\ntouch "${opened}"\n`, { mode: 0o755 });
  const env = { PATH: `${bin}:${process.env.PATH}`, SSH_CONNECTION: '' };
  for (const [code, spoil] of BROKEN) for (const args of [['login'], ['login', '--token', OTHER], ['login', '--profile', 'new', '--token', OTHER], ['init', '--token', OTHER], ['configure', '--token', OTHER], ['auth', 'oidc', 'exchange', '--token', 'a.b.c']]) {
    fresh(); spoil();
    const before = readdirSync(dir, { recursive: true }).sort();
    const r = await pt(args, env);
    expect({ args, code: r.code, out: r.out }).toEqual({ args, code: 1, out: '' });
    expect(r.err).toContain(`(${code})`);
    expect(r.err).toContain('make the file readable, or move it away yourself; every profile then has to sign in again');
    expect(readdirSync(dir, { recursive: true }).sort()).toEqual(before);
    const file = join(dir, 'credentials');
    if (code === 'EACCES') chmodSync(file, 0o600);
    expect(readFileSync(code === 'EACCES' ? file : join(file, 'keys'), 'utf8')).toBe(`side = ${SIDE}\n`);
  }
  expect({ keys, bodies, opened: existsSync(opened) }).toEqual({ keys: [], bodies: [], opened: false });
}, 60_000);

test('only an on/off flag has a --no- form', async () => {
  const env = { PLATINUM_API_KEY: OTHER };
  for (const [args, flag] of [
    [['--profile', 'side', '--no-profile', '--profile', 'none'], 'profile'], [['--no-profile'], 'profile'],
    [['--no-api-url'], 'api-url'], [['--no-apiUrl'], 'api-url'], [['--no-output'], 'output'],
  ] as [string[], string][]) for (const line of [['whoami', ...args], [...args, 'whoami']]) {
    const r = await pt(line, env);
    expect({ line, code: r.code, out: r.out }).toEqual({ line, code: 1, out: '' });
    expect(r.err).toContain(`unknown flag --no-${flag}`);
  }
  expect(keys).toEqual([]);
}, 60_000);

test('--api-url and --apiUrl are one flag', async () => {
  const url = `http://127.0.0.1:${server.port}`;
  for (const args of [['--api-url', url, '--apiUrl', 'http://127.0.0.1:9'], ['--apiUrl', 'http://127.0.0.1:9', '--api-url', url]]) {
    expect((await pt(['whoami', '--profile', 'side', ...args])).err).toContain('--api-url was given more than once, with different values');
  }
  expect(keys).toEqual([]);
  for (const args of [['--apiUrl', url], ['--api-url', url, '--apiUrl', url]]) expect((await pt(['whoami', '--profile', 'side', ...args], { PLATINUM_API_URL: 'http://127.0.0.1:9' })).code).toBe(0);
  expect(keys).toEqual([SIDE, SIDE]);
}, 30_000);

test('--quiet and --debug more than once: the same thing is said once, and after --no-x the last one counts', async () => {
  const note = 'authenticated as', table = ['whoami', '--profile', 'side', '-o', 'table'];
  for (const [args, quiet] of [[['-q', '--quiet'], true], [['--no-quiet', '--quiet'], true], [['--quiet', '--no-quiet'], false], [['--no-quiet', '-q', '--no-quiet'], false]] as [string[], boolean][]) {
    expect({ args, quiet: !(await pt([...table, ...args])).err.includes(note) }).toEqual({ args, quiet });
  }
  for (const [args, debug] of [[['--debug', '--debug'], true], [['--no-debug', '--debug'], true], [['--debug', '--no-debug'], false]] as [string[], boolean][]) {
    expect({ args, debug: (await pt([...table, ...args])).err.includes('[debug]') }).toEqual({ args, debug });
  }
  expect((await pt([...table, '--quiet', '--quiet=false'])).err).toContain('--quiet was given more than once, with different values');
}, 30_000);

const NAMES = ['alice@example.com', 'my team', 'ü/1', '__proto__', 'constructor'];
test('a key is read back under any name it is stored under, and refused beside another one', async () => {
  for (const name of NAMES) {
    expect({ name, code: (await pt(['login', '--profile', name, '--token', SIDE])).code }).toEqual({ name, code: 0 });
    keys = [];
    const r = await pt(['whoami', '--profile', name], { PLATINUM_API_KEY: OTHER });
    expect({ name, code: r.code, out: r.out, keys }).toEqual({ name, code: 1, out: '', keys: [] });
    expect(r.err).toContain(`--profile ${name} has its own stored key`);
    expect({ name, code: (await pt(['whoami', '--profile', name])).code, keys }).toEqual({ name, code: 0, keys: [SIDE] });
  }
}, 60_000);

test('signing in or out of one profile keeps every other line', async () => {
  const file = join(home, 'platinum', 'credentials'), kept = ['# mine', 'no key here', ...NAMES.map((n) => `${n} = ${SIDE}`)];
  writeFileSync(file, `${kept.join('\n')}\nside = ${SIDE}\n`, { mode: 0o600 });
  expect((await pt(['login', '--profile', 'second', '--token', OTHER])).code).toBe(0);
  expect((await pt(['login', '--profile', 'side', '--token', OTHER])).code).toBe(0);
  expect(stored().trim().split('\n').sort()).toEqual([...kept, `second = ${OTHER}`, `side = ${OTHER}`].sort());
  for (const name of ['second', 'side']) expect((await pt(['logout', '--profile', name])).code).toBe(0);
  expect(stored().trim().split('\n')).toEqual(kept);
}, 60_000);

test('a name that would not be read back is refused before a key is made, and nothing is written', async () => {
  const before = stored(), config = () => readFileSync(join(home, 'platinum', 'config.toml'), 'utf8'), settings = config();
  for (const name of ['a=b', '#a', ' a', 'a ', 'a\nb = c', 'a\rb']) for (const args of [['login', '--token', OTHER], ['configure', '--token', OTHER], ['auth', 'oidc', 'exchange', '--token', 'a.b.c']]) {
    const r = await pt([...args, `--profile=${name}`]);
    expect({ name, args, code: r.code, out: r.out }).toEqual({ name, args, code: 1, out: '' });
    expect(r.err).toContain('a key cannot be stored under this profile name');
  }
  expect({ keys, bodies, stored: stored(), config: config() }).toEqual({ keys: [], bodies: [], stored: before, config: settings });
}, 60_000);
