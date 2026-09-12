// T2 — hard confinement mode (--confine-sandbox → confinedSandboxId).
// Every sandbox-bound tool is locked to the confined id: an explicit foreign id
// is rejected BEFORE any SDK call; create/delete are not registered; sandbox_list
// returns the single confined row; a missing confined box is a terminal error and
// is never auto-created. All pure-TS via routeMock/connectServer/callTool.

import { describe, it, expect } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, callTool, routeMock, type Route } from './helpers.js';
import { ALL_PERMISSIONS, SANDBOX_BOUND_TOOLS } from '../src/server.js';

const pt = (f: typeof fetch) => new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: f });

const A = 'sbx_A';
const B = 'sbx_B';
const EXEC_A = `/v1/sandboxes/${A}/exec`;
const START_A = `/v1/sandboxes/${A}/start`;
const GET_A = `/v1/sandboxes/${A}`;
const LIST = '/v1/sandboxes';
const CREATE = '/v1/sandboxes';

const okExec: Route = { method: 'POST', path: EXEC_A, respond: () => ({ json: { result: { stdout: 'ok', stderr: '', exit_code: 0 } } }) };
const fullRow = (id = A, state = 'running') => ({
  id, name: null, state, cpu: 1, ramMb: 512, templateId: 'tpl', templateName: 'pt-base',
  createdAt: '2026-07-01T00:00:00Z', metadata: { mcp_default: true },
});

// Foreign id + minimally-valid args for every id-taking tool. fs_delete uses a
// NON-critical path so the footgun guard (which runs pre-resolveSandbox) can't
// short-circuit the confinement rejection under test.
const FOREIGN_CALLS: Record<string, Record<string, unknown>> = {
  run_command: { sandbox_id: B, command: 'x' },
  run_code: { sandbox_id: B, code: 'x' },
  fs_read: { sandbox_id: B, path: '/f' },
  fs_write: { sandbox_id: B, path: '/f', content: 'x' },
  fs_list: { sandbox_id: B, path: '/f' },
  fs_search: { sandbox_id: B, path: '/', pattern: 'x', mode: 'name' },
  fs_stat: { sandbox_id: B, path: '/f' },
  fs_mkdir: { sandbox_id: B, path: '/f' },
  fs_delete: { sandbox_id: B, path: '/f' },
  sandbox_expose: { sandbox_id: B, port: 8080 },
  sandbox_unexpose: { sandbox_id: B, port: 8080 },
  sandbox_revoke_exposure: { sandbox_id: B, token: 'tok' },
  sandbox_set_egress: { sandbox_id: B, policy: { action: 'block_all' } },
  sandbox_secrets_list: { sandbox_id: B },
  secret_bind: { sandbox_id: B, secret: 'stripe', alias: 'stripe' },
  volume_attach: { volume_id: 'vol_1', sandbox_id: B, mount_path: '/mnt/data' },
  volume_detach: { volume_id: 'vol_1', sandbox_id: B, mount_path: '/mnt/data' },
};

describe('T2 confinement', () => {
  it('T2.1 run_command {sandbox_id:B} → isError names A, zero SDK calls', async () => {
    const m = routeMock([okExec]);
    const { client, close } = await connectServer(pt(m.fetch), { confinedSandboxId: A });
    const res = await callTool(client, 'run_command', { sandbox_id: B, command: 'x' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain(A);          // names the confined box
    expect(m.calls.length).toBe(0);         // rejected before any SDK call → no existence leak
    await close();
  });

  it('T2.2 every id-taking tool rejects a foreign id pre-SDK (parameterized)', async () => {
    for (const tool of SANDBOX_BOUND_TOOLS.filter((name) => name !== 'volume_attach' && name !== 'volume_detach')) {
      const m = routeMock([]); // any SDK call throws "no route"
      const { client, close } = await connectServer(pt(m.fetch), { confinedSandboxId: A, permissions: ALL_PERMISSIONS });
      const res = await callTool(client, tool, FOREIGN_CALLS[tool]);
      expect(res.isError, `${tool} should reject`).toBe(true);
      expect(res.text, `${tool} names A`).toContain(A);
      expect(m.calls.length, `${tool} makes zero SDK calls`).toBe(0);
      await close();
    }
  });

  it('T2.3 run_command with no id → hits the confined box; zero creates', async () => {
    const m = routeMock([okExec]);
    const { client, close } = await connectServer(pt(m.fetch), { confinedSandboxId: A });
    const res = await callTool(client, 'run_command', { command: 'echo hi' });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.sandbox_id).toBe(A);
    expect(res.text).toContain('(confined)');
    expect(m.countPath('POST', '/exec')).toBe(1);
    expect(m.count('POST', CREATE)).toBe(0);
    await close();
  });

  it('T2.4 confined exec 409 + stopped → starts A once, retries once, no create', async () => {
    const m = routeMock([
      { method: 'POST', path: EXEC_A, respond: ({ hit }) =>
        hit === 0
          ? { status: 409, json: { error: 'not running', code: 'sandbox_not_running' } }
          : { json: { result: { stdout: 'ok', stderr: '', exit_code: 0 } } } },
      { method: 'GET', path: GET_A, respond: () => ({ json: { state: 'stopped' } }) },
      { method: 'POST', path: START_A, respond: () => ({ json: { id: A, state: 'running' } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch), { confinedSandboxId: A });
    const res = await callTool(client, 'run_command', { command: 'x' });
    expect(res.isError).toBeFalsy();
    expect(m.countPath('POST', '/exec')).toBe(2);
    expect(m.countPath('POST', '/start')).toBe(1);
    expect(m.count('POST', CREATE)).toBe(0);
    await close();
  });

  it('T2.5 confined exec 404 sandbox_not_found → terminal error, no create, no list', async () => {
    const m = routeMock([
      { method: 'POST', path: EXEC_A, respond: () => ({ status: 404, json: { error: 'gone', code: 'sandbox_not_found' } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch), { confinedSandboxId: A });
    const res = await callTool(client, 'run_command', { command: 'x' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain(`confined sandbox ${A} no longer exists`);
    expect(m.count('POST', CREATE)).toBe(0); // never auto-create under confinement
    expect(m.count('GET', LIST)).toBe(0);    // never page the org
    await close();
  });

  it('T2.6 confined listTools → create/delete ABSENT; expose/unexpose/revoke/egress present', async () => {
    const m = routeMock([]);
    const { client, close } = await connectServer(pt(m.fetch), { confinedSandboxId: A, permissions: ALL_PERMISSIONS });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain('sandbox_create'); // creation escapes confinement
    expect(names).not.toContain('sandbox_delete'); // deleting the confined box bricks the session
    // These take sandbox_id and are confined by resolveSandbox('net'), not removed.
    expect(names).toContain('sandbox_expose');
    expect(names).toContain('sandbox_unexpose');
    expect(names).toContain('sandbox_revoke_exposure');
    expect(names).toContain('sandbox_set_egress');
    expect(names).not.toContain('secret_delete'); // revokes bindings org-wide → escapes the scope
    // Mounting an org volume imports data/capability into the sandbox, so even
    // attach/detach are operator-owned and absent under hard confinement.
    expect(names).not.toContain('volume_attach');
    expect(names).not.toContain('volume_detach');
    expect(names.length).toBe(20);
    await close();
  });

  it('T2.7 confined sandbox_list → one GET of A, one row + note; 404 → empty + note, not isError', async () => {
    // present:
    const m1 = routeMock([{ method: 'GET', path: GET_A, respond: () => ({ json: fullRow() }) }]);
    const c1 = await connectServer(pt(m1.fetch), { confinedSandboxId: A });
    const r1 = await callTool(c1.client, 'sandbox_list', {});
    expect(r1.isError).toBeFalsy();
    const rows = r1.structuredContent!.sandboxes as Array<{ id: string }>;
    expect(rows.length).toBe(1);
    expect(rows[0].id).toBe(A);
    expect(r1.text).toContain(`confined to sandbox ${A}`);
    expect(m1.countPath('GET', `/v1/sandboxes/${A}`)).toBe(1);
    expect(m1.count('GET', LIST)).toBe(0); // never the org list
    await c1.close();

    // 404:
    const m2 = routeMock([{ method: 'GET', path: GET_A, respond: () => ({ status: 404, json: { error: 'gone', code: 'sandbox_not_found' } }) }]);
    const c2 = await connectServer(pt(m2.fetch), { confinedSandboxId: A });
    const r2 = await callTool(c2.client, 'sandbox_list', {});
    expect(r2.isError).toBeFalsy();
    expect((r2.structuredContent!.sandboxes as unknown[]).length).toBe(0);
    expect(r2.text).toContain('no longer exists');
    await c2.close();
  });

  it('T2.8 confined + explicit id === confined → allowed', async () => {
    const m = routeMock([okExec]);
    const { client, close } = await connectServer(pt(m.fetch), { confinedSandboxId: A });
    const res = await callTool(client, 'run_command', { sandbox_id: A, command: 'x' });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.sandbox_id).toBe(A);
    await close();
  });

  it('T2.10 confined sandbox_delete → tool-not-found, zero SDK calls', async () => {
    const m = routeMock([]);
    const { client, close } = await connectServer(pt(m.fetch), { confinedSandboxId: A, permissions: ALL_PERMISSIONS });
    const res = await callTool(client, 'sandbox_delete', { ids: [A] });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/not found/i); // unregistered under confinement
    expect(m.calls.length).toBe(0);
    await close();
  });

  it('R5 SANDBOX_BOUND_TOOLS matches every registered tool that takes a sandbox_id', async () => {
    const m = routeMock([]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
    const idTools = (await client.listTools()).tools
      .filter((t) => (t.inputSchema as { properties?: Record<string, unknown> })?.properties?.sandbox_id)
      .map((t) => t.name).sort();
    // Git workspace creation carries a sandbox ID as control-plane metadata,
    // but every volume surface is deliberately unregistered for a confined
    // MCP session. It must not be added to SANDBOX_BOUND_TOOLS unless its
    // handler itself resolves a guest sandbox through resolveSandbox.
    const explicitlyNonConfined = ['volume_git_workspace_create'];
    expect(idTools).toEqual([...SANDBOX_BOUND_TOOLS, ...explicitlyNonConfined].sort());
    await close();
  });
});

// T2.9 (`--sandbox X --confine-sandbox Y` → CliError before connect) and T1.4's
// bogus-permission rejection are CLI-arg-resolution behaviors in
// packages/cli/src/commands/mcp.ts (a wrong dependency direction to import into
// this package's tests). They are covered by the CLI typecheck/build; the
// resolution rules were implemented per spec §1.1.
