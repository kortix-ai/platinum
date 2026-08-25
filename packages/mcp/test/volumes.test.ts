// Shared Volume MCP parity: drive the published tools over real MCP transport
// and prove paths/modes remain on the wire (no raw fetch bypasses the SDK).
import { describe, expect, it } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { ALL_PERMISSIONS } from '../src/server.js';
import { callTool, connectServer, routeMock } from './helpers.js';

const pt = (fetch: typeof globalThis.fetch) => new Platinum({ token: 'x', apiUrl: 'http://mock', fetch });

describe('Shared Volume tools', () => {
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
      { method: 'GET', path: '/v1/volumes/vol_1/files', respond: () => ({ json: { path: 'alice', entries: [{ path: 'alice/readme.md', name: 'readme.md', type: 'file', size_bytes: 2 }], next_cursor: null } }) },
      { method: 'PUT', path: '/v1/volumes/vol_1/files', respond: () => ({ json: { path: 'alice/readme.md', size_bytes: 2 } }) },
      { method: 'GET', path: '/v1/volumes/vol_1/files/download', respond: () => ({ raw: 'ok', headers: { 'content-length': '2' } }) },
      { method: 'POST', path: '/v1/volumes/vol_1/files/presign', respond: () => ({ json: { path: 'alice/model.bin', operation: 'download', url: 'https://signed.example/download', expires_in: 900 } }) },
    ]);
    const { client, close } = await connectServer(pt(mock.fetch), { permissions: ALL_PERMISSIONS });
    expect((await callTool(client, 'volume_create', { name: 'project', type: 'shared', size_gb: 20 })).isError).toBeFalsy();
    expect((await callTool(client, 'volume_rename', { volume_id: 'vol_1', name: 'renamed' })).isError).toBeFalsy();
    expect((await callTool(client, 'volume_attach', { volume_id: 'vol_1', sandbox_id: 'sbx_1', mount_path: '/mnt/project', subpath: 'alice', mode: 'ro' })).isError).toBeFalsy();
    expect((await callTool(client, 'volume_snapshot_create', { volume_id: 'vol_1' })).structuredContent!.snapshot.id).toBe('vsnap_1');
    expect((await callTool(client, 'volume_snapshots_list', { volume_id: 'vol_1' })).structuredContent!.snapshots).toHaveLength(1);
    expect((await callTool(client, 'volume_snapshot_restore', { volume_id: 'vol_1', snapshot_id: 'vsnap_1' })).isError).toBeFalsy();
    expect((await callTool(client, 'volume_snapshot_delete', { volume_id: 'vol_1', snapshot_id: 'vsnap_1' })).isError).toBeFalsy();
    expect((await callTool(client, 'volume_files_list', { volume_id: 'vol_1', path: 'alice' })).structuredContent!.entries).toHaveLength(1);
    const signed = await callTool(client, 'volume_file_presign', { volume_id: 'vol_1', path: 'alice/model.bin', operation: 'download', expires_in: 900 });
    expect(signed.structuredContent!.url).toBe('https://signed.example/download');
    expect((await callTool(client, 'volume_file_upload', { volume_id: 'vol_1', path: 'alice/readme.md', content: 'ok' })).isError).toBeFalsy();
    const downloaded = await callTool(client, 'volume_file_download', { volume_id: 'vol_1', path: 'alice/readme.md' });
    expect(downloaded.structuredContent!.content).toBe('ok');
    expect((await callTool(client, 'volume_delete', { volume_id: 'vol_1' })).isError).toBeFalsy();

    expect(mock.calls[0].body).toEqual({ name: 'project', type: 'shared', size_gb: 20 });
    expect(mock.calls[1].body).toEqual({ name: 'renamed' });
    expect(mock.calls[2].body).toEqual({ sandbox_id: 'sbx_1', mount_path: '/mnt/project', subpath: 'alice', mode: 'ro' });
    expect(mock.calls.find((c) => c.path.endsWith('/presign'))?.body).toEqual({ path: 'alice/model.bin', operation: 'download', expires_in: 900 });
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
      volume_id: 'vol_local', sandbox_id: 'sbx_1', mount_path: '/mnt/local', mode: 'rw',
    });
    expect(attached.isError).toBeFalsy();
    expect(attached.structuredContent!.attachment).toMatchObject({
      id: 'vol_local', attachment_id: 'vol_local', sandbox_id: 'sbx_1', mount_path: '/mnt/local',
    });
    expect(attached.content[0]).toMatchObject({ type: 'text' });
    expect((attached.content[0] as { text: string }).text).toContain('attachment vol_local');

    const detached = await callTool(client, 'volume_detach', { volume_id: 'vol_local' });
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
    const downloadMock = routeMock([{ method: 'POST', path: '/v1/volumes/vol_1/files/presign', respond: () => ({ json: { path: 'x', operation: 'download', url: 'https://signed.example/get', expires_in: 60 } }) }]);
    const read = await connectServer(pt(downloadMock.fetch), { permissions: ['read'] });
    expect((await callTool(read.client, 'volume_file_presign', { volume_id: 'vol_1', path: 'x', operation: 'download', expires_in: 60 })).isError).toBeFalsy();
    expect((await callTool(read.client, 'volume_file_presign', { volume_id: 'vol_1', path: 'x', operation: 'upload', expires_in: 60 })).isError).toBe(true);
    await read.close();

    const write = await connectServer(pt(routeMock([]).fetch), { permissions: ['write'] });
    expect((await write.client.listTools()).tools.map((tool) => tool.name)).not.toContain('volume_file_presign');
    await write.close();
  });
});
