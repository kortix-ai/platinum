// Volume tools: each error names the object that is actually wrong, byte caps
// count bytes, reads page and never hand an agent binary as text, and
// missing_ok does not report a deletion that did not happen.
import { describe, it, expect } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, callTool } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';

const VOL = { id: 'vol_01J0000000000000000000000A', name: 'data', temporary: false, head_commit_id: 'vc_1', sync_mode: 'drive' };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A volume holding `files`; a 404 per unknown commit, tag, mount or volume, as the API answers. */
function api(files: Record<string, Uint8Array>) {
  const calls: string[] = [];
  const fetch = (async (url: any, init?: any) => {
    const u = new URL(String(url));
    const method = init?.method ?? 'GET';
    const p = u.pathname;
    calls.push(`${method} ${p}`);
    if (p === '/v1/volumes/gone') return json(404, { code: 'volume_not_found', error: 'volume not found' });
    if (p.endsWith('/restore') || p.endsWith('/fork')) return json(404, { code: 'not_found', error: 'commit not found' });
    if (u.searchParams.get('at') === 'nope') return json(404, { code: 'not_found', error: 'commit nope not found' });
    if (p === '/v1/sandboxes/sbx_1/volumes') return json(200, { mounts: [{ id: 'vm_1', mount_path: '/data' }] });
    if (p.endsWith('/files/stat')) {
      const f = files[u.searchParams.get('path')!];
      return f ? json(200, { path: u.searchParams.get('path'), type: 'file', size: f.length, mtime: 0, mode: 0o644, commit_id: 'vc_1' })
        : json(404, { code: 'path_not_found', error: 'no such path' });
    }
    if (p.endsWith('/files/content') && method === 'GET') {
      const f = files[u.searchParams.get('path')!];
      const m = /bytes=(\d+)-(\d*)/.exec(new Headers(init?.headers).get('range') ?? '');
      const body = m ? f.subarray(Number(m[1]), m[2] ? Number(m[2]) + 1 : undefined) : f;
      return new Response(body, { status: m ? 206 : 200 });
    }
    if (p.endsWith('/files') && method === 'GET') {
      return json(200, { entries: [{ path: '/a', type: 'file', size: 1, mtime: 0 }], next_cursor: '/a', commit_id: 'vc_7' });
    }
    if (method === 'DELETE' && p.startsWith('/v1/volumes/')) return new Response(null, { status: 204 });
    return json(200, VOL);
  }) as typeof globalThis.fetch;
  return { pt: new Platinum({ token: 'x', apiUrl: 'http://mock', fetch }), calls };
}

describe('volume tools', () => {
  it('an unknown commit or mount is named as such, never as a missing sandbox', async () => {
    const { client, close } = await connectServer(api({}).pt, { permissions: ALL_PERMISSIONS });
    for (const [tool, args] of [
      ['volume_restore', { volume: 'data', ref: 'nope' }],
      ['volume_fork', { volume: 'data', name: 'f', at: 'nope' }],
      ['volume_ls', { volume: 'data', at: 'nope' }],
    ] as const) {
      const r = await callTool(client, tool, args);
      expect(r.isError).toBe(true);
      expect(r.text).toContain('Commit or tag not found');
      expect(r.text).not.toMatch(/sandbox/i);
    }
    const r = await callTool(client, 'sandbox_volume_commit', { sandbox_id: 'sbx_1', mount_path: '/nope' });
    expect(r.text).toContain('No volume is mounted at /nope');
    expect(r.text).toContain('/data');
    await close();
  });

  it('volume_write caps UTF-8 bytes, not characters', async () => {
    const m = api({});
    const { client, close } = await connectServer(m.pt, { permissions: ALL_PERMISSIONS });
    const r = await callTool(client, 'volume_write', { volume: 'data', path: '/cjk.txt', content: '字'.repeat(400_000) });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('1200000 bytes');
    expect(m.calls.some((c) => c.startsWith('PUT'))).toBe(false);
    await close();
  });

  it('volume_read pages, and returns binary as base64', async () => {
    const text = new TextEncoder().encode('é'.repeat(30_000));   // 60,000 bytes, 2 per char
    const bin = new Uint8Array([104, 105, 0, 1, 2]);
    const { client, close } = await connectServer(api({ '/t.txt': text, '/b.bin': bin }).pt, { permissions: ALL_PERMISSIONS });
    const r1 = await callTool(client, 'volume_read', { volume: 'data', path: '/t.txt', length: 7 });
    expect(r1.structuredContent!.content).toBe('ééé');            // never splits a character
    expect(r1.structuredContent!.next_offset).toBe(6);
    const r2 = await callTool(client, 'volume_read', { volume: 'data', path: '/t.txt', offset: 59_998 });
    expect(r2.structuredContent!.content).toBe('é');
    expect(r2.structuredContent!.next_offset).toBeNull();
    const b = await callTool(client, 'volume_read', { volume: 'data', path: '/b.bin' });
    expect(b.structuredContent!.encoding).toBe('base64');
    expect(Buffer.from(b.structuredContent!.content, 'base64')).toEqual(Buffer.from(bin));
    await close();
  });

  it('volume_ls hands back a cursor and the commit to pin it to', async () => {
    const { client, close } = await connectServer(api({}).pt, { permissions: ALL_PERMISSIONS });
    const r = await callTool(client, 'volume_ls', { volume: 'data', limit: 1 });
    expect(r.structuredContent).toMatchObject({ next_cursor: '/a', commit_id: 'vc_7' });
    await close();
  });

  it('volume_delete with missing_ok on a missing volume deletes nothing', async () => {
    const { client, close } = await connectServer(api({}).pt, { permissions: ALL_PERMISSIONS });
    const r = await callTool(client, 'volume_delete', { volume: 'gone', missing_ok: true });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent!.deleted).toBe(false);
    await close();
  });
});
