// `pt app exec`: what it sends, what it prints, and that its `-- cmd --help` is no other command's.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const DONE = { exit_code: 0, stdout: '', stderr: '', duration_ms: 5, truncated: false };
let server: ReturnType<typeof Bun.serve>;
let calls: { method: string; path: string; query: string; body: any }[] = [];
let reply: Record<string, unknown> = DONE;
let status = 200;
const home = mkdtempSync(join(tmpdir(), 'pt-app-exec-'));

beforeAll(() => {
  server = Bun.serve({ port: 0, async fetch(req) {
    // Not the CLI: a dev machine that looks at every port that opens asks for /.
    if (!new URL(req.url).pathname.startsWith('/v1/')) return new Response('');
    calls.push({ method: req.method, path: new URL(req.url).pathname, query: new URL(req.url).search, body: await req.json().catch(() => null) });
    return Response.json(reply, { status });
  } });
});
afterAll(() => { server?.stop(true); rmSync(home, { recursive: true, force: true }); });
beforeEach(() => { calls = []; reply = DONE; status = 200; });

// bun test's NODE_ENV=test silences the usage text; the output format is each test's to choose.
const { NODE_ENV: _, PLATINUM_OUTPUT: __, ...inherited } = process.env;
const env = () => ({ ...inherited, HOME: home, XDG_CONFIG_HOME: home, PLATINUM_API_KEY: 'pt_live_test', PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, NO_COLOR: '1' });
async function pt(...args: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: env() });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}
/** `see` for each case, four CLI processes at a time. */
async function each<T>(cases: T[], see: (c: T) => Promise<void>): Promise<void> {
  const left = [...cases];
  await Promise.all(Array.from({ length: 4 }, async () => { while (left.length) await see(left.shift()!); }));
}
const sent = async (...args: string[]) => { calls = []; await pt('app', 'exec', ...args); return calls.map((c) => c.body); };

test('after -- the words are the argv, one word too; without it one quoted string is a shell\'s', async () => {
  expect(await sent('app_1', '--cwd', '/srv/my app', '--env', 'A=1', '--env', 'B=x=y,C=3', '--timeout', '12', '--', 'ls', '-la', "it's", '--cwd='))
    .toEqual([{ cmd: ['ls', '-la', "it's", '--cwd='], cwd: '/srv/my app', env: { A: '1', B: 'x=y', C: '3' }, timeout_ms: 12_000 }]);
  expect(calls[0]).toMatchObject({ method: 'POST', path: '/v1/apps/app_1/exec' });
  expect(await sent('app_1', '--', '/tmp/ABC=xyz')).toEqual([{ cmd: ['/tmp/ABC=xyz'] }]);
  expect(await sent('app_1', '--', 'ABC=xyz')).toEqual([{ cmd: ['ABC=xyz'] }]);
  expect(await sent('app_1', '--', 'ls | wc -l')).toEqual([{ cmd: ['ls | wc -l'] }]);
  expect(await sent('app_1', 'ls | wc -l')).toEqual([{ cmd: ['sh', '-c', 'ls | wc -l'] }]);
}, 30_000);

test('prints both streams, or JSON when asked, and exits with the command\'s status', async () => {
  reply = { ...DONE, exit_code: 3, stdout: 'out\n', stderr: 'err\n', truncated: true };
  const r = await pt('app', 'exec', 'app_1', '--', 'x');
  expect([r.code, r.out]).toEqual([3, 'out\n']);
  expect(r.err).toContain('err\n');
  expect(r.err).toContain('cut at 1 MiB');
  for (const flags of [['--json'], ['-o', 'json']]) {
    const j = await pt('app', 'exec', 'app_1', ...flags, '--', 'x');
    expect([flags, j.code, JSON.parse(j.out)]).toEqual([flags, 3, reply]);
  }
  for (const [answer, code] of [[{ exit_code: -1 }, 1], [{ exit_code: -1, timed_out: true, error: 'timeout' }, 124], [{ exit_code: 127, error: 'not found' }, 127], [{}, 0]] as const) {
    reply = { ...DONE, ...answer };
    expect([answer, (await pt('app', 'exec', 'app_1', '--', 'x')).code]).toEqual([answer, code]);
  }
}, 30_000);

test('an app that is asleep: nothing ran, and what wakes it', async () => {
  status = 409;
  reply = { error: 'the app is sleeping', code: 'not_running', state: 'sleeping' };
  const r = await pt('app', 'exec', 'app_1', '--', 'x');
  expect([r.code, r.out, calls.length]).toEqual([1, '', 1]);
  expect(r.err).toContain('asleep, so nothing was run');
  expect(r.err).toContain('pt app open app_1');
  reply = { error: 'the app is stopped', code: 'not_running', state: 'stopped' };
  expect((await pt('app', 'exec', 'app_1', '--', 'x')).err).toContain('(409) the app is stopped');
}, 30_000);

test('megabytes reach a reader slower than it whole, as text and as JSON', async () => {
  const mb = 'x'.repeat(1024 * 1024 - 1) + '\n';
  reply = { ...DONE, exit_code: 7, stdout: mb, stderr: mb };
  const slow = async (...flags: string[]) => {
    const [err, code] = [join(home, 'err'), join(home, 'code')];
    const p = Bun.spawn(['sh', '-c', '{ "$@" 2>"$ERR"; echo "$?" >"$CODE"; } | { sleep 1; cat; }', 'sh', process.execPath, MAIN, 'app', 'exec', 'app_1', ...flags, '--', 'x'],
      { stdout: 'pipe', stderr: 'inherit', env: { ...env(), ERR: err, CODE: code } });
    const out = await new Response(p.stdout).text();
    await p.exited;
    return { out, err: readFileSync(err, 'utf8'), code: readFileSync(code, 'utf8').trim() };
  };
  const text = await slow();
  expect([text.out === mb, text.err === mb, text.code]).toEqual([true, true, '7']);
  const json = await slow('--json');
  expect([JSON.parse(json.out).stdout === mb, json.code]).toEqual([true, '7']);
}, 30_000);

test('a flag it cannot use, or one typed before exec, is refused and nothing runs', async () => {
  await each<[string[], string]>([
    ...['--cwd', '--env', '--timeout', '--profile', '--api-url', '-o'].flatMap((f): [string[], string][] => [
      [['exec', 'app_1', `${f}=`, 'echo', 'whoami'], `${f} needs a value`],
      [['exec', 'app_1', `${f}=`, '--', 'whoami'], `${f} needs a value`],
      [['exec', 'app_1', f, '--', 'whoami'], `${f} needs a value`],
      [[`${f}=`, 'exec', 'app_1', '--', 'pwd'], `${f} is in the wrong place`],
    ]),
    [['--api-url=http://127.0.0.1:1', 'exec', 'app_1', '--', 'pwd'], '--api-url is in the wrong place'],
    [['--profile', 'p', 'exec', 'app_1', '--', 'pwd'], '--profile is in the wrong place'],
    [['-q', 'exec', 'app_1', '--', 'ls', '--help'], '-q is in the wrong place'],
    [['--cwd', '/x', 'exec', 'app_1', '--', 'pwd'], '--cwd is in the wrong place'],
    [['--profile', 'exec', 'rm', 'app_1'], '--profile is in the wrong place'], [['--profile', 'rm', 'exec', 'app_1', '--', 'ls', '-h'], '--profile is in the wrong place'],
    [['exec', 'app_1', '--timeout', '0', '--', 'x'], '--timeout must be'], [['exec', 'app_1', '--timeout=-1', '--', 'x'], '--timeout must be'], [['exec', 'app_1', '--timeout', 'abc', '--', 'x'], '--timeout must be'],
    [['exec', 'app_1', '--env', ',', '--', 'x'], '--env names nothing'], [['exec', 'app_1', '--env', 'A', '--', 'x'], 'is not KEY=value'],
    [['exec', 'app_1', '--cwd', '/a', '--cwd', '/b', '--', 'x'], '--cwd was given more than once'], [['exec', 'app_1', 'ls', '-la'], 'unknown flag -l'],
    [['exec', 'app_1'], 'COMMAND is missing'], [['exec', 'app_1', '--'], 'COMMAND is missing'], [['exec', 'app_1', '--', ''], 'COMMAND is empty'], [['exec', '', '--', 'pwd'], 'ID is empty'],
  ], async ([args, says]) => {
    const r = await pt('app', ...args);
    expect([args, r.code, r.err.includes(says) ? says : r.err, calls]).toEqual([args, 1, says, []]);
  });
}, 60_000);

test('help after -- is the command\'s for `pt app exec`, and ours everywhere else', async () => {
  for (const h of ['--help', '-h']) expect(await sent('app_1', '--', 'ls', h)).toEqual([{ cmd: ['ls', h] }]);
  calls = [];
  await pt('-q', 'app', 'exec', 'app_1', '--', 'df', '-h');
  expect(calls.map((c) => c.body)).toEqual([{ cmd: ['df', '-h'] }]);
  calls = [];
  const lines = [
    'app exec app_1 H', 'app exec H app_1 -- ls', 'app H exec app_1 -- ls', 'H app exec app_1 -- ls',
    'app rm app_1 -- H', 'app delete app_1 -- H', 'app stop app_1 -- H', 'app deploy app_1 -- H', 'app rm -- app_1 exec H',
    'sandbox exec sbx_1 -- ls H', 'sandbox exec H sbx_1 -- ls', 'sandbox rm sbx_1 -- H', 'sandbox --profile rm exec sbx_1 -- ls H',
    'runner run sbx_1 -- ls H', 'runner delete sbx_1 -- H', 'runner --profile delete run sbx_1 -- ls H',
    'box exec main -- ls H', 'box rm main -- H', 'box --profile rm exec main -- ls H', 'local exec -- ls H', 'local exec ls H',
  ];
  await each(lines.flatMap((l) => ['--help', '-h'].map((h) => l.replace('H', h))), async (line) => {
    const r = await pt(...line.split(' '));
    expect([line, r.code, r.out.includes('USAGE'), calls]).toEqual([line, 0, true, []]);
  });
}, 60_000);

test('--vm names the VM, for exec and for logs; which one it was is said only when there are others, and never on stdout', async () => {
  reply = { ...DONE, stdout: 'out\n', vm: 'sbx_2', other_vms: 0 };
  expect(await sent('app_1', '--vm', 'sbx_2', '--', 'ls')).toEqual([{ cmd: ['ls'] }]);
  expect(calls.map((c) => c.path)).toEqual(['/v1/apps/app_1/vms/sbx_2/exec']);
  expect((await pt('app', 'exec', 'app_1', '--', 'ls')).err).toBe('');
  reply = { ...DONE, stdout: 'out\n', vm: 'sbx_1', other_vms: 2 };
  const r = await pt('app', 'exec', 'app_1', '--', 'ls');
  expect([r.code, r.out]).toEqual([0, 'out\n']);
  expect(r.err).toContain('from sbx_1, one of 3 VMs; --vm picks another');
  expect((await pt('app', 'exec', 'app_1', '--vm', 'sbx_1', '--', 'ls')).err).toBe('');

  reply = { logs: 'line', vm: 'sbx_1', other_vms: 2 };
  const l = await pt('app', 'logs', 'app_1');
  expect([l.out, l.err.includes('one of 3 VMs')]).toEqual(['line\n', true]);
  calls = [];
  expect((await pt('app', 'logs', 'app_1', '--vm', 'sbx_3')).out).toBe('line\n');
  expect(calls.map((c) => c.path + c.query)).toEqual(['/v1/apps/app_1/vms/sbx_3/logs']);
  calls = [];
  expect((await pt('app', 'logs', 'app_1', '--vm', 'sbx_3', '--deployment', 'dpl_1')).err).toContain('a build log is of no VM');
  expect(calls).toEqual([]);

  // An API from before apps had several does not know the address: nothing ran, as text and as JSON.
  status = 404;
  reply = { error: 'no such route', code: 'not_found' };
  for (const line of [['exec', 'app_1', '--vm', 'sbx_1', '--', 'ls'], ['exec', 'app_1', '--json', '--vm', 'sbx_1', '--', 'ls'], ['logs', 'app_1', '--vm', 'sbx_1']]) {
    calls = [];
    const e = await pt('app', ...line);
    expect([e.code, e.out, calls.length]).toEqual([1, '', 1]);
    expect(e.err).toContain('cannot choose a VM of an app yet, or this organization has no apps');
  }
  // An app that is not there is said to be just that.
  reply = { error: 'app not found' };
  expect((await pt('app', 'exec', 'app_x', '--vm', 'sbx_1', '--', 'ls')).err).toContain('app not found');
  reply = { error: 'no VM of this app that serves it now has this id', code: 'vm_not_found', vms: ['sbx_1', 'sbx_2'] };
  for (const line of [['exec', 'app_1', '--vm', 'sbx_9', '--', 'ls'], ['logs', 'app_1', '--vm', 'sbx_9']]) {
    const e = await pt('app', ...line);
    expect([e.code, e.out]).toEqual([1, '']);
    expect(e.err).toContain('it has sbx_1, sbx_2');
  }
}, 60_000);
