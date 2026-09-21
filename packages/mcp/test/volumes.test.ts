// Shared Volume MCP parity: drive the published tools over real MCP transport
// and prove paths/modes remain on the wire (no raw fetch bypasses the SDK).
import { describe, expect, it } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { ALL_PERMISSIONS } from '../src/server.js';
import { callTool, connectServer, routeMock } from './helpers.js';

const pt = (fetch: typeof globalThis.fetch) => new Platinum({ token: 'x', apiUrl: 'http://mock', fetch });

describe('Shared Volume tools', () => {
  it('returns the nested JuiceFS checkpoint receipt without dereferencing a legacy top-level state', async () => {
    const mock = routeMock([
      { method: 'POST', path: '/v1/volumes/vol_j/snapshots', respond: () => ({ json: {
        id: 'vsnap_j', volume_id: 'vol_j', driver: 'juicefs',
        operation: { id: 'op_checkpoint_j', operation_id: 'op_checkpoint_j', kind: 'checkpoint', state: 'pending' },
      } }) },
    ]);
    const { client, close } = await connectServer(pt(mock.fetch), { permissions: ALL_PERMISSIONS });
    const result = await callTool(client, 'volume_snapshot_create', {
      volume_id: 'vol_j', idempotency_key: '00000000-0000-4000-8000-000000000010',
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent!.snapshot).toMatchObject({
      id: 'vsnap_j', operation: { id: 'op_checkpoint_j', state: 'pending' },
    });
    await close();
  });

  it('forwards mixed Local and Shared attachments at sandbox creation', async () => {
    const mock = routeMock([
      { method: 'POST', path: '/v1/sandboxes', respond: () => ({ json: { id: 'sbx_mix', state: 'running', host_id: 'host_1' } }) },
      { method: 'GET', path: '/v1/sandboxes/sbx_mix', respond: () => ({ json: { id: 'sbx_mix', state: 'running', region: 'fr-par' } }) },
    ]);
    const { client, close } = await connectServer(pt(mock.fetch), { permissions: ALL_PERMISSIONS });
    const result = await callTool(client, 'sandbox_create', {
      template: 'pt-base',
      volumes: [
        { volume_id: 'vol_local', mount_path: '/mnt/local', mode: 'rw' },
        { volume_id: 'vol_shared', mount_path: '/mnt/shared', subpath: 'alice', mode: 'ro' },
      ],
    });
    expect(result.isError).toBeFalsy();
    expect(mock.calls[0].body.volumes).toEqual([
      { volume_id: 'vol_local', mount_path: '/mnt/local', mode: 'rw' },
      { volume_id: 'vol_shared', mount_path: '/mnt/shared', subpath: 'alice', mode: 'ro' },
    ]);
    await close();
  });

  it('creates, attaches RO subpath, snapshots, lists files, and mints a bounded download through the SDK', async () => {
    const mock = routeMock([
      { method: 'POST', path: '/v1/volumes', respond: () => ({ json: { id: 'vol_1', name: 'project', type: 'shared', size_gb: 20, state: 'available' } }) },
      { method: 'PATCH', path: '/v1/volumes/vol_1', respond: () => ({ json: { id: 'vol_1', name: 'renamed', type: 'shared', state: 'available' } }) },
      { method: 'DELETE', path: '/v1/volumes/vol_1', respond: () => ({ json: { id: 'vol_1', name: 'renamed', type: 'shared', state: 'deleting' } }) },
      { method: 'POST', path: '/v1/volumes/vol_1/attach', respond: () => ({ json: { id: 'vatt_1', volume_id: 'vol_1', sandbox_id: 'sbx_1', mount_path: '/mnt/project', subpath: 'alice', mode: 'ro', state: 'attached' } }) },
      { method: 'POST', path: '/v1/volumes/vol_1/snapshots', respond: () => ({ json: { id: 'vsnap_1', volume_id: 'vol_1', state: 'available' } }) },
      { method: 'GET', path: '/v1/volumes/vol_1/snapshots', respond: () => ({ json: [{ id: 'vsnap_1', volume_id: 'vol_1', state: 'available' }] }) },
      { method: 'POST', path: '/v1/volumes/vol_1/snapshots/vsnap_1/restore', respond: () => ({ json: { id: 'vsnap_1', volume_id: 'vol_1', state: 'available' } }) },
      { method: 'DELETE', path: '/v1/volumes/vol_1/snapshots/vsnap_1', respond: () => ({ json: { id: 'vsnap_1', volume_id: 'vol_1', state: 'deleted' } }) },
      { method: 'GET', path: '/v1/volumes/vol_1', respond: () => ({ json: { id: 'vol_1', name: 'project', type: 'shared', driver: 'object_fuse', size_gb: 20, state: 'available' } }) },
      { method: 'GET', path: '/v1/volumes/vol_1/files', respond: () => ({ json: { path: 'alice', entries: [{ path: 'alice/readme.md', name: 'readme.md', type: 'file', size_bytes: 2 }], next_cursor: null } }) },
      { method: 'PUT', path: '/v1/volumes/vol_1/files', respond: () => ({ json: { path: 'alice/readme.md', size_bytes: 2 } }) },
      { method: 'GET', path: '/v1/volumes/vol_1/files/download', respond: () => ({ raw: 'ok', headers: { 'content-length': '2' } }) },
      { method: 'POST', path: '/v1/volumes/vol_1/files/presign', respond: () => ({ json: { path: 'alice/model.bin', operation: 'download', url: 'https://signed.example/download', expires_in: 900 } }) },
    ]);
    const { client, close } = await connectServer(pt(mock.fetch), { permissions: ALL_PERMISSIONS });
    expect((await callTool(client, 'volume_create', { name: 'project', type: 'shared', size_gb: 20, idempotency_key: '00000000-0000-4000-8000-000000000001' })).isError).toBeFalsy();
    expect((await callTool(client, 'volume_rename', { volume_id: 'vol_1', name: 'renamed' })).isError).toBeFalsy();
    expect((await callTool(client, 'volume_attach', { volume_id: 'vol_1', sandbox_id: 'sbx_1', mount_path: '/mnt/project', subpath: 'alice', mode: 'ro', idempotency_key: '00000000-0000-4000-8000-000000000002' })).isError).toBeFalsy();
    expect((await callTool(client, 'volume_snapshot_create', { volume_id: 'vol_1', idempotency_key: '00000000-0000-4000-8000-000000000003' })).structuredContent!.snapshot.id).toBe('vsnap_1');
    expect((await callTool(client, 'volume_snapshots_list', { volume_id: 'vol_1' })).structuredContent!.snapshots).toHaveLength(1);
    expect((await callTool(client, 'volume_snapshot_restore', { volume_id: 'vol_1', snapshot_id: 'vsnap_1', idempotency_key: '00000000-0000-4000-8000-000000000004' })).isError).toBeFalsy();
    expect((await callTool(client, 'volume_snapshot_delete', { volume_id: 'vol_1', snapshot_id: 'vsnap_1', idempotency_key: '00000000-0000-4000-8000-000000000005' })).isError).toBeFalsy();
    expect((await callTool(client, 'volume_files_list', { volume_id: 'vol_1', path: 'alice' })).structuredContent!.entries).toHaveLength(1);
    const signed = await callTool(client, 'volume_file_presign', { volume_id: 'vol_1', path: 'alice/model.bin', operation: 'download', expires_in: 900 });
    expect(signed.structuredContent!.url).toBe('https://signed.example/download');
    expect((await callTool(client, 'volume_file_upload', { volume_id: 'vol_1', path: 'alice/readme.md', content: 'ok' })).isError).toBeFalsy();
    const downloaded = await callTool(client, 'volume_file_download', { volume_id: 'vol_1', path: 'alice/readme.md' });
    expect(downloaded.structuredContent!.content).toBe('ok');
    expect((await callTool(client, 'volume_delete', { volume_id: 'vol_1', idempotency_key: '00000000-0000-4000-8000-000000000006' })).isError).toBeFalsy();

    expect(mock.calls[0].body).toEqual({ name: 'project', type: 'shared', size_gb: 20 });
    expect(mock.calls[1].body).toEqual({ name: 'renamed' });
    expect(mock.calls[2].body).toEqual({ sandbox_id: 'sbx_1', mount_path: '/mnt/project', subpath: 'alice', mode: 'ro' });
    expect(mock.calls.find((c) => c.path.endsWith('/presign'))?.body).toEqual({ path: 'alice/model.bin', operation: 'download', expires_in: 900 });
    for (const call of mock.calls.filter((c) => ['POST', 'DELETE'].includes(c.method) && !c.path.includes('/files'))) {
      expect(call.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    }
    await close();
  });

  it('accepts the legacy Local Volume attach and detach response shapes', async () => {
    const mock = routeMock([
      { method: 'POST', path: '/v1/volumes/vol_local/attach', respond: () => ({ json: {
        id: 'vol_local', attachment_id: 'vol_local', sandbox_id: 'sbx_1', mount_path: '/mnt/local',
        device_path: '/dev/vdc', state: 'attached',
      } }) },
      { method: 'POST', path: '/v1/volumes/vol_local/detach', respond: () => ({ json: {
        id: 'vol_local', attachment_id: 'vol_local', state: 'available',
      } }) },
    ]);
    const { client, close } = await connectServer(pt(mock.fetch), { permissions: ALL_PERMISSIONS });
    const attached = await callTool(client, 'volume_attach', {
      volume_id: 'vol_local', sandbox_id: 'sbx_1', mount_path: '/mnt/local', mode: 'rw', idempotency_key: '00000000-0000-4000-8000-000000000007',
    });
    expect(attached.isError).toBeFalsy();
    expect(attached.structuredContent!.attachment).toMatchObject({
      id: 'vol_local', attachment_id: 'vol_local', sandbox_id: 'sbx_1', mount_path: '/mnt/local',
    });
    expect(attached.content[0]).toMatchObject({ type: 'text' });
    expect((attached.content[0] as { text: string }).text).toContain('attachment vol_local');

    const detached = await callTool(client, 'volume_detach', { volume_id: 'vol_local', idempotency_key: '00000000-0000-4000-8000-000000000008' });
    expect(detached.isError).toBeFalsy();
    expect(detached.structuredContent!.attachment).toMatchObject({ id: 'vol_local', state: 'available' });
    await close();
  });

  it('registers no volume capabilities in a confined session', async () => {
    const mock = routeMock([]);
    const { client, close } = await connectServer(pt(mock.fetch), { permissions: ALL_PERMISSIONS, confinedSandboxId: 'sbx_only' });
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names.filter((name) => name.startsWith('volume_')).sort()).toEqual([]);
    await close();
  });

  it('rejects traversal-shaped volume ids before the SDK builds a route', async () => {
    const mock = routeMock([]);
    const { client, close } = await connectServer(pt(mock.fetch), { permissions: ALL_PERMISSIONS });
    const result = await callTool(client, 'volume_get', { volume_id: '../sandboxes' });
    expect(result.isError).toBe(true);
    expect(mock.calls).toHaveLength(0);
    await close();
  });

  it('registers download presigns only for read grants', async () => {
    const downloadMock = routeMock([
      { method: 'GET', path: '/v1/volumes/vol_1', respond: () => ({ json: { id: 'vol_1', name: 'project', type: 'shared', driver: 'object_fuse', size_gb: 20, state: 'available' } }) },
      { method: 'POST', path: '/v1/volumes/vol_1/files/presign', respond: () => ({ json: { path: 'x', operation: 'download', url: 'https://signed.example/get', expires_in: 60 } }) },
    ]);
    const read = await connectServer(pt(downloadMock.fetch), { permissions: ['read'] });
    expect((await callTool(read.client, 'volume_file_presign', { volume_id: 'vol_1', path: 'x', operation: 'download', expires_in: 60 })).isError).toBeFalsy();
    expect((await callTool(read.client, 'volume_file_presign', { volume_id: 'vol_1', path: 'x', operation: 'upload', expires_in: 60 })).isError).toBe(true);
    await read.close();

    const write = await connectServer(pt(routeMock([]).fetch), { permissions: ['write'] });
    expect((await write.client.listTools()).tools.map((tool) => tool.name)).not.toContain('volume_file_presign');
    await write.close();
  });

  it('refuses direct object-file operations for JuiceFS before a file route is reached', async () => {
    const mock = routeMock([
      { method: 'GET', path: '/v1/volumes/vol_j', respond: () => ({ json: { id: 'vol_j', name: 'j', type: 'shared', driver: 'juicefs', size_gb: 1, state: 'available' } }) },
    ]);
    const { client, close } = await connectServer(pt(mock.fetch), { permissions: ALL_PERMISSIONS });
    const result = await callTool(client, 'volume_files_list', { volume_id: 'vol_j', path: '' });
    expect(result.isError).toBe(true);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]).toMatchObject({ method: 'GET', path: '/v1/volumes/vol_j' });
    await close();
  });

  it('rejects traversal-shaped Git ids before the SDK builds a route', async () => {
    const mock = routeMock([]);
    const { client, close } = await connectServer(pt(mock.fetch), { permissions: ALL_PERMISSIONS });
    for (const [tool, input] of [
      ['volume_git_project_delete', { project_id: '../volumes/vol_victim', idempotency_key: '00000000-0000-4000-8000-000000000021' }],
      ['volume_git_workspace_get', { workspace_id: '%2e%2e' }],
      ['volume_git_workspace_restore', { workspace_id: 'jfgw_1', checkpoint_id: '..', idempotency_key: '00000000-0000-4000-8000-000000000022' }],
      ['volume_git_workspace_create', { volume_id: 'vol_j', project_id: 'proj_1', sandbox_id: 'sbx/other', idempotency_key: '00000000-0000-4000-8000-000000000023' }],
    ] as const) {
      expect((await callTool(client, tool, input)).isError).toBe(true);
    }
    expect(mock.calls).toHaveLength(0);
    await close();
  });

  it('mirrors the public Git workspace lifecycle with one key per mutation and no repository internals', async () => {
    const mock = routeMock([
      { method: 'GET', path: '/v1/git-projects', respond: () => ({ json: [{ id: 'proj_1', state: 'ready', logical_bytes: 8, logical_inodes: 2 }] }) },
      { method: 'GET', path: '/v1/git-projects/proj_1/workspaces', respond: () => ({ json: [{ id: 'jfgw_1', state: 'ready' }] }) },
      { method: 'GET', path: '/v1/git-projects/proj_1/merges', respond: () => ({ json: [{ id: 'jfgm_1', state: 'conflicted', conflict_code: 'git_conflict' }] }) },
      { method: 'POST', path: '/v1/git-projects/proj_1/usage/reconcile', respond: () => ({ json: { project_id: 'proj_1', operation: { id: 'op_git_usage', kind: 'git_project_usage', state: 'dispatched' } } }) },
      { method: 'DELETE', path: '/v1/git-projects/proj_1', respond: () => ({ json: { project_id: 'proj_1', operation: { id: 'op_git_project_delete', kind: 'git_project_delete', state: 'dispatched' } } }) },
      { method: 'POST', path: '/v1/volumes/vol_j/git/workspaces', respond: () => ({ json: { workspace_id: 'jfgw_1', operation: { id: 'op_create', kind: 'git_workspace_create', state: 'dispatched' } } }) },
      { method: 'GET', path: '/v1/git-workspaces/jfgw_1', respond: () => ({ json: { id: 'jfgw_1', state: 'ready' } }) },
      { method: 'GET', path: '/v1/git-workspaces/jfgw_1/status', respond: () => ({ status: 503, json: { error: 'Git workspace read did not complete within the bounded host wait', code: 'git_read_unavailable' } }) },
      { method: 'GET', path: /\/v1\/git-workspaces\/jfgw_1\/(diff|log|branches)/, respond: ({ path }) => ({ json: { [path.split('/').at(-1)!]: 'safe output' } }) },
      { method: 'GET', path: '/v1/git-workspaces/jfgw_1/checkpoints', respond: () => ({ json: [{ id: 'jfgcp_1', state: 'ready' }] }) },
      { method: 'POST', path: '/v1/git-workspaces/jfgw_1/checkpoints', respond: () => ({ json: { checkpoint_id: 'jfgcp_1', operation: { id: 'op_checkpoint', kind: 'git_checkpoint', state: 'dispatched' } } }) },
      { method: 'POST', path: '/v1/git-workspaces/jfgw_1/restore', respond: () => ({ json: { checkpoint_id: 'jfgcp_1', operation: { id: 'op_restore', kind: 'git_restore', state: 'dispatched' } } }) },
      { method: 'DELETE', path: '/v1/git-workspaces/jfgw_1', respond: () => ({ json: { operation: { id: 'op_delete', kind: 'git_workspace_delete', state: 'dispatched' } } }) },
      { method: 'POST', path: '/v1/git-projects/proj_1/merge', respond: () => ({ json: { merge_id: 'jfgm_1', operation: { id: 'op_merge', kind: 'git_merge', state: 'dispatched' } } }) },
    ]);
    const { client, close } = await connectServer(pt(mock.fetch), { permissions: ALL_PERMISSIONS });
    for (const name of ['volume_git_projects_list', 'volume_git_project_workspaces', 'volume_git_project_merges', 'volume_git_project_usage_reconcile', 'volume_git_project_delete', 'volume_git_workspace_create', 'volume_git_workspace_get', 'volume_git_workspace_status', 'volume_git_workspace_diff', 'volume_git_workspace_log', 'volume_git_workspace_branches', 'volume_git_workspace_checkpoints', 'volume_git_workspace_checkpoint', 'volume_git_workspace_restore', 'volume_git_workspace_delete', 'volume_git_project_merge']) {
      expect((await client.listTools()).tools.map((tool) => tool.name)).toContain(name);
    }
    const listed = await callTool(client, 'volume_git_projects_list', {});
    expect(listed.isError, listed.text).toBeFalsy();
    expect((await callTool(client, 'volume_git_project_workspaces', { project_id: 'proj_1' })).isError).toBeFalsy();
    expect((await callTool(client, 'volume_git_project_merges', { project_id: 'proj_1' })).isError).toBeFalsy();
    expect((await callTool(client, 'volume_git_project_usage_reconcile', { project_id: 'proj_1', idempotency_key: '00000000-0000-4000-8000-000000000009' })).isError).toBeFalsy();
    expect((await callTool(client, 'volume_git_project_delete', { project_id: 'proj_1', idempotency_key: '00000000-0000-4000-8000-000000000019' })).isError).toBeFalsy();
    expect((await callTool(client, 'volume_git_workspace_create', { volume_id: 'vol_j', project_id: 'proj_1', sandbox_id: 'sbx_1', branch: 'feature', idempotency_key: '00000000-0000-4000-8000-000000000010' })).isError).toBeFalsy();
    expect((await callTool(client, 'volume_git_workspace_get', { workspace_id: 'jfgw_1' })).isError).toBeFalsy();
    const status = await callTool(client, 'volume_git_workspace_status', { workspace_id: 'jfgw_1' });
    expect(status.isError, status.text).toBeTruthy();
    expect(status.text).toContain('git_read_unavailable');
    expect(JSON.stringify(status.structuredContent) ?? '').not.toContain('command_id');
    for (const mode of ['diff', 'log', 'branches']) expect((await callTool(client, `volume_git_workspace_${mode}`, { workspace_id: 'jfgw_1' })).isError).toBeFalsy();
    expect((await callTool(client, 'volume_git_workspace_checkpoints', { workspace_id: 'jfgw_1' })).isError).toBeFalsy();
    expect((await callTool(client, 'volume_git_workspace_checkpoint', { workspace_id: 'jfgw_1', message: 'checkpoint', idempotency_key: '00000000-0000-4000-8000-000000000011' })).isError).toBeFalsy();
    expect((await callTool(client, 'volume_git_workspace_restore', { workspace_id: 'jfgw_1', checkpoint_id: 'jfgcp_1', idempotency_key: '00000000-0000-4000-8000-000000000012' })).isError).toBeFalsy();
    expect((await callTool(client, 'volume_git_workspace_delete', { workspace_id: 'jfgw_1', retention_days: 0, idempotency_key: '00000000-0000-4000-8000-000000000013' })).isError).toBeFalsy();
    expect((await callTool(client, 'volume_git_project_merge', { project_id: 'proj_1', source_branch: 'feature', target_branch: 'main', idempotency_key: '00000000-0000-4000-8000-000000000014' })).isError).toBeFalsy();
    for (const call of mock.calls.filter((call) => call.method !== 'GET')) expect(call.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(mock.calls)).not.toContain('remote');
    expect(JSON.stringify(mock.calls)).not.toContain('gitdir');
    await close();
  });

  describe('idempotency keys', () => {
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const juicefsCreate = { json: { id: 'vol_j', name: 'data', type: 'shared', driver: 'juicefs', size_gb: 4, inode_quota: 1000, state: 'pending', operation_id: 'op_c' } };

    it('generates a key when the agent passes none, sends it, and returns it', async () => {
      const mock = routeMock([
        { method: 'POST', path: '/v1/volumes', respond: () => juicefsCreate },
        { method: 'POST', path: '/v1/volumes/vol_j/resize', respond: () => ({ json: { id: 'op_r', operation_id: 'op_r', kind: 'resize', state: 'dispatched' } }) },
      ]);
      const { client, close } = await connectServer(pt(mock.fetch), { permissions: ALL_PERMISSIONS });
      const created = await callTool(client, 'volume_create', { name: 'data', type: 'shared', driver: 'juicefs', size_gb: 4, inode_quota: 1000 });
      const resized = await callTool(client, 'volume_resize', { volume_id: 'vol_j', size_gib: 8 });
      expect(created.isError).toBeFalsy();
      expect(resized.isError).toBeFalsy();
      const keys = mock.calls.map((c) => c.headers['idempotency-key']);
      expect(keys).toHaveLength(2);
      for (const k of keys) expect(k).toMatch(UUID);
      expect(keys[0]).not.toBe(keys[1]);
      expect(created.structuredContent!.idempotency_key).toBe(keys[0]);
      expect(resized.structuredContent!.idempotency_key).toBe(keys[1]);
      expect(created.text).toContain(`retry key ${keys[0]}`);
      await close();
    });

    it('sends a supplied key verbatim', async () => {
      const mock = routeMock([{ method: 'POST', path: '/v1/volumes', respond: () => juicefsCreate }]);
      const { client, close } = await connectServer(pt(mock.fetch), { permissions: ALL_PERMISSIONS });
      const key = '00000000-0000-4000-8000-0000000000aa';
      const created = await callTool(client, 'volume_create', { name: 'data', type: 'shared', driver: 'juicefs', size_gb: 4, inode_quota: 1000, idempotency_key: key });
      expect(mock.calls[0].headers['idempotency-key']).toBe(key);
      expect(created.structuredContent!.idempotency_key).toBe(key);
      await close();
    });

    it('surfaces the generated key on a failed mutation so a retry can resend it', async () => {
      const mock = routeMock([
        { method: 'POST', path: '/v1/volumes', respond: ({ hit }) => (hit === 0 ? { status: 503, json: { error: 'upstream reset', code: 'unavailable' } } : juicefsCreate) },
      ]);
      const { client, close } = await connectServer(pt(mock.fetch), { permissions: ALL_PERMISSIONS });
      const args = { name: 'data', type: 'shared', driver: 'juicefs', size_gb: 4, inode_quota: 1000 };
      const failed = await callTool(client, 'volume_create', args);
      expect(failed.isError).toBe(true);
      const key = mock.calls[0].headers['idempotency-key'];
      expect(key).toMatch(UUID);
      expect(mock.calls).toHaveLength(1); // no automatic retry
      expect(failed.structuredContent!.idempotency_key).toBe(key);
      expect(failed.text).toContain(`idempotency_key: ${key}`);
      const retried = await callTool(client, 'volume_create', { ...args, idempotency_key: key });
      expect(retried.isError).toBeFalsy();
      expect(mock.calls[1].headers['idempotency-key']).toBe(key);
      await close();
    });

    it('a failed read carries no key; only a mutation request does', async () => {
      const mock = routeMock([
        { method: 'GET', path: '/v1/volumes/vol_gone', respond: () => ({ status: 404, json: { error: 'volume not found', code: 'not_found' } }) },
      ]);
      const { client, close } = await connectServer(pt(mock.fetch), { permissions: ALL_PERMISSIONS });
      const failed = await callTool(client, 'volume_get', { volume_id: 'vol_gone' });
      expect(failed.isError).toBe(true);
      expect(mock.calls[0].headers['idempotency-key']).toBeUndefined();
      expect(failed.structuredContent?.idempotency_key).toBeUndefined();
      expect(failed.text).not.toContain('idempotency_key');
      await close();
    });
  });
});
