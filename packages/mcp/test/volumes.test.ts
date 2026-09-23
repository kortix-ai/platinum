// Volume MCP parity: drive the published tools over real MCP transport and
// prove the new /v1/volumes wire shapes (bodies, query params, mount routes)
// come out of the SDK unchanged.
import { describe, expect, it } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { ALL_PERMISSIONS } from '../src/server.js';
import { callTool, connectServer, routeMock } from './helpers.js';

const pt = (fetch: typeof globalThis.fetch) => new Platinum({ token: 'x', apiUrl: 'http://mock', fetch });
const vol = (over: Record<string, unknown> = {}) => ({
  id: 'vol_1', name: 'project', status: 'ready', size_gib: 20, used_bytes: null, created_at: '2026-09-23T00:00:00Z', ...over,
});
const mnt = (over: Record<string, unknown> = {}) => ({
  volume_id: 'vol_1', sandbox_id: 'sbx_1', mount_path: '/mnt/project', read_only: true, sub_path: 'alice', status: 'attached', ...over,
});
const snap = (over: Record<string, unknown> = {}) => ({
  id: 'vsnap_1', name: 'before', volume_id: 'vol_1', status: 'ready', created_at: '2026-09-23T00:00:00Z', ...over,
});

describe('volume tools', () => {
  it('forwards volume mounts at sandbox creation', async () => {
    const mock = routeMock([
      { method: 'POST', path: '/v1/sandboxes', respond: () => ({ json: { id: 'sbx_mix', state: 'running', host_id: 'host_1' } }) },
      { method: 'GET', path: '/v1/sandboxes/sbx_mix', respond: () => ({ json: { id: 'sbx_mix', state: 'running', region: 'fr-par' } }) },
    ]);
    const { client, close } = await connectServer(pt(mock.fetch), { permissions: ALL_PERMISSIONS });
    const result = await callTool(client, 'sandbox_create', {
      template: 'pt-base',
      volumes: [
        { volume: 'vol_1', mount_path: '/mnt/data' },
        { volume: 'datasets', mount_path: '/mnt/ro', read_only: true, sub_path: 'alice' },
      ],
    });
    expect(result.isError, result.text).toBeFalsy();
    expect((mock.calls[0].body as any).volumes).toEqual([
      { volume: 'vol_1', mount_path: '/mnt/data' },
      { volume: 'datasets', mount_path: '/mnt/ro', read_only: true, sub_path: 'alice' },
    ]);
    expect((mock.calls[0].body as any).volume_ids).toBeUndefined();
    await close();
  });

  it('drives the lifecycle, mounts, snapshots, and files on the /v1/volumes routes', async () => {
    const mock = routeMock([
      // 202 creating, then the poll sees it ready.
      { method: 'POST', path: '/v1/volumes', respond: () => ({ status: 202, json: vol({ status: 'creating' }) }) },
      { method: 'GET', path: '/v1/volumes', respond: () => ({ json: { volumes: [vol()] } }) },
      { method: 'GET', path: '/v1/volumes/vol_1', respond: () => ({ json: vol() }) },
      { method: 'PATCH', path: '/v1/volumes/vol_1', respond: ({ body }) => ({ json: vol({ name: body.name ?? 'project', size_gib: body.size_gib ?? 20 }) }) },
      { method: 'POST', path: '/v1/volumes/vol_1/mounts', respond: () => ({ json: mnt() }) },
      { method: 'GET', path: '/v1/volumes/vol_1/mounts', respond: () => ({ json: { mounts: [mnt()] } }) },
      { method: 'DELETE', path: '/v1/volumes/vol_1/mounts/sbx_1', respond: () => ({ status: 204 }) },
      { method: 'POST', path: '/v1/volumes/vol_1/snapshots', respond: () => ({ status: 201, json: snap() }) },
      { method: 'GET', path: '/v1/volumes/vol_1/snapshots', respond: () => ({ json: { snapshots: [snap()] } }) },
      { method: 'DELETE', path: '/v1/volumes/vol_1/snapshots/vsnap_1', respond: () => ({ status: 204 }) },
      { method: 'GET', path: '/v1/volumes/vol_1/files', respond: () => ({ json: { entries: [
        { path: 'alice', type: 'directory', size: 0, mtime: '2026-09-23T00:00:00Z' },
        { path: 'alice/readme.md', type: 'file', size: 2, mtime: '2026-09-23T00:00:00Z' },
      ] } }) },
      { method: 'GET', path: '/v1/volumes/vol_1/files/content', respond: () => ({ raw: 'ok', headers: { 'content-length': '2', etag: '"e1"' } }) },
      { method: 'PUT', path: '/v1/volumes/vol_1/files', respond: () => ({ status: 201, json: { path: 'alice/readme.md', size_bytes: 2 } }) },
      { method: 'DELETE', path: '/v1/volumes/vol_1/files', respond: () => ({ status: 204 }) },
      { method: 'POST', path: '/v1/volumes/vol_1/files/copy', respond: () => ({ status: 204 }) },
      { method: 'DELETE', path: '/v1/volumes/vol_1', respond: () => ({ status: 204 }) },
    ]);
    const { client, close } = await connectServer(pt(mock.fetch), { permissions: ALL_PERMISSIONS });
    const ok = async (name: string, args: Record<string, unknown>) => {
      const r = await callTool(client, name, args);
      expect(r.isError, `${name}: ${r.text}`).toBeFalsy();
      return r;
    };

    const created = await ok('volume_create', { name: 'project', size_gib: 20 });
    expect(created.structuredContent!.volume).toMatchObject({ id: 'vol_1', status: 'ready' });
    expect((await ok('volume_list', {})).structuredContent!.volumes).toHaveLength(1);
    expect((await ok('volume_rename', { volume_id: 'vol_1', name: 'renamed' })).structuredContent!.volume.name).toBe('renamed');
    expect((await ok('volume_resize', { volume_id: 'vol_1', size_gib: 40 })).structuredContent!.volume.size_gib).toBe(40);
    const mounted = await ok('volume_attach', { volume_id: 'vol_1', sandbox_id: 'sbx_1', mount_path: '/mnt/project', read_only: true, sub_path: 'alice' });
    expect(mounted.structuredContent!.mount).toMatchObject({ sandbox_id: 'sbx_1', status: 'attached' });
    expect((await ok('volume_attachments', { volume_id: 'vol_1' })).structuredContent!.mounts).toHaveLength(1);
    expect((await ok('volume_snapshot_create', { volume_id: 'vol_1', name: 'before' })).structuredContent!.snapshot.id).toBe('vsnap_1');
    expect((await ok('volume_snapshots_list', { volume_id: 'vol_1' })).structuredContent!.snapshots).toHaveLength(1);
    await ok('volume_snapshot_delete', { volume_id: 'vol_1', snapshot_id: 'vsnap_1' });
    expect((await ok('volume_files_list', { volume_id: 'vol_1', path: 'alice', recursive: true })).structuredContent!.entries).toHaveLength(2);
    await ok('volume_file_upload', { volume_id: 'vol_1', path: 'alice/readme.md', content: 'ok' });
    const downloaded = await ok('volume_file_download', { volume_id: 'vol_1', path: 'alice/readme.md', offset: 0, length: 2 });
    expect(downloaded.structuredContent).toMatchObject({ content: 'ok', size_bytes: 2, etag: '"e1"' });
    await ok('volume_file_copy', { volume_id: 'vol_1', source_path: ['a', 'b'], destination_path: 'dir', recursive: true });
    await ok('volume_file_delete', { volume_id: 'vol_1', path: 'alice', recursive: true });
    await ok('volume_detach', { volume_id: 'vol_1', sandbox_id: 'sbx_1', mount_path: '/mnt/project' });
    await ok('volume_delete', { volume_id: 'vol_1' });

    const find = (method: string, path: string) => mock.calls.find((c) => c.method === method && c.path === path)!;
    expect(find('POST', '/v1/volumes').body).toEqual({ name: 'project', size_gib: 20, if_exists: 'error' });
    expect(mock.calls.filter((c) => c.method === 'PATCH').map((c) => c.body)).toEqual([{ name: 'renamed' }, { size_gib: 40 }]);
    expect(find('POST', '/v1/volumes/vol_1/mounts').body).toEqual({ sandbox_id: 'sbx_1', mount_path: '/mnt/project', read_only: true, sub_path: 'alice' });
    expect(find('POST', '/v1/volumes/vol_1/snapshots').body).toEqual({ name: 'before' });
    expect(find('GET', '/v1/volumes/vol_1/files').query).toEqual({ path: 'alice', recursive: 'true' });
    expect(find('GET', '/v1/volumes/vol_1/files/content').headers.range).toBe('bytes=0-1');
    expect(find('POST', '/v1/volumes/vol_1/files/copy').body).toEqual({ src_paths: ['a', 'b'], dst: 'dir', recursive: true });
    expect(find('DELETE', '/v1/volumes/vol_1/files')).toMatchObject({ query: { path: 'alice', recursive: 'true' }, body: undefined });
    expect(find('DELETE', '/v1/volumes/vol_1/mounts/sbx_1').query).toEqual({ mount_path: '/mnt/project' });
    // None of the retired routes is ever reached.
    expect(mock.calls.some((c) => /\/(attach|detach|resize|by-name|files\/download|presign)\b/.test(c.path))).toBe(false);
    await close();
  });

  it('explains volume errors in volume terms, never as a missing sandbox', async () => {
    const mock = routeMock([
      { method: 'GET', path: '/v1/volumes/gone', respond: () => ({ status: 404, json: { error: 'volume not found', code: 'not_found' } }) },
      { method: 'DELETE', path: '/v1/volumes/busy', respond: () => ({ status: 409, json: { error: 'the volume is mounted', code: 'in_use' } }) },
      { method: 'POST', path: '/v1/volumes', respond: () => ({ status: 413, json: { error: 'over quota', code: 'quota_exceeded', limit: 100, requested: 200 } }) },
    ]);
    const { client, close } = await connectServer(pt(mock.fetch), { permissions: ALL_PERMISSIONS });
    const missing = await callTool(client, 'volume_get', { volume_id: 'gone' });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('volume_list');
    expect(missing.text).not.toContain('Sandbox');
    const inUse = await callTool(client, 'volume_delete', { volume_id: 'busy' });
    expect(inUse.text).toContain('volume_detach');
    const quota = await callTool(client, 'volume_create', { name: 'big', size_gib: 200 });
    expect(quota.text).toContain('limit 100, requested 200');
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

  describe('idempotency keys on durable operations', () => {
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const receipt = { json: { id: 'op_u', operation_id: 'op_u', kind: 'usage_reconcile', state: 'dispatched' } };

    it('generates a key, returns it on failure, and resends a supplied one verbatim', async () => {
      const mock = routeMock([
        { method: 'POST', path: '/v1/volumes/vol_j/usage/reconcile', respond: ({ hit }) => (hit === 0 ? { status: 503, json: { error: 'upstream reset', code: 'unavailable' } } : receipt) },
      ]);
      const { client, close } = await connectServer(pt(mock.fetch), { permissions: ALL_PERMISSIONS });
      const failed = await callTool(client, 'volume_usage_reconcile', { volume_id: 'vol_j' });
      expect(failed.isError).toBe(true);
      const key = mock.calls[0].headers['idempotency-key'];
      expect(key).toMatch(UUID);
      expect(mock.calls).toHaveLength(1); // no automatic retry
      expect(failed.structuredContent!.idempotency_key).toBe(key);
      expect(failed.text).toContain(`idempotency_key: ${key}`);
      const retried = await callTool(client, 'volume_usage_reconcile', { volume_id: 'vol_j', idempotency_key: key });
      expect(retried.isError).toBeFalsy();
      expect(mock.calls[1].headers['idempotency-key']).toBe(key);
      expect(retried.structuredContent!.idempotency_key).toBe(key);
      await close();
    });

    it('a failed read carries no key', async () => {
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
