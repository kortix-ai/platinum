import { describe, expect, test } from 'bun:test';
import { PlatinumProcessHandle, PlatinumSandbox } from '../src/index.js';
import { displayCommand, runArgv } from '../src/shell.js';
import { FakePlatinumApi } from './fake-api.js';

function setup() {
  const api = new FakePlatinumApi();
  const sandbox = new PlatinumSandbox({ client: api.client() });
  return { api, sandbox };
}

const until = async (cond: () => boolean, ms = 2_000) => {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('condition not met');
    await new Promise((r) => setTimeout(r, 5));
  }
};

describe('PlatinumProcessManager', () => {
  test('spawn, read output, list, kill', async () => {
    const { api, sandbox } = setup();
    const seen: string[] = [];
    const handle = await sandbox.processes.spawn('serve', { env: { PORT: '3000' }, onStdout: (d) => seen.push(d) });
    expect(handle).toBeInstanceOf(PlatinumProcessHandle);
    expect(handle.pid).toMatch(/^p_/);
    expect(handle.command).toBe('serve');
    const start = api.calls.find((c) => c.method === 'POST' && c.path.endsWith('/processes'))!.body as { cmd: string[]; cwd: string; env: Record<string, string> };
    expect(start).toMatchObject({ cwd: '/workspace', env: { PORT: '3000' } });
    expect(displayCommand(start.cmd)).toBe('serve');
    await until(() => handle.stdout === 'listening\n');
    expect(seen).toEqual(['listening\n']);
    expect(handle.exitCode).toBeUndefined();
    expect(await sandbox.processes.list()).toEqual([{ pid: handle.pid, command: 'serve', running: true }]);
    expect(await sandbox.processes.get(handle.pid, { release: false })).toBe(handle);
    expect(await sandbox.processes.kill(handle.pid)).toBe(true);
    expect(handle.exitCode).toBe(137);
    const result = await handle.wait();
    expect(result).toMatchObject({ success: false, exitCode: 137, killed: true, stdout: 'listening\n' });
    expect(await handle.kill()).toBe(false);
  });

  test('the setEnv overlay reaches spawned processes; stdin pipes and closes', async () => {
    const { api, sandbox } = setup();
    sandbox.setEnv(() => ({ TOKEN: 'abc' }));
    const cat = await sandbox.processes.spawn('cat');
    const start = api.calls.find((c) => c.method === 'POST' && c.path.endsWith('/processes'))!.body as { env: Record<string, string>; cmd: string[] };
    expect(start.env).toEqual({ TOKEN: 'abc' });
    expect(start.cmd).toEqual(runArgv('cat', { nullStdin: false }));
    await cat.sendStdin('ping\n');
    await until(() => cat.stdout === 'ping\n');
    await cat.closeStdin();
    expect(await cat.wait()).toMatchObject({ success: true, exitCode: 0, stdout: 'ping\n' });
    await expect(cat.sendStdin('late')).rejects.toThrow(/already exited/);
  });

  test('stdin to a process that exited before this handle saw it fails as an exit, not a bare 502', async () => {
    const { sandbox } = setup();
    const done = await sandbox.processes.spawn('exit 3');
    await done.wait();
    // A second handle on the same process whose stream has not delivered the exit yet.
    const proc = await sandbox.platinum.process.get(done.pid);
    proc.stream = async function* (opts?: { signal?: AbortSignal }) {
      await new Promise((resolve) => opts?.signal?.addEventListener('abort', resolve, { once: true }));
    } as typeof proc.stream;
    const late = new PlatinumProcessHandle(proc, {});
    await expect(late.sendStdin('data')).rejects.toThrow(/has already exited with code 3/);
    late.detach('test done');
  });

  test("stdinMode 'ignore' closes stdin; a timeout is enforced by the guest", async () => {
    const { api, sandbox } = setup();
    const h = await sandbox.processes.spawn('sleep 5', { stdinMode: 'ignore', timeout: 100 });
    const start = api.calls.find((c) => c.method === 'POST' && c.path.endsWith('/processes'))!.body as { cmd: string[]; timeout_ms: number };
    expect(start.timeout_ms).toBe(100);
    expect(start.cmd).toEqual(runArgv('sleep 5', { nullStdin: true }));
    await expect(h.sendStdin('x')).rejects.toThrow(/not started with stdin/);
    expect(await h.wait()).toMatchObject({ exitCode: 124, timedOut: true, killed: true });
  });

  test('get() reattaches to a process this manager did not start, replaying its output', async () => {
    const { api } = setup();
    const starter = new PlatinumSandbox({ client: api.client(), id: 'shared' });
    const first = await starter.processes.spawn('serve');
    await until(() => first.stdout !== '');
    // Another provider instance on the same sandbox (another process, a restart).
    const sandbox = new PlatinumSandbox({ client: api.client(), id: 'shared' });
    const again = await sandbox.processes.get(first.pid);
    expect(again).toBeInstanceOf(PlatinumProcessHandle);
    expect(again).not.toBe(first);
    expect(again!.command).toBe('serve');
    await until(() => again!.stdout === 'listening\n');
    expect(await sandbox.processes.get('p_doesnotexist')).toBeUndefined();
    expect(await sandbox.processes.get('not-a-handle')).toBeUndefined();
    await again!.kill();
  });

  test('stop detaches handles (the process keeps running in the stopped VM)', async () => {
    const { sandbox } = setup();
    const h = await sandbox.processes.spawn('serve');
    await until(() => h.stdout !== '');
    await sandbox._stop();
    const r = await h.wait();
    expect(r.exitCode).toBe(-1);
    expect(r.stderr).toContain('the sandbox was stopped');
    expect(h.exitCode).toBeUndefined();
  });
});
