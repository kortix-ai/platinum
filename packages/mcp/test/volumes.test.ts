// Shared Volume MCP parity: drive the published tools over real MCP transport
// and prove paths/modes remain on the wire (no raw fetch bypasses the SDK).
import { describe, expect, it } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { ALL_PERMISSIONS } from '../src/server.js';
import { callTool, connectServer, routeMock } from './helpers.js';

const pt = (fetch: typeof globalThis.fetch) => new Platinum({ token: 'x', apiUrl: 'http://mock', fetch });

describe('Shared Volume tools', () => {
  it('creates, attaches RO subpath, lists files, and mints a bounded presign through the SDK', async () => {
    const mock = routeMock([
      { method: 'POST', path: '/v1/volumes', respond: () => ({ json: { id: 'vol_1', name: 'project', type: 'shared', size_gb: 20, state: 'available' } }) },
      { method: 'POST', path: '/v1/volumes/vol_1/attach', respond: () => ({ json: { id: 'vatt_1', volume_id: 'vol_1', sandbox_id: 'sbx_1', mount_path: '/mnt/project', subpath: 'alice', mode: 'ro', state: 'attached' } }) },
      { method: 'GET', path: '/v1/volumes/vol_1/files', respond: () => ({ json: { path: 'alice', entries: [{ path: 'alice/readme.md', name: 'readme.md', type: 'file', size_bytes: 2 }], next_cursor: null } }) },
      { method: 'POST', path: '/v1/volumes/vol_1/files/presign', respond: () => ({ json: { path: 'alice/model.bin', operation: 'upload', url: 'https://signed.example/upload', expires_in: 900 } }) },
    ]);
    const { client, close } = await connectServer(pt(mock.fetch), { permissions: ALL_PERMISSIONS });
    expect((await callTool(client, 'volume_create', { name: 'project', type: 'shared', size_gb: 20 })).isError).toBeFalsy();
    expect((await callTool(client, 'volume_attach', { volume_id: 'vol_1', sandbox_id: 'sbx_1', mount_path: '/mnt/project', subpath: 'alice', mode: 'ro' })).isError).toBeFalsy();
    expect((await callTool(client, 'volume_files_list', { volume_id: 'vol_1', path: 'alice' })).structuredContent!.entries).toHaveLength(1);
    const signed = await callTool(client, 'volume_file_presign', { volume_id: 'vol_1', path: 'alice/model.bin', operation: 'upload', expires_in: 900 });
    expect(signed.structuredContent!.url).toBe('https://signed.example/upload');

    expect(mock.calls[0].body).toEqual({ name: 'project', type: 'shared', size_gb: 20 });
    expect(mock.calls[1].body).toEqual({ sandbox_id: 'sbx_1', mount_path: '/mnt/project', subpath: 'alice', mode: 'ro' });
    expect(mock.calls[3].body).toEqual({ path: 'alice/model.bin', operation: 'upload', expires_in: 900 });
    await close();
  });

  it('registers only sandbox-bound attach/detach volume capabilities in a confined session', async () => {
    const mock = routeMock([]);
    const { client, close } = await connectServer(pt(mock.fetch), { permissions: ALL_PERMISSIONS, confinedSandboxId: 'sbx_only' });
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names.filter((name) => name.startsWith('volume_')).sort()).toEqual(['volume_attach', 'volume_detach']);
    await close();
  });
});
