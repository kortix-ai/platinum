// T1 — least-privilege permission defaults (S1).
// The fresh default is read,exec,write (manage EXCLUDED): a bare `pt mcp start`
// can read/run/write but cannot create, delete, or expose infrastructure until
// the operator grants manage explicitly. Driven through the real MCP protocol.

import { describe, it, expect } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, callTool, routeMock } from './helpers.js';
import { ALL_PERMISSIONS, DEFAULT_PERMISSIONS } from '../src/server.js';

const pt = (f: typeof fetch) => new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: f });

// The complete tool set by group (current scope).
const READ = ['fs_list', 'fs_read', 'fs_search', 'fs_stat', 'sandbox_list', 'template_list',
  'secret_list', 'secret_get', 'sandbox_secrets_list',
  'volume_list', 'volume_get', 'volume_attachments', 'volume_snapshots_list',
  'volume_files_list', 'volume_file_stat', 'volume_file_download',
  // Durable operation polling and Git inspection are read-only; they never
  // enqueue a host mutation or resolve a sandbox-bound guest export.
  'volume_operation_get', 'volume_operation_wait',
  'volume_git_projects_list', 'volume_git_project_workspaces', 'volume_git_project_merges',
  'volume_git_workspace_get', 'volume_git_workspace_status', 'volume_git_workspace_diff',
  'volume_git_workspace_log', 'volume_git_workspace_branches', 'volume_git_workspace_checkpoints'];
const EXEC = ['run_command', 'run_code'];
const WRITE = ['fs_write', 'fs_mkdir', 'fs_delete',
  'volume_file_mkdir', 'volume_file_upload', 'volume_file_delete', 'volume_file_copy', 'volume_file_move',
  // Workspace restore mutates an existing independently-exported worktree.
  'volume_git_workspace_restore', 'volume_git_project_merge'];
// Only download presigns are exposed: upload presigns would bypass the API's
// write lease and quota admission, so the transfer tool is read-scoped.
const TRANSFER = ['volume_file_presign'];
const MANAGE = ['sandbox_create', 'sandbox_delete', 'sandbox_expose',
  'sandbox_unexpose', 'sandbox_revoke_exposure', 'sandbox_set_egress',
  'secret_bind', 'secret_unbind', 'secret_delete',
  'volume_create', 'volume_rename', 'volume_resize', 'volume_delete', 'volume_attach', 'volume_detach',
  // A volume fork restore creates a separate hard-quota volume, so it is
  // management—not in-guest write—authority. Git project/workspace lifecycle
  // commands likewise reserve/purge host-only storage and need manage.
  'volume_snapshot_create', 'volume_snapshot_restore', 'volume_snapshot_delete', 'volume_usage_reconcile',
  'volume_git_project_usage_reconcile', 'volume_git_project_delete',
  'volume_git_workspace_create', 'volume_git_workspace_checkpoint', 'volume_git_workspace_delete'];

describe('T1 permission defaults', () => {
  it('T1.1 default (no opts) registers exactly read+exec+write — manage ABSENT', async () => {
    const m = routeMock([]);
    const { client, close } = await connectServer(pt(m.fetch)); // no opts → DEFAULT_PERMISSIONS
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([...READ, ...EXEC, ...WRITE, ...TRANSFER].sort());
    for (const t of MANAGE) expect(names).not.toContain(t);
    await close();
  });

  it('T1.2 {permissions:["manage"]} registers only the manage tools', async () => {
    const m = routeMock([]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ['manage'] });
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([...MANAGE].sort());
    expect(names.length).toBe(MANAGE.length);
    await close();
  });

  it('T1.3 ALL_PERMISSIONS registers every tool', async () => {
    const m = routeMock([]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([...READ, ...EXEC, ...WRITE, ...TRANSFER, ...MANAGE].sort());
    expect(names.length).toBe(READ.length + EXEC.length + WRITE.length + TRANSFER.length + MANAGE.length);
    await close();
  });

  it('T1.4 DEFAULT_PERMISSIONS is read,exec,write (no manage) and is an exact allowlist', async () => {
    // buildServer treats permissions as an exact allowlist: a group absent from
    // the set never registers. (parsePermissions' CSV/case tolerance + bogus
    // rejection is CLI-layer — cli/src/commands/mcp.ts — and validated there.)
    expect(DEFAULT_PERMISSIONS).toEqual(['read', 'exec', 'write']);
    expect(DEFAULT_PERMISSIONS).not.toContain('manage');
    const m = routeMock([]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ['read'] });
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([...READ, ...TRANSFER].sort()); // read plus download-presign
    await close();
  });

  it('T1.5 calling sandbox_create under the default is a tool-not-found — zero SDK calls', async () => {
    const m = routeMock([]); // any SDK call would throw "no route"
    const { client, close } = await connectServer(pt(m.fetch)); // default: no manage
    // An unregistered tool is refused by the protocol (isError "Tool not found"),
    // and the handler never runs → no control-plane traffic.
    const res = await callTool(client, 'sandbox_create', {});
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/not found/i);
    expect(m.calls.length).toBe(0);
    await close();
  });
});
