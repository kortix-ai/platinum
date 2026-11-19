// Offline tests: every request goes to the in-memory API in fake-api.ts.
import { describe, expect, test } from 'bun:test';
import { SandboxError } from '@mastra/core/workspace';
import { PlatinumSandbox } from '../src/index.js';
import type { PlatinumSandboxOptions } from '../src/index.js';
import { FakePlatinumApi } from './fake-api.js';

function setup(options: PlatinumSandboxOptions = {}) {
  const api = new FakePlatinumApi();
  const sandbox = new PlatinumSandbox({ client: api.client(), ...options });
  return { api, sandbox };
}

describe('start', () => {
  test('creates a sandbox from the options and prepares the working directory', async () => {
    const { api, sandbox } = setup({
      id: 'unit', cpu: 1, ramMb: 1024, region: 'eu-west', env: { MODE: 'test' }, secrets: ['search-api'],
      autoStopMinutes: 15, metadata: { team: 'agents' },
    });
    expect(await sandbox._start()).toEqual({ outcome: 'created' });
    expect(sandbox.status).toBe('running');
    const [sbx] = api.live();
    expect(sandbox.sandboxId).toBe(sbx!.id);
    expect(sbx!.name).toBe('mastra-unit');
    expect(sbx!.createBody).toMatchObject({
      name: 'mastra-unit', template: 'pt-base', cpu: 1, ram_mb: 1024, region: 'eu-west', env: { MODE: 'test' },
      secrets: ['search-api'], auto_stop_minutes: 15, metadata: { team: 'agents', 'mastra-sandbox-id': 'unit' },
    });
    expect(sbx!.dirs.has('/workspace')).toBe(true);
    expect(sandbox.workingDirectory).toBe('/workspace');
    // Concurrent starts share one attempt; a running sandbox answers `connected`.
    expect(await sandbox._start()).toEqual({ outcome: 'connected' });
    expect(api.count('POST', /^\/v1\/sandboxes$/)).toBe(1);
  });

  test('adopts the active sandbox that already carries the name, and refreshes its env', async () => {
    const api = new FakePlatinumApi();
    const first = new PlatinumSandbox({ client: api.client(), id: 'shared' });
    await first._start();
    const second = new PlatinumSandbox({ client: api.client(), id: 'shared', env: { TOKEN: 'rotated' } });
    expect(await second._start()).toEqual({ outcome: 'connected' });
    expect(second.sandboxId).toBe(first.sandboxId!);
    expect(api.live()).toHaveLength(1);
    expect(api.live()[0]!.env).toEqual({ TOKEN: 'rotated' });
  });

  test('reattaches by sandboxId, starting a stopped sandbox', async () => {
    const api = new FakePlatinumApi();
    const first = new PlatinumSandbox({ client: api.client() });
    await first._start();
    await first._stop();
    expect(api.live()[0]!.state).toBe('stopped');
    const again = new PlatinumSandbox({ client: api.client(), sandboxId: first.sandboxId! });
    expect(await again._start()).toEqual({ outcome: 'connected' });
    expect(again.sandboxId).toBe(first.sandboxId!);
    expect(again.lastRestore).toBe('memory');
    expect(api.live()[0]!.state).toBe('running');
  });

  test("a gone sandboxId fails with reattach: 'required' and is replaced by default", async () => {
    const strict = setup({ sandboxId: 'sbx_missing', reattach: 'required' });
    const failure = await strict.sandbox._start().catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(SandboxError);
    expect((failure as SandboxError).code).toBe('SANDBOX_REATTACH_FAILED');
    expect(strict.api.live()).toHaveLength(0);

    const lenient = setup({ sandboxId: 'sbx_missing' });
    expect(await lenient.sandbox._start()).toEqual({ outcome: 'created' });
    expect(lenient.api.live()).toHaveLength(1);
  });

  test('a create whose wait for running fails deletes the sandbox it made', async () => {
    const { api, sandbox } = setup({ timeouts: { startMs: 300 } });
    api.createWaitFails = true;
    await expect(sandbox._start()).rejects.toThrow(/timeout waiting for running/);
    expect(api.live()).toHaveLength(0);
    expect(sandbox.status).toBe('error');
  });
});

describe('executeCommand', () => {
  test('a short timeout is one POST /exec, in the working directory, with exit code and both streams', async () => {
    const { api, sandbox } = setup();
    const r = await sandbox.executeCommand('both out err', [], { timeout: 10_000 });
    expect(r).toMatchObject({ success: true, exitCode: 0, stdout: 'out\n', stderr: 'err\n', command: 'both out err' });
    expect(api.count('POST', /\/exec$/)).toBe(1);
    expect(api.count('POST', /\/processes$/)).toBe(0);
    expect((await sandbox.executeCommand('pwd', [], { timeout: 10_000 })).stdout).toBe('/workspace\n');
    expect((await sandbox.executeCommand('pwd', [], { timeout: 10_000, cwd: '/tmp' })).stdout).toBe('/tmp\n');
    const failed = await sandbox.executeCommand('exit 3', [], { timeout: 10_000 });
    expect(failed).toMatchObject({ success: false, exitCode: 3 });
    const missing = await sandbox.executeCommand('nonexistent-tool', [], { timeout: 10_000 });
    expect(missing.exitCode).toBe(127);
    expect(missing.stderr).toContain('command not found');
  });

  test('args are shell-quoted and env layers create-time, setEnv and per-call values', async () => {
    const { api, sandbox } = setup({ env: { BASE: 'from-create' } });
    // The fake does not run a shell; the live suite checks bash's reading of the quoting.
    const r = await sandbox.executeCommand('echo', ['two words', "it's"], { timeout: 10_000 });
    expect(r.command).toBe(`echo 'two words' 'it'\\''s'`);
    const sent = api.calls.filter((c) => c.path.endsWith('/exec')).at(-1)!.body as { cmd: string[] };
    expect(sent.cmd.at(-1)).toBe(r.command!);
    expect(r.args).toEqual(['two words', "it's"]);
    sandbox.setEnv((env) => ({ ...env, OVERLAY: 'from-setEnv', BOTH: 'overlay' }));
    expect((await sandbox.executeCommand('printenv OVERLAY', [], { timeout: 10_000 })).stdout).toBe('from-setEnv\n');
    expect((await sandbox.executeCommand('printenv BOTH', [], { timeout: 10_000, env: { BOTH: 'call' } })).stdout).toBe('call\n');
    expect((await sandbox.executeCommand('printenv BASE', [], { timeout: 10_000 })).stdout).toBe('from-create\n');
    // Create-time env lives on the sandbox, not on every command line.
    const lastExec = api.calls.filter((c) => c.path.endsWith('/exec')).at(-1)!.body as { cmd: string[] };
    expect(lastExec.cmd.join(' ')).not.toContain('from-create');
    await expect(sandbox.executeCommand('true', [], { timeout: 10_000, env: { 'BAD-KEY': 'x' } })).rejects.toThrow(/invalid environment variable name/);
  });

  test('a command past its timeout reports timedOut with exit code 124 and the output so far', async () => {
    const { api, sandbox } = setup();
    api.run = (ctx) => (ctx.command === 'slow' ? { stdout: 'before\n', durationMs: 5_000 } : { exit_code: 0 });
    const r = await sandbox.executeCommand('slow', [], { timeout: 1_000 });
    expect(r).toMatchObject({ success: false, exitCode: 124, timedOut: true, killed: true, stdout: 'before\n' });
    expect(r.stderr).toContain('Command timed out after 1000ms');
  });

  test('a long timeout runs as a managed process and streams its output', async () => {
    const { api, sandbox } = setup();
    const chunks: string[] = [];
    const r = await sandbox.executeCommand('both hello oops', [], { onStdout: (d) => chunks.push(d) });
    expect(r).toMatchObject({ success: true, exitCode: 0, stdout: 'hello\n', stderr: 'oops\n' });
    expect(chunks.join('')).toBe('hello\n');
    expect(api.count('POST', /\/processes$/)).toBe(1);
    expect(api.count('POST', /\/exec$/)).toBe(0);
    const start = api.calls.find((c) => c.path.endsWith('/processes') && c.method === 'POST')!.body as { cwd: string; timeout_ms: number };
    expect(start).toMatchObject({ cwd: '/workspace', timeout_ms: 300_000 });
    // The finished command is released: it does not linger in the process list.
    expect(await sandbox.processes.list()).toEqual([]);
  });

  test('a managed command past its timeout is killed by the guest and reports timedOut', async () => {
    const { sandbox } = setup({ timeouts: { execSyncMaxMs: 100 } });
    const r = await sandbox.executeCommand('sleep 5', [], { timeout: 200 });
    expect(r).toMatchObject({ success: false, exitCode: 124, timedOut: true });
    expect(r.stderr).toContain('timed out after 200ms');
  });

  test('retention keeps the newest bytes and says how much it dropped', async () => {
    const { api, sandbox } = setup();
    api.run = () => ({ stdout: 'x'.repeat(100) + 'TAIL' });
    const r = await sandbox.executeCommand('big', [], { timeout: 10_000, maxRetainedBytes: 4 });
    expect(r).toMatchObject({ stdout: 'TAIL', stdoutTruncated: true, stdoutDroppedBytes: 100 });
  });

  test('an already aborted signal runs nothing and resolves with a failed result', async () => {
    const { api, sandbox } = setup();
    const ctl = new AbortController();
    ctl.abort();
    const r = await sandbox.executeCommand('echo hi', [], { timeout: 10_000, abortSignal: ctl.signal });
    expect(r).toMatchObject({ success: false, exitCode: -1, command: 'echo hi' });
    expect(api.count('POST', /\/exec$/)).toBe(0);
    expect(api.count('POST', /\/processes$/)).toBe(0);
  });

  test('a short timeout with streaming callbacks or an abort signal runs as a managed process', async () => {
    const { api, sandbox } = setup();
    const chunks: string[] = [];
    const r = await sandbox.executeCommand('echo streamed', [], { timeout: 10_000, onStdout: (d) => chunks.push(d) });
    expect(r).toMatchObject({ success: true, stdout: 'streamed\n' });
    expect(chunks.join('')).toBe('streamed\n');
    await sandbox.executeCommand('echo watched', [], { timeout: 10_000, abortSignal: new AbortController().signal });
    expect(api.count('POST', /\/processes$/)).toBe(2);
    expect(api.count('POST', /\/exec$/)).toBe(0);
  });

  test('an abort while the command runs kills it and resolves with the output so far', async () => {
    const { api, sandbox } = setup();
    const ctl = new AbortController();
    const r = await sandbox.executeCommand('serve', [], { timeout: 10_000, abortSignal: ctl.signal, onStdout: () => ctl.abort() });
    expect(r).toMatchObject({ success: false, killed: true, stdout: 'listening\n' });
    expect(api.live()[0]!.procs.size === 0 || [...api.live()[0]!.procs.values()].every((p) => !p.running)).toBe(true);
  });
});

describe('recovery', () => {
  test('a sandbox auto-stopped behind our back is started and the command runs once', async () => {
    const { api, sandbox } = setup();
    await sandbox._start();
    api.live()[0]!.state = 'stopped';
    const r = await sandbox.executeCommand('echo back', [], { timeout: 10_000 });
    expect(r.stdout).toBe('back\n');
    expect(api.count('POST', /\/start$/)).toBe(1);
    expect(api.live()).toHaveLength(1);
  });

  test('concurrent commands on an auto-stopped sandbox share one start', async () => {
    const { api, sandbox } = setup();
    await sandbox._start();
    api.live()[0]!.state = 'stopped';
    const results = await Promise.all([1, 2, 3].map((i) => sandbox.executeCommand(`echo ${i}`, [], { timeout: 10_000 })));
    expect(results.map((r) => r.stdout)).toEqual(['1\n', '2\n', '3\n']);
    expect(api.count('POST', /\/start$/)).toBe(1);
  });

  test('a sandbox deleted behind our back is replaced', async () => {
    const { api, sandbox } = setup();
    await sandbox._start();
    const before = sandbox.sandboxId;
    api.live()[0]!.state = 'deleted';
    const r = await sandbox.executeCommand('echo new', [], { timeout: 10_000 });
    expect(r.stdout).toBe('new\n');
    expect(sandbox.sandboxId).not.toBe(before!);
    expect(api.live()).toHaveLength(1);
  });
});

describe('lifecycle', () => {
  test('stop keeps the sandbox (memory, processes, disk) and the next command resumes it', async () => {
    const { api, sandbox } = setup();
    await sandbox._start();
    const id = sandbox.sandboxId;
    await sandbox._stop();
    expect(sandbox.status).toBe('stopped');
    expect(api.live()[0]!.state).toBe('stopped');
    expect(sandbox.lastStopMemorySaved).toBe(true);
    expect((await sandbox.executeCommand('echo resumed', [], { timeout: 10_000 })).stdout).toBe('resumed\n');
    expect(sandbox.sandboxId).toBe(id!);
    expect(sandbox.status).toBe('running');
  });

  test('pauseOnStop: false deletes on stop, and the next start creates a fresh sandbox', async () => {
    const { api, sandbox } = setup({ pauseOnStop: false });
    await sandbox._start();
    const id = sandbox.sandboxId;
    await sandbox._stop();
    expect(api.live()).toHaveLength(0);
    expect(await sandbox._start()).toEqual({ outcome: 'created' });
    expect(sandbox.sandboxId).not.toBe(id!);
  });

  test('destroy deletes the sandbox', async () => {
    const { api, sandbox } = setup();
    await sandbox._start();
    await sandbox._destroy();
    expect(sandbox.status).toBe('destroyed');
    expect(api.live()).toHaveLength(0);
    expect(() => sandbox.platinum).toThrow();
  });

  test('snapshot takes a disk snapshot and restoreSnapshot rolls the disk back', async () => {
    const { api, sandbox } = setup();
    expect(sandbox.supportsCheckpoints).toBe(false);
    await sandbox.filesystem.writeFile('state.txt', 'v1');
    await sandbox.snapshot();
    expect(sandbox.lastSnapshotId).toMatch(/^snap_/);
    expect(api.live()[0]!.snapshots).toHaveLength(1);
    await sandbox.filesystem.writeFile('state.txt', 'v2');
    await sandbox.restoreSnapshot();
    expect(await sandbox.filesystem.readFile('state.txt', { encoding: 'utf-8' })).toBe('v1');
  });

  test('getInfo reports the sandbox and its resources', async () => {
    const { sandbox } = setup({ cpu: 2, ramMb: 2048 });
    await sandbox._start();
    const info = await sandbox.getInfo();
    expect(info).toMatchObject({
      provider: 'platinum', name: 'PlatinumSandbox', status: 'running',
      resources: { cpuCores: 2, memoryMB: 2048, diskMB: 2048 },
      metadata: { sandboxId: sandbox.sandboxId, state: 'running', region: 'eu-west', workingDirectory: '/workspace' },
    });
  });

  test('clone inherits the configuration with per-instance overrides', () => {
    const { sandbox } = setup({ id: 'parent', cpu: 4, template: 'my-tpl' });
    const child = sandbox.clone({ id: 'child', idleTimeoutMinutes: 5, workingDirectory: '/srv' });
    expect(child.id).toBe('child');
    expect(child.workingDirectory).toBe('/srv');
    expect(child.getInstructions()).toContain('"my-tpl" template');
  });
});

describe('instructions and networking', () => {
  test('image boots an inline image instead of a template, and excludes template', async () => {
    const { api, sandbox } = setup({ id: 'img', image: { base_image: 'node:22-bookworm-slim' } });
    await sandbox._start();
    const body = api.live()[0]!.createBody;
    expect(body).toMatchObject({ image: { base_image: 'node:22-bookworm-slim' } });
    expect(body).not.toHaveProperty('template');
    expect(sandbox.getInstructions()).toContain('"node:22-bookworm-slim" image');
    expect(() => new PlatinumSandbox({ template: 'pt-base', image: { base_image: 'node:22' } })).toThrow(/either `template` or `image`/);
  });

  test('default instructions describe pt-base; overrides replace or extend them', () => {
    const text = setup().sandbox.getInstructions();
    expect(text).toContain('Debian 13');
    expect(text).toContain('Python 3.12');
    expect(text).toContain('apt-get');
    expect(text).toContain('git, Node.js and curl are not installed');
    expect(text).toContain('/workspace');
    expect(setup({ instructions: 'custom' }).sandbox.getInstructions()).toBe('custom');
    expect(setup({ instructions: ({ defaultInstructions }) => `${defaultInstructions} Extra.` }).sandbox.getInstructions()).toEndWith(' Extra.');
    expect(setup({ allowInternetAccess: false }).sandbox.getInstructions()).toContain('internet access is disabled');
  });

  test('getPortUrl publishes the port (tokened unless publicPorts)', async () => {
    const { sandbox } = setup();
    expect(await sandbox.networking.getPortUrl(3000)).toBeNull();
    await sandbox._start();
    expect(await sandbox.networking.getPortUrl(3000)).toContain('?t=tok');
    const pub = setup({ publicPorts: true });
    await pub.sandbox._start();
    expect(await pub.sandbox.networking.getPortUrl(8080)).not.toContain('?t=');
  });

  test('writeFiles uploads each file and applies an explicit mode', async () => {
    const { api, sandbox } = setup();
    await sandbox.writeFiles([{ path: '/app/run.sh', content: 'echo hi', mode: 0o755 }, { path: 'data.bin', content: Buffer.from([1, 2, 3]) }]);
    const puts = api.calls.filter((c) => c.method === 'PUT');
    expect(puts.map((c) => [c.query.get('path'), c.query.get('mode')])).toEqual([['/app/run.sh', '0755'], ['/workspace/data.bin', null]]);
    expect([...api.live()[0]!.files.get('/workspace/data.bin')!]).toEqual([1, 2, 3]);
    await expect(sandbox.writeFiles([{ path: '/x', content: '', mode: 0o4755 }])).rejects.toThrow();
  });
});
