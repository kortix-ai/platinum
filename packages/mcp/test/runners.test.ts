// Runner tools (runner_create / runner_run / runner_finish / runner_caches_list)
// and sandbox_create's pool, ssh_keys and ttl_seconds, driven through the real
// MCP protocol against a route-table fetch.
import { describe, expect, it } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { callTool, connectServer, routeMock, type Route } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';
import { TailBuffer } from '../src/runnerTools.js';

const pt = (f: typeof fetch) => new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: f, retries: 0 });
const RID = 'sbx_run1';
const b64 = (s: string) => Buffer.from(s).toString('base64');
const frame = (event: string, data: unknown) => `event: ${event}\nid: 1\ndata: ${JSON.stringify(data)}\n\n`;

// The finish answer as the API sends it (apps/api runners/apiRunner.ts runnerFinish).
const finished = (success: boolean, outcome: 'promoting' | 'discarding', reason?: string) => ({
  id: RID, success, deleted: true, finished_at: '2026-12-04T10:00:00Z',
  caches: [{ tag: 'npm', path: '/root/.npm', fork_volume_id: 'vol_f', outcome, ...(reason ? { reason } : {}) }],
});

const created = {
  id: RID, state: 'running', host_id: 'h1', expires_at: '2026-12-03T23:00:00Z',
  runner: { size: '8vcpu', image: 'ubuntu-2404', expires_at: '2026-12-03T23:00:00Z', caches: [{ tag: 'npm', path: '/root/.npm', volume_id: 'vol_c', fork_volume_id: 'vol_f' }] },
};

function runRoutes(stdout: string, stderr: string, exit_code: number): Route[] {
  return [
    { method: 'GET', path: `/v1/sandboxes/${RID}`, respond: () => ({ json: { id: RID, state: 'running' } }) },
    { method: 'POST', path: `/v1/sandboxes/${RID}/processes`, respond: () => ({ json: { handle: 'p1', pid: 7 } }) },
    {
      method: 'GET', path: `/v1/sandboxes/${RID}/processes/p1/stream`, respond: () => ({
        raw: frame('stdout', { type: 'stdout', data: b64(stdout), encoding: 'base64', offset: stdout.length })
          + frame('stderr', { type: 'stderr', data: b64(stderr), encoding: 'base64', offset: stderr.length })
          + frame('exit', { type: 'exit', exit_code, stdout_offset: stdout.length, stderr_offset: stderr.length }),
        headers: { 'content-type': 'text/event-stream' },
      }),
    },
    {
      method: 'GET', path: `/v1/sandboxes/${RID}/processes/p1`, respond: () => ({
        json: { handle: 'p1', pid: 7, cmd: [], started_at: 1, running: false, exit_code, exited_at: 2, pty: false, timed_out: false, stdout_len: 0, stderr_len: 0 },
      }),
    },
  ];
}

describe('runner tools', () => {
  it('runner_create sends the runner block and reports id, deadline and caches', async () => {
    const m = routeMock([{ method: 'POST', path: '/v1/sandboxes', respond: () => ({ json: created }) }]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ['manage'] });
    const r = await callTool(client, 'runner_create', { size: '8vcpu', caches: [{ tag: 'npm', path: '/root/.npm' }], ttl_seconds: 900 });
    expect(r.isError).toBeFalsy();
    expect(m.calls[0].body).toEqual({ runner: { size: '8vcpu', caches: [{ tag: 'npm', path: '/root/.npm' }], ttl_seconds: 900 } });
    expect(m.calls[0].query.wait_for_state).toBe('running');
    expect(r.structuredContent).toEqual({
      runner_id: RID, state: 'running', size: '8vcpu', image: 'ubuntu-2404', expires_at: created.expires_at,
      caches: [{ tag: 'npm', path: '/root/.npm', volume_id: 'vol_c', fork_volume_id: 'vol_f' }],
    });
    expect(r.text).toContain('deleted at 2026-12-03T23:00:00Z');
    await close();
  });

  it('runner_create refuses an unknown size before any request', async () => {
    const m = routeMock([]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ['manage'] });
    const r = await callTool(client, 'runner_create', { size: '3vcpu' });
    expect(r.isError).toBe(true);
    expect(m.calls).toHaveLength(0);
    await close();
  });

  it('runner_run streams the process to its exit and returns code and output', async () => {
    const m = routeMock(runRoutes('built\n', 'warn\n', 2));
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ['exec'] });
    const r = await callTool(client, 'runner_run', { runner_id: RID, command: 'make test', cwd: '/src', timeout_ms: 60_000 });
    expect(r.isError).toBeFalsy();
    const start = m.calls.find((c) => c.method === 'POST' && c.path.endsWith('/processes'));
    expect(start?.body).toEqual({ cmd: 'make test', cwd: '/src', timeout_ms: 60_000 });
    expect(r.structuredContent).toEqual({
      runner_id: RID, exit_code: 2, timed_out: false, stdout: 'built\n', stderr: 'warn\n', stdout_truncated: false, stderr_truncated: false,
    });
    await close();
  });

  it('runner_run keeps the tail when the output is over max_bytes', async () => {
    const big = 'x'.repeat(3000) + 'END\n';
    const m = routeMock(runRoutes(big, '', 0));
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ['exec'] });
    const r = await callTool(client, 'runner_run', { runner_id: RID, command: 'yes', max_bytes: 1000 });
    expect(r.structuredContent?.stdout_truncated).toBe(true);
    expect((r.structuredContent?.stdout as string).endsWith('END\n')).toBe(true);
    expect((r.structuredContent?.stdout as string).length).toBe(1000);
    expect(r.text).toContain('bytes cut; the tail follows');
    await close();
  });

  it('runner_finish posts success; runner_caches_list lists', async () => {
    const m = routeMock([
      { method: 'POST', path: `/v1/sandboxes/${RID}/runner/finish`, respond: () => ({ json: finished(false, 'discarding', 'the runner finished with success: false') }) },
      { method: 'GET', path: '/v1/runners/caches', respond: () => ({ json: { caches: [{ tag: 'npm', used_bytes: 10, last_used_at: 'x', versions: 2 }] } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ['read', 'manage'] });
    const f = await callTool(client, 'runner_finish', { runner_id: RID, success: false });
    expect(f.structuredContent).toEqual({
      runner_id: RID, success: false, deleted: true,
      caches: [{ tag: 'npm', outcome: 'discarding', reason: 'the runner finished with success: false' }],
    });
    expect(m.calls[0].body).toEqual({ success: false });
    const l = await callTool(client, 'runner_caches_list', {});
    expect(l.structuredContent).toEqual({ caches: [{ tag: 'npm', size: 10, last_used: 'x', versions: 2 }] });
    await close();
  });

  it('runner_create reports a first-use cache (volume_id null) instead of failing its own output check', async () => {
    const first = { ...created, runner: { ...created.runner, caches: [{ tag: 'npm', path: '/root/.npm', volume_id: null, fork_volume_id: 'vol_f' }] } };
    const m = routeMock([{ method: 'POST', path: '/v1/sandboxes', respond: () => ({ json: first }) }]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ['manage'] });
    const r = await callTool(client, 'runner_create', { size: '2vcpu', caches: [{ tag: 'npm', path: '/root/.npm' }] });
    expect(r.isError).toBeFalsy();
    expect((r.structuredContent?.caches as any[])[0]).toEqual({ tag: 'npm', path: '/root/.npm', volume_id: null, fork_volume_id: 'vol_f' });
    await close();
  });

  it('runner_create refuses a cache tag the API cannot hold before any request', async () => {
    const m = routeMock([]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ['manage'] });
    const r = await callTool(client, 'runner_create', { size: '2vcpu', caches: [{ tag: 'node:20', path: '/c' }] });
    expect(r.isError).toBe(true);
    expect(m.calls).toHaveLength(0);
    await close();
  });

  it('runner_finish success=true reports a cache the API discarded as discarded, with its reason', async () => {
    const why = "the caches' clean stop failed (200, exit 1)";
    const m = routeMock([{ method: 'POST', path: `/v1/sandboxes/${RID}/runner/finish`, respond: () => ({ json: finished(true, 'discarding', why) }) }]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ['manage'] });
    const f = await callTool(client, 'runner_finish', { runner_id: RID, success: true });
    expect(f.isError).toBeFalsy();
    expect(f.text).not.toContain('cache writes kept');
    expect(f.text).toContain('npm');
    expect(f.text).toContain(why);
    expect(f.structuredContent?.caches).toEqual([{ tag: 'npm', outcome: 'discarding', reason: why }]);
    await close();
  });

  it('runner_finish whose delete failed (502 delete_failed) says the VM is still there', async () => {
    const m = routeMock([{
      method: 'POST', path: `/v1/sandboxes/${RID}/runner/finish`,
      respond: () => ({ status: 502, json: { ...finished(true, 'promoting'), deleted: false, code: 'delete_failed', error: 'the VM could not be deleted (503): x; its ttl still deletes it' } }),
    }]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ['manage'] });
    const f = await callTool(client, 'runner_finish', { runner_id: RID, success: true });
    expect(f.structuredContent).toMatchObject({ runner_id: RID, success: true, deleted: false, caches: [{ tag: 'npm', outcome: 'promoting' }] });
    expect(f.text).toContain('NOT deleted');
    await close();
  });

  it('none register under --confine-sandbox', async () => {
    const m = routeMock([]);
    const { client, close } = await connectServer(pt(m.fetch), { confinedSandboxId: 'sbx_A', permissions: ALL_PERMISSIONS });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.filter((n) => n.startsWith('runner_'))).toEqual([]);
    await close();
  });
});

describe('sandbox_create gpus, pool, ssh_keys, ttl_seconds', () => {
  it('passes them through and reports the deadline', async () => {
    const m = routeMock([
      { method: 'POST', path: '/v1/sandboxes', respond: () => ({ json: { id: 'sbx_t', state: 'running', host_id: 'h' } }) },
      // GET /v1/sandboxes/:id as the API sends it: camel-case row fields, but expires_at in snake case (api/sandboxes.ts withPublicRegion).
      { method: 'GET', path: '/v1/sandboxes/sbx_t', respond: () => ({ json: { id: 'sbx_t', state: 'running', name: null, region: null, expires_at: '2026-12-04T00:00:00Z', placedPool: 'general' } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ['manage'] });
    const r = await callTool(client, 'sandbox_create', { gpus: 1, gpu_type: 'h100', pool: 'fast', ssh_keys: ['ssh-ed25519 AAA'], ttl_seconds: 3600 });
    expect(r.isError).toBeFalsy();
    expect(m.calls[0].body).toMatchObject({ gpus: 1, gpu_type: 'h100', pool: 'fast', ssh_keys: ['ssh-ed25519 AAA'], ttl_seconds: 3600 });
    expect(r.structuredContent?.expires_at).toBe('2026-12-04T00:00:00Z');
    expect(r.text).toContain('deleted at 2026-12-04T00:00:00Z');
    // A persistent sandbox with a ttl is deleted at it: the lifecycle line must not say it never is.
    expect(r.text).not.toContain('never auto-deletes');
    expect(r.text).toContain('pool fast was full: placed on general');
    await close();
  });

  it('leaves them out when not given', async () => {
    const m = routeMock([
      { method: 'POST', path: '/v1/sandboxes', respond: () => ({ json: { id: 'sbx_t', state: 'running', host_id: 'h' } }) },
      { method: 'GET', path: '/v1/sandboxes/sbx_t', respond: () => ({ json: { id: 'sbx_t', state: 'running', name: null, region: null } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ['manage'] });
    const r = await callTool(client, 'sandbox_create', {});
    const body = m.calls[0].body as Record<string, unknown>;
    expect('gpus' in body || 'pool' in body || 'ssh_keys' in body || 'ttl_seconds' in body).toBe(false);
    expect(r.structuredContent && 'expires_at' in r.structuredContent).toBe(false);
    await close();
  });
});

describe('TailBuffer', () => {
  it('keeps the last bytes, starting on a character boundary', () => {
    const t = new TailBuffer(4);
    const enc = new TextEncoder();
    for (const s of ['ab', 'cd', 'éf', 'gh']) t.push(enc.encode(s));
    expect(t.total).toBe(9);
    const tail = t.tail(4);
    expect(tail.text).toBe('fgh');   // 'é' is two bytes; a cut through it is skipped, not mangled
    expect(tail.truncated).toBe(true);
    expect(t.tail(100).text.endsWith('éfgh')).toBe(true);
  });
});
