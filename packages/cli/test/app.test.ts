// `pt app`: what each command asks of the API and what it tells the user.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appCommand, parseEnv, sourceOf } from '../src/commands/app';
import { boxCommand } from '../src/commands/box';
import { localCommand } from '../src/commands/box/link/local';
import { runnerCommand } from '../src/commands/runner';
import { sandboxCommand } from '../src/commands/sandbox';
import { doesForwardArgs } from '../src/util';
import { exposedPort, isFolder, slugOf } from '../src/commands/appFolder';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
let server: ReturnType<typeof Bun.serve>;
let calls: { method: string; path: string; body: any }[] = [];
let end: Record<string, unknown> = {};
let mine: Record<string, unknown>[] = [];
let uploaded: Buffer | null = null;
let execReply: Record<string, unknown> = {};

beforeAll(() => {
  server = Bun.serve({ port: 0, async fetch(req) {
    // Not the CLI: a dev machine that looks at every port that opens asks HEAD /.
    if (req.method === 'HEAD') return new Response('');
    const u = new URL(req.url);
    if (u.pathname === '/upload') { uploaded = Buffer.from(await req.arrayBuffer()); calls.push({ method: 'PUT', path: '/upload', body: req.headers.get('authorization') }); return new Response(''); }
    const body = req.method === 'GET' ? null : await req.json().catch(() => null);
    calls.push({ method: req.method, path: u.pathname + u.search, body });
    const d = { id: 'dpl_1', seq: 4, status: 'queued' };
    if (u.pathname === '/v1/apps' && req.method === 'GET') return Response.json(mine);
    if (u.pathname.endsWith('/presign')) return Response.json({ context_s3_key: 'build-contexts/k.tar.gz', upload_url: `http://127.0.0.1:${server.port}/upload` });
    if (u.pathname.endsWith('/logs')) {
      const n = Number(u.searchParams.get('cursor'));
      return Response.json(n === 0 ? { text: 'STEP 1\n', cursor: 7, done: false } : { text: 'STEP 2\n', cursor: 14, done: true });
    }
    if (u.pathname.endsWith('/deployments')) return Response.json([{ ...d, status: 'building' }, { ...d, id: 'dpl_0', status: 'live' }]);
    if (u.pathname.includes('/deployments/dpl_1') && req.method === 'GET') return Response.json({ ...d, ...end });
    if (u.pathname.endsWith('/cancel')) return Response.json({ deployment: d }, { status: 202 });
    if (u.pathname.endsWith('/exec')) return Response.json(execReply);
    if (u.pathname.endsWith('/rollback')) return Response.json({ queued: true, rolling_back_to: 2, deployment: d }, { status: 202 });
    if (req.method === 'GET') return Response.json({ id: 'app_1', runtime_env: { TOKEN: { secret: true }, MODE: { secret: false, value: 'a' } } });
    return Response.json({ id: 'app_1', slug: 'shop', deployment: d }, { status: 202 });
  } });
});
afterAll(() => server?.stop(true));
beforeEach(() => { calls = []; end = { status: 'live' }; mine = []; uploaded = null; });

async function pt(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  return ptAs('json', ...args);
}
/** `see` for each case, four CLI processes at a time. */
async function atOnce<T>(cases: T[], see: (c: T) => Promise<void>): Promise<void> {
  const left = [...cases];
  await Promise.all(Array.from({ length: 4 }, async () => { while (left.length) await see(left.shift()!); }));
}
/** The CLI's flags go before a `--`: what follows it is the command. */
async function ptAs(output: string | null, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const at = args.includes('--') ? args.indexOf('--') : args.length;
  // NODE_ENV=test, which bun test sets, silences the usage text.
  const { PLATINUM_OUTPUT: _, NODE_ENV: __, ...inherited } = process.env;
  const p = Bun.spawn([process.execPath, MAIN, 'app', ...args.slice(0, at), '--api-url', `http://127.0.0.1:${server.port}`, ...args.slice(at)], {
    stdin: new TextEncoder().encode(''), stdout: 'pipe', stderr: 'pipe',
    env: { ...inherited, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', ...(output ? { PLATINUM_OUTPUT: output } : {}) },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

describe('pt app', () => {
  test('create from a repository, with secrets and build variables', async () => {
    const r = await pt('create', 'shop', '--repo', 'https://github.com/me/shop', '--branch', 'dev', '--port', '3000', '--env', 'A=1', '--secret', 'T=x=y', '--build-env', 'B=2');
    expect(r.code).toBe(0);
    expect(calls[0]!.body).toEqual({
      slug: 'shop', port: 3000, source: { kind: 'git', repo: 'https://github.com/me/shop', ref: 'dev' },
      runtime_env: { A: { value: '1' }, T: { value: 'x=y', secret: true } }, build_env: { B: { value: '2' } },
    });
    expect(r.err).toContain('release 4 (dpl_1)');
  });

  test('deploy --wait prints the log once and says it is live; a release that fails is a failure with its hint', async () => {
    const ok = await pt('deploy', 'app_1', '--image', 'nginx:1.28', '--wait');
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/v1/apps/app_1/deploy', body: { source: { kind: 'image', image: 'nginx:1.28' } } });
    expect(ok.err.match(/STEP \d/g)).toEqual(['STEP 1', 'STEP 2']);
    expect(ok.err).toContain('release 4 is live');
    end = { status: 'failed', error: { code: 'health_failed', message: 'answered 500', hint: 'look at the app log' } };
    const bad = await pt('deploy', 'app_1', '--wait');
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain('release 4 failed: answered 500');
    expect(bad.err).toContain('look at the app log');
  });

  test('env changes only what it names', async () => {
    await pt('env', 'app_1', '--set', 'NEW=1', '--unset', 'MODE');
    expect(calls.at(-1)).toEqual({ method: 'PATCH', path: '/v1/apps/app_1', body: { runtime_env: { TOKEN: { keep: true }, MODE: null, NEW: { value: '1' } } } });
  });

  test('a rollback is queued, not done, and says auto-deploy is paused', async () => {
    const r = await pt('rollback', 'app_1');
    expect(r.err).toContain('rolling back to release 2 as release 4');
    expect(r.err).not.toContain('rolled back');
    expect(r.err).toContain('auto-deploy is paused');
  });

  test('cancel finds the deployment that is running', async () => {
    await pt('cancel', 'app_1');
    expect(calls.at(-1)!.path).toBe('/v1/apps/app_1/deployments/dpl_1/cancel');
  });

  test('exec sends the argv as given, prints both streams and exits with the command\'s status', async () => {
    execReply = { exit_code: 3, stdout: 'out\n', stderr: 'err\n', duration_ms: 5, truncated: true };
    const r = await ptAs('table', 'exec', 'app_1', '--cwd', '/srv/my app', '--env', 'A=1,B=x=y', '--timeout', '12', '--', 'ls', '-la', "it's");
    expect(calls.at(-1)).toEqual({ method: 'POST', path: '/v1/apps/app_1/exec', body: { cmd: ['ls', '-la', "it's"], cwd: '/srv/my app', env: { A: '1', B: 'x=y' }, timeout_ms: 12_000 } });
    expect([r.code, r.out]).toEqual([3, 'out\n']);
    expect(r.err).toContain('err\n');
    expect(r.err).toContain('cut at 1 MiB');
    // One quoted operand is a shell command line.
    execReply = { exit_code: -1, stdout: '', stderr: '', duration_ms: 100, truncated: false, timed_out: true, error: 'timeout' };
    const t = await pt('exec', 'app_1', 'sleep 99 | cat');
    expect(calls.at(-1)!.body).toEqual({ cmd: ['sh', '-c', 'sleep 99 | cat'] });
    expect(t.code).toBe(124);
    expect(JSON.parse(t.out).timed_out).toBe(true);
  });

  test('exec prints megabytes whole, as text and as JSON, to a reader slower than it', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pt-app-exec-'));
    const mb = 'x'.repeat(1024 * 1024 - 1) + '\n';
    execReply = { exit_code: 7, stdout: mb, stderr: mb, duration_ms: 5, truncated: false };
    // The pipes are left full for a while: what the CLI has not handed over by then it has to wait for.
    const slow = async (...flags: string[]) => {
      const p = Bun.spawn(['sh', '-c', '{ "$@" 2>&3; echo "$?" >&4; } 3>"$ERR" 4>"$CODE" | { sleep 1; cat; }', 'sh', process.execPath, MAIN, 'app', 'exec', 'app_1', ...flags, '--api-url', `http://127.0.0.1:${server.port}`, '--', 'x'], {
        stdout: 'pipe', stderr: 'inherit',
        env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'table', ERR: join(tmp, 'err'), CODE: join(tmp, 'code') },
      });
      const out = await new Response(p.stdout).text();
      await p.exited;
      return { out, err: readFileSync(join(tmp, 'err'), 'utf8'), code: readFileSync(join(tmp, 'code'), 'utf8').trim() };
    };
    const text = await slow();
    expect([text.out.length, text.err.length, text.code]).toEqual([mb.length, mb.length, '7']);
    expect(text.out === mb).toBe(true);
    const json = await slow('--json');
    expect(JSON.parse(json.out)).toEqual(execReply);
    expect(json.code).toBe('7');
    rmSync(tmp, { recursive: true, force: true });
  });

  test('exec never calls a command that has no status a success', async () => {
    execReply = { exit_code: -1, stdout: '', stderr: '', duration_ms: 5, truncated: false };
    expect((await ptAs('table', 'exec', 'app_1', '--', 'x')).code).toBe(1);
    expect((await pt('exec', 'app_1', '--', 'x')).code).toBe(1);
    execReply = { ...execReply, timed_out: true, error: 'timeout' };
    expect((await ptAs('table', 'exec', 'app_1', '--', 'x')).code).toBe(124);
    execReply = { ...execReply, exit_code: 0, timed_out: undefined, error: undefined };
    expect((await ptAs('table', 'exec', 'app_1', '--', 'x')).code).toBe(0);
  });

  test('exec refuses a flag with no value or a bad one, and runs nothing', async () => {
    await atOnce([['--cwd'], ['--env'], ['--timeout'], ['--cwd='], ['--no-cwd'], ['--env', ','], ['--env', 'A'], ['--cwd', '/a', '--cwd', '/b'],
      ['--timeout', '-1'], ['--timeout=-1'], ['--timeout', '0'], ['--timeout', 'abc']], async (flags) => {
      const r = await ptAs('table', 'exec', 'app_1', ...flags, '--', 'true');
      expect([flags, r.code, r.err.includes(flags[0]!.replace('no-', '').split('=')[0]!)]).toEqual([flags, 1, true]);
    });
    expect(calls).toEqual([]);
    execReply = { exit_code: 0, stdout: '', stderr: '', duration_ms: 5, truncated: false };
    await ptAs('table', 'exec', 'app_1', '--env', 'A=1', '--env', 'B=2,C=3', '--', 'true');
    expect(calls.at(-1)!.body.env).toEqual({ A: '1', B: '2', C: '3' });
  }, 30_000);

  test('exec prints JSON for --json and for -o json, and text for neither', async () => {
    execReply = { exit_code: 2, stdout: 'out\n', stderr: '', duration_ms: 5, truncated: false };
    for (const flags of [['--json'], ['-o', 'json']]) {
      const r = await ptAs(null, 'exec', 'app_1', ...flags, '--', 'x');
      expect([flags, r.code, JSON.parse(r.out)]).toEqual([flags, 2, execReply]);
      expect(calls.at(-1)!.body).toEqual({ cmd: ['sh', '-c', 'x'] });
    }
    expect((await ptAs(null, 'exec', 'app_1', '--', 'x')).out).toBe('out\n');
  });

  test('help asked for after -- is the command\'s; before it, ours', async () => {
    execReply = { exit_code: 0, stdout: 'from ls\n', stderr: '', duration_ms: 5, truncated: false };
    for (const h of ['--help', '-h']) {
      const r = await ptAs('table', 'exec', 'app_1', '--', 'ls', h);
      expect([h, r.code, r.out, calls.at(-1)?.body]).toEqual([h, 0, 'from ls\n', { cmd: ['ls', h] }]);
      calls = [];
      const ours = await ptAs('table', 'exec', h, '--', 'ls');
      expect([h, ours.code, ours.out.includes('USAGE'), calls]).toEqual([h, 0, true, []]);
      // Only of a command that runs another. Anywhere else it is a request for help, never a go-ahead.
      await atOnce([['rm', 'app_1'], ['delete', 'app_1'], ['stop', 'app_1'], ['deploy', 'app_1'], ['env', 'app_1', '--unset', 'MODE']], async (args) => {
        const u = await ptAs('table', ...args, '--', h);
        expect([args, h, u.code, u.out.includes('USAGE'), calls]).toEqual([args, h, 0, true, []]);
      });
    }
  }, 30_000);

  test('every command that runs another is marked so, and no other', () => {
    const marked: string[] = [];
    const see = (cmd: any, path: string) => {
      if (doesForwardArgs(cmd)) marked.push(path);
      for (const [name, sub] of Object.entries(cmd.subCommands ?? {})) see(sub, `${path} ${name}`.trim());
    };
    see({ subCommands: { app: appCommand, sandbox: sandboxCommand, runner: runnerCommand, box: boxCommand, local: localCommand } }, '');
    expect(marked.sort()).toEqual(['app exec', 'box exec', 'local exec', 'runner run', 'sandbox exec']);
  });

  test('exec refuses an empty --flag= rather than give it the next word', async () => {
    const typed = ['--cwd', '--env', '--timeout', '--api-url', '-o'].flatMap((flag) => [
      ['app_1', `${flag}=`, 'echo', 'whoami'], ['app_1', `${flag}=`, 'whoami'], [`${flag}=`, 'app_1', 'echo', 'whoami'], ['app_1', `${flag}=`, '--', 'whoami'],
    ].map((words) => ({ flag, words })));
    await atOnce(typed, async ({ flag, words }) => {
      const r = await ptAs('table', 'exec', ...words);
      expect([words, r.code, r.err.includes(`${flag} needs a value`), calls]).toEqual([words, 1, true, []]);
    });
    expect((await ptAs('table', 'exec', 'app_1')).err).toContain('which command?');
    expect(calls).toEqual([]);
    // After the -- it is the command's own word.
    execReply = { exit_code: 0, stdout: '', stderr: '', duration_ms: 5, truncated: false };
    await ptAs('table', 'exec', 'app_1', '--', 'x', '--cwd=', 'y');
    expect(calls.at(-1)!.body).toEqual({ cmd: ['x', '--cwd=', 'y'] });
  }, 30_000);
});

test('flags that contradict or say nothing are refused', () => {
  expect(() => sourceOf({ image: 'a:1', repo: 'https://x/y' })).toThrow('give one');
  expect(() => sourceOf({ branch: 'dev' })).toThrow('go with --repo');
  expect(sourceOf({})).toBeUndefined();
  expect(() => parseEnv('A', 'env')).toThrow('not KEY=value');
});

describe('pt app deploy <folder>', () => {
  let root = '';
  beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'pt-app-test-')); });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  /** A folder of these files; `git` makes it a checkout. */
  const folder = (name: string, files: Record<string, string>, git = false): string => {
    const dir = join(root, name);
    for (const [f, text] of Object.entries(files)) { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), text); }
    if (git) Bun.spawnSync(['git', 'init', '-q'], { cwd: dir });
    return dir;
  };
  const sent = (): string[] => {
    const at = join(root, 'sent.tar.gz');
    require('node:fs').writeFileSync(at, uploaded!);
    return Bun.spawnSync(['tar', '-tzf', at]).stdout.toString().trim().split('\n').map((f) => f.replace(/^\.\//, '')).sort();
  };
  const APP = { Dockerfile: 'FROM nginx:1.27\nEXPOSE 8080/tcp\n', 'src/index.html': 'hi', '-rf': 'a name tar could take for an option', '.env': 'KEY=secret', '.env.example': 'KEY=' };

  test('the first deploy creates an app named after the folder, on the Dockerfile\'s port', async () => {
    const r = await pt('deploy', `${folder('My Shop', { ...APP, 'node_modules/x/index.js': '' })}/`, '--secret', 'KEY=v');
    expect(r.err).toContain('created my-shop');
    expect(r.code).toBe(0);
    expect(sent()).toEqual(['-rf', '.env.example', 'Dockerfile', 'src/index.html']);
    expect(r.err).toContain('left out .env');
    // The upload goes to object storage: the API key is not for it.
    expect(calls.find((c) => c.path === '/upload')!.body).toBeNull();
    expect(calls.at(-1)).toEqual({ method: 'POST', path: '/v1/apps', body: {
      slug: 'my-shop', port: 8080, source: { kind: 'source', context_s3_key: 'build-contexts/k.tar.gz' }, runtime_env: { KEY: { value: 'v', secret: true } } } });
  });

  test('in a git checkout, what .gitignore names is not sent', async () => {
    await pt('deploy', folder('repo', { ...APP, '.gitignore': 'dist\n', 'dist/big.js': 'x' }, true));
    expect(sent()).toEqual(['-rf', '.env.example', '.gitignore', 'Dockerfile', 'src/index.html']);
  });

  test('an app with that name is deployed again, unless it deploys from somewhere else', async () => {
    const dir = folder('again', APP);
    mine = [{ id: 'app_9', slug: 'again', url: 'https://again.apps.test/', source: { kind: 'source' } }];
    const r = await pt('deploy', dir);
    expect(calls.at(-1)).toEqual({ method: 'POST', path: '/v1/apps/app_9/deploy', body: { source: { kind: 'source', context_s3_key: 'build-contexts/k.tar.gz' } } });
    expect(r.err).toContain('https://again.apps.test/');
    mine = [{ id: 'app_9', slug: 'again', source: { kind: 'git' } }];
    calls = [];
    const no = await pt('deploy', dir);
    expect(no.code).not.toBe(0);
    expect(no.err).toContain('deploys from a repository');
    expect(calls.map((c) => c.method)).toEqual(['GET']);
    expect((await pt('deploy', dir, '--app', 'again')).code).toBe(0);
  });

  test('no Dockerfile, or no port, is said before anything is uploaded', async () => {
    expect((await pt('deploy', folder('bare', { 'a.txt': 'a' }))).err).toContain('there is no Dockerfile');
    expect((await pt('deploy', folder('portless', { Dockerfile: 'FROM nginx:1.27\n' }))).err).toContain('which port');
    expect(uploaded).toBeNull();
  });

  test('a folder is told from an app id; names and ports are read', () => {
    expect(['.', '..', './x', '../x', '/srv/x', 'a/b', 'C:\\x'].every(isFolder)).toBe(true);
    expect(['app_01ABC', 'shop'].some(isFolder)).toBe(false);
    expect(slugOf('/x/My App (2)')).toBe('my-app-2');
    expect(exposedPort('EXPOSE 80\nFROM x\nexpose 3000/tcp')).toBe(3000);
    expect(exposedPort('EXPOSE $PORT')).toBeUndefined();
  });
});
