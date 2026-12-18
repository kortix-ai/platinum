// pt runner create | run | finish | rm | ssh | caches, pt auth oidc and
// pt sandbox create --ttl: what each sends, what it prints, and bad values
// refused before any request. Driven against a local mock API.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exitStatus, parseCacheFlag, runnerCreateOptions } from '../src/commands/runner';
import { readTokenArg, trustBody } from '../src/commands/auth';
import { parseTtl } from '../src/util';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const SBX = 'sbx_run1';
const created = {
  id: SBX, state: 'running', host_id: 'h1', expires_at: '2026-12-03T23:00:00Z',
  runner: { size: '4vcpu', image: 'ubuntu-2404', expires_at: '2026-12-03T23:00:00Z', caches: [{ tag: 'npm', path: '/root/.npm', volume_id: 'vol_c', fork_volume_id: 'vol_f' }] },
};
const b64 = (s: string) => Buffer.from(s).toString('base64');
const frame = (event: string, data: unknown) => `event: ${event}\nid: 1\ndata: ${JSON.stringify(data)}\n\n`;

let server: ReturnType<typeof Bun.serve>;
const seen: Array<[string, string, unknown]> = [];
const auths: string[] = [];
const idemKeys: Array<string | null> = [];
let exitCode = 3;
// The finish answer, as the API sends it (runners/apiRunner.ts runnerFinish).
const finished = (success: boolean, outcome: 'promoting' | 'discarding', reason?: string) => ({
  id: SBX, success, deleted: true, finished_at: '2026-12-04T10:00:00Z',
  caches: [{ tag: 'npm', path: '/root/.npm', fork_volume_id: 'vol_f', outcome, ...(reason ? { reason } : {}) }],
});
let finishAnswer: { status: number; body: unknown } = { status: 200, body: finished(true, 'promoting') };
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      // The CLI only calls /v1/. A PTXP box's port forwarder probes every new
      // localhost listener with HEAD and GET / (User-Agent ptxp-link-probe);
      // logged, those landed in the --idempotency-key tests' request counts.
      if (!path.startsWith('/v1/')) return new Response(null, { status: 404 });
      const raw = req.method === 'GET' || req.method === 'DELETE' ? '' : await req.text();
      seen.push([req.method, path, raw ? JSON.parse(raw) : undefined]);
      auths.push(req.headers.get('authorization') ?? '');
      idemKeys.push(req.headers.get('idempotency-key'));
      if (path === '/v1/sandboxes' && req.method === 'POST') return Response.json(created);
      if (path === `/v1/sandboxes/${SBX}` && req.method === 'GET') return Response.json({ id: SBX, state: 'running' });
      if (path === `/v1/sandboxes/${SBX}` && req.method === 'PATCH') return Response.json({ id: SBX, state: 'running', expires_at: '2026-12-04T12:00:00.000Z' });
      if (path === `/v1/sandboxes/${SBX}/processes` && req.method === 'POST') return Response.json({ handle: 'p1', pid: 7 });
      if (path === `/v1/sandboxes/${SBX}/processes/p1/stream`) {
        return new Response(frame('stdout', { type: 'stdout', data: b64('built\n'), encoding: 'base64', offset: 6 })
          + frame('stderr', { type: 'stderr', data: b64('warn\n'), encoding: 'base64', offset: 5 })
          + frame('exit', { type: 'exit', exit_code: exitCode, stdout_offset: 6, stderr_offset: 5 }),
        { headers: { 'content-type': 'text/event-stream' } });
      }
      if (path === `/v1/sandboxes/${SBX}/processes/p1`) {
        return Response.json({ handle: 'p1', pid: 7, cmd: [], started_at: 1, running: false, exit_code: exitCode, exited_at: 2, pty: false, timed_out: false, stdout_len: 6, stderr_len: 5 });
      }
      if (path.endsWith('/runner/finish')) return Response.json(finishAnswer.body, { status: finishAnswer.status });
      if (path === '/v1/runners/caches') return Response.json({ caches: [{ tag: 'npm', size: 3 * 1024 * 1024, last_used: '2026-12-01', versions: 2 }] });
      if (path === '/v1/auth/oidc/exchange') return Response.json({ api_key: 'pt_live_minted', expires_at: '2026-12-03T22:00:00Z', org_id: 'org_1', scopes: ['sandboxes:write'] });
      if (path === '/v1/auth/oidc/trusts' && req.method === 'POST') return Response.json({ id: 'oit_1', ...JSON.parse(raw) });
      if (path === '/v1/auth/oidc/trusts') return Response.json({ trusts: [{ id: 'oit_1', issuer: 'https://gitlab.com', audience: 'pt', subject_pattern: 'project_path:acme/*', scopes: ['sandboxes:write'], ttl_seconds: 900 }] });
      if (path === '/v1/auth/oidc/trusts/oit_1' && req.method === 'DELETE') return Response.json({ ok: true, keys_revoked: 4 });
      return Response.json({});
    },
  });
});
afterAll(() => server?.stop(true));

async function pt(args: string[], env: Record<string, string | undefined> = {}) {
  // The API URL rides the environment: a trailing --api-url would land after `--` in `runner run`.
  const merged: Record<string, string | undefined> = { ...process.env, PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'table', ...env };
  for (const k of Object.keys(merged)) if (merged[k] === undefined) delete merged[k];
  const proc = Bun.spawn([process.execPath, MAIN, ...args], {
    stdin: new TextEncoder().encode(''), stdout: 'pipe', stderr: 'pipe', env: merged as Record<string, string>,
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}

describe('flag parsing', () => {
  test('parseTtl takes seconds and s/m/h/d durations within 1m..24h', () => {
    expect(parseTtl('3600')).toBe(3600);
    expect(parseTtl('90s')).toBe(90);
    expect(parseTtl('30m')).toBe(1800);
    expect(parseTtl('1h')).toBe(3600);
    expect(parseTtl('1d')).toBe(86_400);
    expect(() => parseTtl('59')).toThrow(/between 1m and 24h/);
    expect(() => parseTtl('2d')).toThrow(/between 1m and 24h/);
    expect(() => parseTtl('soon')).toThrow(/duration/);
  });

  test('parseCacheFlag: tag:/path[:size_gb], with the API\'s tag rule and size_gb range', () => {
    expect(parseCacheFlag('npm:/root/.npm')).toEqual({ tag: 'npm', path: '/root/.npm' });
    expect(parseCacheFlag('npm:/root/.npm:20')).toEqual({ tag: 'npm', path: '/root/.npm', size_gb: 20 });
    expect(parseCacheFlag('node-20.x:/cache')).toEqual({ tag: 'node-20.x', path: '/cache' });
    // A colon is not a tag character (API CACHE_TAG_RE), so this can never be a cache: refused here.
    expect(() => parseCacheFlag('node:20:/cache')).toThrow(/cache tag/);
    expect(() => parseCacheFlag('npm')).toThrow(/tag:\/path/);
    expect(() => parseCacheFlag(':/x')).toThrow(/tag:\/path/);
    expect(() => parseCacheFlag('npm:/x:0')).toThrow(/1 to 1000/);
    expect(() => parseCacheFlag('npm:/x:1001')).toThrow(/1 to 1000/);
  });

  test('runnerCreateOptions validates size and image and gathers the rest', () => {
    expect(runnerCreateOptions({ size: '2vcpu', env: ['A=1,B=2', 'C=3'], cache: 'npm:/n' }, 'fr-par')).toEqual({
      size: '2vcpu', caches: [{ tag: 'npm', path: '/n' }], region: 'fr-par', env: { A: '1', B: '2', C: '3' },
    });
    expect(() => runnerCreateOptions({ size: '3vcpu' })).toThrow(/--size must be one of/);
    expect(() => runnerCreateOptions({ size: '2vcpu', image: 'alpine' })).toThrow(/--image must be one of/);
  });

  test('exitStatus: the code, 128+signal, 1 for anything else', () => {
    expect(exitStatus({ exit_code: 0 })).toBe(0);
    expect(exitStatus({ exit_code: 2 })).toBe(2);
    expect(exitStatus({ exit_code: 143, signal: 15 })).toBe(143);
    expect(exitStatus({ exit_code: -1 })).toBe(1);
    expect(exitStatus({ exit_code: -1, timed_out: true })).toBe(124);
  });

  test('readTokenArg: literal, @file, $ENV / env:NAME, stdin', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pt-oidc-'));
    try {
      writeFileSync(join(dir, 'jwt'), 'eyJ.file\n');
      expect(readTokenArg('eyJ.lit')).toBe('eyJ.lit');
      expect(readTokenArg(`@${join(dir, 'jwt')}`)).toBe('eyJ.file');
      expect(readTokenArg('$CI_JOB_JWT_V2', { CI_JOB_JWT_V2: 'eyJ.env' })).toBe('eyJ.env');
      expect(readTokenArg('env:BUILDKITE_OIDC', { BUILDKITE_OIDC: ' eyJ.bk ' })).toBe('eyJ.bk');
      expect(readTokenArg('-', {}, () => 'eyJ.stdin\n')).toBe('eyJ.stdin');
      expect(() => readTokenArg('$MISSING', {})).toThrow(/MISSING is not set/);
      expect(() => readTokenArg('  ')).toThrow(/empty/);
    } finally { rmSync(dir, { recursive: true }); }
  });

  test('trustBody requires issuer, audience, subject and a scope', () => {
    expect(trustBody({ issuer: 'https://gitlab.com', audience: 'pt', subject: 'project_path:acme/*', scope: ['sandboxes:write,sandboxes:read'], claim: 'ref=main', ttl: '15m' })).toEqual({
      issuer: 'https://gitlab.com', audience: 'pt', subject_pattern: 'project_path:acme/*',
      scopes: ['sandboxes:write', 'sandboxes:read'], claims: { ref: 'main' }, ttl_seconds: 900,
    });
    expect(() => trustBody({ audience: 'pt', subject: 'x', scope: 's' })).toThrow(/--issuer is required/);
    expect(() => trustBody({ issuer: 'i', audience: 'pt', subject: 'x' })).toThrow(/--scope is required/);
  });
});

describe('pt runner', () => {
  test('create sends the runner block and prints the id; --json prints the answer', async () => {
    seen.length = 0;
    const r = await pt(['runner', 'create', '--size', '4vcpu', '--cache', 'npm:/root/.npm:20', '--ttl', '30m', '--name', 'ci-1', '--no-wait']);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe(SBX);
    expect(r.err).toContain('4vcpu ubuntu-2404');
    expect(seen[0]).toEqual(['POST', '/v1/sandboxes', {
      runner: { size: '4vcpu', caches: [{ tag: 'npm', path: '/root/.npm', size_gb: 20 }], ttl_seconds: 1800 }, name: 'ci-1',
    }]);
    const j = await pt(['runner', 'create', '--size', '2vcpu', '--json', '--no-wait']);
    expect(JSON.parse(j.out)).toEqual({ id: SBX, state: 'running', expires_at: created.expires_at, runner: created.runner, replayed: false });
    const bad = await pt(['runner', 'create', '--size', '64vcpu']);
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain('--size must be one of');
    expect(seen).toHaveLength(2);
  });

  test('run streams stdout and stderr and exits with the command status', async () => {
    seen.length = 0;
    exitCode = 3;
    const r = await pt(['runner', 'run', SBX, '--', 'make', 'test', 'A=b c']);
    expect(r.out).toBe('built\n');
    expect(r.err).toContain('warn\n');
    expect(r.code).toBe(3);
    const start = seen.find(([m, p]) => m === 'POST' && p.endsWith('/processes'));
    expect(start?.[2]).toEqual({ cmd: "make test 'A=b c'" });
    exitCode = 0;
    expect((await pt(['runner', 'run', SBX, 'true'])).code).toBe(0);
    // A global flag typed first is hoisted to before `--`, not into the command.
    seen.length = 0;
    const lead = await pt(['--api-url', `http://127.0.0.1:${server.port}`, 'runner', 'run', SBX, '--', 'echo', 'hi'], { PLATINUM_API_URL: 'http://127.0.0.1:9' });
    expect(lead.code).toBe(0);
    expect(seen.find(([m, p]) => m === 'POST' && p.endsWith('/processes'))?.[2]).toEqual({ cmd: 'echo hi' });
  });

  test('finish needs exactly one of --success / --failure; rm deletes', async () => {
    seen.length = 0;
    expect((await pt(['runner', 'finish', SBX, '--success'])).code).toBe(0);
    expect((await pt(['runner', 'finish', SBX, '--failure'])).code).toBe(0);
    const both = await pt(['runner', 'finish', SBX, '--success', '--failure']);
    expect(both.err).toContain('exactly one of --success or --failure');
    expect((await pt(['runner', 'finish', SBX])).code).not.toBe(0);
    expect((await pt(['runner', 'rm', SBX])).code).toBe(0);
    expect(seen).toEqual([
      ['POST', `/v1/sandboxes/${SBX}/runner/finish`, { success: true }],
      ['POST', `/v1/sandboxes/${SBX}/runner/finish`, { success: false }],
      ['DELETE', `/v1/sandboxes/${SBX}`, undefined],
    ]);
  });

  test('caches ls renders sizes; caches rm encodes the tag', async () => {
    seen.length = 0;
    const ls = await pt(['runner', 'caches', 'ls']);
    expect(ls.out).toContain('npm');
    expect(ls.out).toContain('3.0 MiB');
    expect((await pt(['runner', 'caches', 'rm', 'node-20.x'])).code).toBe(0);
    expect(seen[1]).toEqual(['DELETE', '/v1/runners/caches/node-20.x', undefined]);
    for (const tag of ['a/b', 'node:20']) {
      const bad = await pt(['runner', 'caches', 'rm', tag]);
      expect(bad.code).not.toBe(0);
      expect(bad.err).toContain('cache tag');
    }
    expect(seen).toHaveLength(2);
  });

  test('finish --success reports a cache the API discarded as discarded, with its reason', async () => {
    finishAnswer = { status: 200, body: finished(true, 'discarding', "the caches' clean stop failed (200, exit 1)") };
    try {
      const r = await pt(['runner', 'finish', SBX, '--success']);
      expect(r.code).toBe(0);
      expect(r.err).not.toContain('cache writes kept');
      expect(r.err).toContain('npm');
      expect(r.err).toContain('discarded');
      expect(r.err).toContain("clean stop failed");
      finishAnswer = { status: 200, body: finished(true, 'promoting') };
      const ok = await pt(['runner', 'finish', SBX, '--success']);
      expect(ok.err).toContain('npm');
      expect(ok.err).toContain('kept');
    } finally { finishAnswer = { status: 200, body: finished(true, 'promoting') }; }
  });

  test('finish whose delete failed shows the verdict and exits non-zero', async () => {
    finishAnswer = {
      status: 502,
      body: { ...finished(true, 'promoting'), deleted: false, code: 'delete_failed', error: 'the VM could not be deleted (503 unavailable): x; its ttl still deletes it' },
    };
    try {
      const r = await pt(['runner', 'finish', SBX, '--success']);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain('npm');
      expect(r.err).toContain('kept');
      expect(r.err).toContain('not deleted');
      const j = await pt(['runner', 'finish', SBX, '--success', '-o', 'json']);
      expect(JSON.parse(j.out).code).toBe('delete_failed');
      expect(j.code).not.toBe(0);
    } finally { finishAnswer = { status: 200, body: finished(true, 'promoting') }; }
  });

  test('create --idempotency-key sends the header', async () => {
    seen.length = 0; idemKeys.length = 0;
    const r = await pt(['runner', 'create', '--size', '2vcpu', '--idempotency-key', 'job-77-attempt-1', '--no-wait']);
    expect(r.code).toBe(0);
    expect(idemKeys[0]).toBe('job-77-attempt-1');
    const bad = await pt(['runner', 'create', '--size', '2vcpu', '--cache', 'node:20:/c', '--no-wait']);
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain('cache tag');
    expect(seen).toHaveLength(1);
  });

  test('--idempotency-key is checked as the API reads it: trimmed, then 8-255', async () => {
    seen.length = 0; idemKeys.length = 0;
    // The API trims the header (sandboxCreate's idempotency-key read) before its 8-255 check:
    // "abcdefg " is 7 there and would be answered 400 idempotency_key_invalid.
    const bad = await pt(['runner', 'create', '--size', '2vcpu', '--idempotency-key', 'abcdefg ', '--no-wait']);
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain('8-255');
    expect(seen).toHaveLength(0);
    const ok = await pt(['runner', 'create', '--size', '2vcpu', '--idempotency-key', ' job-77-attempt-2 ', '--no-wait']);
    expect(ok.code).toBe(0);
    expect(idemKeys[0]).toBe('job-77-attempt-2');
  });
});

test('pt sandbox ttl sets a new lifetime from now (PATCH ttl_seconds) and prints the deadline', async () => {
  seen.length = 0;
  const r = await pt(['sandbox', 'ttl', SBX, '2h']);
  expect(r.code).toBe(0);
  expect(seen[0]).toEqual(['PATCH', `/v1/sandboxes/${SBX}`, { ttl_seconds: 7200 }]);
  expect(r.err + r.out).toContain('2026-12-04T12:00:00.000Z');
  const bad = await pt(['sandbox', 'ttl', SBX, '30s']);
  expect(bad.code).not.toBe(0);
  expect(seen).toHaveLength(1);
});

describe('pt auth oidc', () => {
  test('exchange stores the minted key for the profile, sending no key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pt-cfg-'));
    try {
      seen.length = 0; auths.length = 0;
      const r = await pt(['auth', 'oidc', 'exchange', '--token', '$JOB_JWT'], { XDG_CONFIG_HOME: dir, PLATINUM_API_KEY: undefined, PT_TOKEN: undefined, JOB_JWT: 'eyJ.job' });
      expect(r.code).toBe(0);
      expect(seen[0]).toEqual(['POST', '/v1/auth/oidc/exchange', { token: 'eyJ.job' }]);
      expect(auths[0]).toBe('');
      expect(readFileSync(join(dir, 'platinum', 'credentials'), 'utf8')).toContain('default = pt_live_minted');
      const printed = await pt(['auth', 'oidc', 'exchange', '--token', 'eyJ.x', '--print-key'], { XDG_CONFIG_HOME: dir });
      expect(printed.out.trim()).toBe('pt_live_minted');
      const none = await pt(['auth', 'oidc', 'exchange'], { XDG_CONFIG_HOME: dir });
      expect(none.code).not.toBe(0);
      expect(none.err).toContain('--token');
    } finally { rmSync(dir, { recursive: true }); }
  });

  test('trusts create, ls, rm', async () => {
    seen.length = 0;
    const c = await pt(['auth', 'oidc', 'trusts', 'create', '--issuer', 'https://gitlab.com', '--audience', 'pt', '--subject', 'project_path:acme/*', '--scope', 'sandboxes:write', '--ttl', '15m']);
    expect(c.code).toBe(0);
    expect(seen[0]).toEqual(['POST', '/v1/auth/oidc/trusts', { issuer: 'https://gitlab.com', audience: 'pt', subject_pattern: 'project_path:acme/*', scopes: ['sandboxes:write'], ttl_seconds: 900 }]);
    expect((await pt(['auth', 'oidc', 'trusts', 'ls'])).out).toContain('oit_1');
    const rm = await pt(['auth', 'oidc', 'trusts', 'rm', 'oit_1']);
    expect(rm.code).toBe(0);
    expect(rm.err).toContain('4 keys it minted revoked');
    expect(seen[2]).toEqual(['DELETE', '/v1/auth/oidc/trusts/oit_1', undefined]);
  });

  test('exchange --org-id picks the organization; trusts create --name names the trust', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pt-cfg-'));
    try {
      seen.length = 0;
      const r = await pt(['auth', 'oidc', 'exchange', '--token', 'eyJ.x', '--org-id', 'org_2', '--print-key'], { XDG_CONFIG_HOME: dir });
      expect(r.code).toBe(0);
      expect(seen[0]).toEqual(['POST', '/v1/auth/oidc/exchange', { token: 'eyJ.x', org_id: 'org_2' }]);
    } finally { rmSync(dir, { recursive: true }); }
    expect(trustBody({ name: 'gitlab main', issuer: 'https://gitlab.com', audience: 'pt', subject: 's', scope: 'sandboxes:read' }))
      .toMatchObject({ name: 'gitlab main' });
  });
});

test('pt sandbox create --ttl sends ttl_seconds', async () => {
  seen.length = 0;
  const r = await pt(['sandbox', 'create', '-t', 'pt-base', '--ttl', '2h', '--no-wait', '-q']);
  expect(r.code).toBe(0);
  expect(seen.find(([m, p]) => m === 'POST' && p === '/v1/sandboxes')?.[2]).toMatchObject({ template: 'pt-base', ttl_seconds: 7200 });
});
