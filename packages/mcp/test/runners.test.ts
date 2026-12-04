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
      { method: 'POST', path: `/v1/sandboxes/${RID}/runner/finish`, respond: () => ({ json: { success: false, deleted: true } }) },
      { method: 'GET', path: '/v1/runners/caches', respond: () => ({ json: { caches: [{ tag: 'npm', size: 10, last_used: 'x', versions: 2 }] } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ['read', 'manage'] });
    const f = await callTool(client, 'runner_finish', { runner_id: RID, success: false });
    expect(f.structuredContent).toEqual({ runner_id: RID, success: false, deleted: true });
    expect(m.calls[0].body).toEqual({ success: false });
    const l = await callTool(client, 'runner_caches_list', {});
    expect(l.structuredContent).toEqual({ caches: [{ tag: 'npm', size: 10, last_used: 'x', versions: 2 }] });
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

describe('sandbox_create pool, ssh_keys, ttl_seconds', () => {
  it('passes them through and reports the deadline', async () => {
    const m = routeMock([
      { method: 'POST', path: '/v1/sandboxes', respond: () => ({ json: { id: 'sbx_t', state: 'running', host_id: 'h' } }) },
      { method: 'GET', path: '/v1/sandboxes/sbx_t', respond: () => ({ json: { id: 'sbx_t', state: 'running', name: null, region: null, expiresAt: '2026-12-04T00:00:00Z', placedPool: 'general' } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ['manage'] });
    const r = await callTool(client, 'sandbox_create', { pool: 'fast', ssh_keys: ['ssh-ed25519 AAA'], ttl_seconds: 3600 });
    expect(r.isError).toBeFalsy();
    expect(m.calls[0].body).toMatchObject({ pool: 'fast', ssh_keys: ['ssh-ed25519 AAA'], ttl_seconds: 3600 });
    expect(r.structuredContent?.expires_at).toBe('2026-12-04T00:00:00Z');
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
    expect('pool' in body || 'ssh_keys' in body || 'ttl_seconds' in body).toBe(false);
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
