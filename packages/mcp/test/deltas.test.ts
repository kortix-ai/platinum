// Tests for the competitor-recon adopt-now deltas:
//  - permission-scoped tool registration (ungranted tools are never REGISTERED)
//  - pinned default sandbox (--sandbox): replaces tag discovery, never
//    auto-creates, and a vanished pinned box is a prescriptive error
//  - max_bytes lower-only clamp on exec output
//  - secret/log hygiene: the token never appears in any tool result
import { describe, expect, test } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { routeMock, connectServer, type Mock } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';

// A fake sentinel used only to assert it never leaks into a tool result.
// Deliberately not a realistic key shape (keeps secret scanners quiet).
const TOKEN = 'FAKE-not-a-real-key-abc'; // gitleaks:allow

function platinum(mock: Mock): Platinum {
  return new Platinum({ token: TOKEN, apiUrl: 'http://mock', fetch: mock.fetch });
}

const okExec = { result: { stdout: 'ok', stderr: '', exit_code: 0 } };

describe('permission-scoped registration', () => {
  test('read-only: destructive/exec tools are not registered at all', async () => {
    const mock = routeMock([]);
    const { client, close } = await connectServer(platinum(mock), { permissions: ['read'] });
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(['fs_list', 'fs_read', 'fs_search', 'fs_stat', 'sandbox_list',
      'sandbox_secrets_list', 'secret_get', 'secret_list', 'template_list',
      'volume_attachments', 'volume_file_download', 'volume_file_presign', 'volume_file_stat', 'volume_files_list',
      'volume_get', 'volume_list', 'volume_snapshots_list', 'volume_operation_get', 'volume_operation_wait',
      'volume_git_projects_list', 'volume_git_project_workspaces', 'volume_git_project_merges',
      'volume_git_workspace_get', 'volume_git_workspace_status', 'volume_git_workspace_diff',
      'volume_git_workspace_log', 'volume_git_workspace_branches', 'volume_git_workspace_checkpoints'].sort());
    await close();
  });

  test('exec + read without manage: no create/delete/expose', async () => {
    const mock = routeMock([]);
    const { client, close } = await connectServer(platinum(mock), { permissions: ['read', 'exec'] });
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain('run_command');
    expect(names).not.toContain('sandbox_create');
    expect(names).not.toContain('sandbox_delete');
    expect(names).not.toContain('sandbox_expose');
    expect(names).not.toContain('fs_write');
    expect(names).not.toContain('secret_bind');   // secrets mutations are manage-only
    expect(names).not.toContain('secret_delete');
    await close();
  });

  test('ALL_PERMISSIONS: all tools register', async () => {
    const mock = routeMock([]);
    const { client, close } = await connectServer(platinum(mock), { permissions: ALL_PERMISSIONS });
    const { tools } = await client.listTools();
    expect(tools.length).toBe(64);
    await close();
  });
});

describe('pinned default sandbox', () => {
  test('exec uses the pinned id — no list, no create', async () => {
    const mock = routeMock([
      { method: 'POST', path: '/v1/sandboxes/sbx_pin/exec', respond: () => ({ json: okExec }) },
    ]);
    const { client, close } = await connectServer(platinum(mock), { pinnedSandboxId: 'sbx_pin' });
    const res = await client.callTool({ name: 'run_command', arguments: { command: 'true' } }) as any;
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.sandbox_id).toBe('sbx_pin');
    expect((res.content[0].text as string)).toContain('(pinned)');
    expect(mock.count('POST', '/v1/sandboxes')).toBe(0);
    expect(mock.count('GET', '/v1/sandboxes')).toBe(0);
    await close();
  });

  test('vanished pinned box: prescriptive error, never a silent replacement', async () => {
    const mock = routeMock([
      { method: 'POST', path: '/v1/sandboxes/sbx_pin/exec', respond: () => ({ status: 404, json: { error: 'not found' } }) },
    ]);
    const { client, close } = await connectServer(platinum(mock), { pinnedSandboxId: 'sbx_pin' });
    const res = await client.callTool({ name: 'run_command', arguments: { command: 'true' } }) as any;
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/not found/i);
    expect(res.content[0].text).toMatch(/sandbox_list|sandbox_create/);
    expect(mock.count('POST', '/v1/sandboxes')).toBe(0); // no auto-create for a pinned box
    await close();
  });
});

describe('max_bytes lower-only clamp', () => {
  test('lowers the cap and signposts the cut', async () => {
    const big = 'x'.repeat(20_000);
    const mock = routeMock([
      { method: 'POST', path: '/v1/sandboxes/sbx_a/exec', respond: () => ({ json: { result: { stdout: big, stderr: '', exit_code: 0 } } }) },
    ]);
    const { client, close } = await connectServer(platinum(mock));
    const res = await client.callTool({
      name: 'run_command', arguments: { sandbox_id: 'sbx_a', command: 'yes', max_bytes: 1_000 },
    }) as any;
    expect(res.structuredContent.stdout.length).toBeLessThanOrEqual(1_000);
    expect(res.structuredContent.stdout_truncated).toBe(true);
    expect(res.content[0].text).toContain('[truncated');
    await close();
  });

  test('cannot raise the cap: schema rejects max_bytes above the ceiling', async () => {
    const mock = routeMock([
      { method: 'POST', path: '/v1/sandboxes/sbx_a/exec', respond: () => ({ json: okExec }) },
    ]);
    const { client, close } = await connectServer(platinum(mock));
    const res = await client.callTool({
      name: 'run_command', arguments: { sandbox_id: 'sbx_a', command: 'true', max_bytes: 10_000_000 },
    }) as any;
    expect(res.isError).toBe(true); // zod max() rejects — the 50 KB ceiling is not raisable
    await close();
  });
});

describe('secret hygiene', () => {
  test('the API token never leaks into any tool result', async () => {
    const mock = routeMock([
      { method: 'GET', path: '/v1/sandboxes', respond: () => ({ json: { rows: [], total: 0, has_more: false } }) },
      { method: 'GET', path: '/v1/templates', respond: () => ({ json: [] }) },
      // 401 path — the error text must say "pt login", not echo the credential.
      { method: 'POST', path: /\/v1\/sandboxes$/, respond: () => ({ status: 401, json: { error: 'invalid api key' } }) },
    ]);
    const { client, close } = await connectServer(platinum(mock), { permissions: ALL_PERMISSIONS });
    const results = await Promise.all([
      client.callTool({ name: 'sandbox_list', arguments: {} }),
      client.callTool({ name: 'template_list', arguments: {} }),
      client.callTool({ name: 'sandbox_create', arguments: {} }),
    ]);
    for (const r of results) {
      expect(JSON.stringify(r)).not.toContain(TOKEN);
    }
    const createRes = results[2] as any;
    expect(createRes.isError).toBe(true);
    expect(createRes.content[0].text).toMatch(/pt login/);
    await close();
  });
});
