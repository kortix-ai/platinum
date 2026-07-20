// T5 — fs_stat / fs_mkdir / fs_delete (C1).
// stat answers exists:false instead of erroring on a missing path; delete is
// idempotent and refuses the core rootfs paths (footgun guard, pre-SDK); all
// three are sandbox-bound and confined. Pure-TS via routeMock/connectServer.
// (T5.4 mkdir -p semantics and T5.8 full lifecycle are live E2E — needs KVM.)

import { describe, it, expect } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, callTool, routeMock, type Route } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';

const pt = (f: typeof fetch) => new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: f });
const S = 'sbx1';
const A = 'sbx_A';
const STAT = /^\/v1\/sandboxes\/[^/]+\/files\/stat$/;
const MKDIR = /^\/v1\/sandboxes\/[^/]+\/files\/mkdir$/;
const FILES = /^\/v1\/sandboxes\/[^/]+\/files$/;
const GET_S = `/v1/sandboxes/${S}`;

describe('T5 fs_stat', () => {
  it('T5.1 stat 200 → exists:true, mode_octal 0644, mtime passthrough', async () => {
    const m = routeMock([{ method: 'GET', path: STAT, respond: () => ({ json: { size: 5, mode: 0o100644, mtime: 1_710_000_000_000, is_dir: false } }) }]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'fs_stat', { sandbox_id: S, path: '/f' });
    const sc = res.structuredContent!;
    expect(res.isError).toBeFalsy();
    expect(sc.exists).toBe(true);
    expect(sc.size).toBe(5);
    expect(sc.mode_octal).toBe('0644');
    expect(sc.mtime_ms).toBe(1_710_000_000_000);
    expect(sc.is_dir).toBe(false);
    await close();
  });

  it('T5.2 stat 404 file-level → exists:false NOT isError; sandbox_not_found → isError', async () => {
    const mFile = routeMock([{ method: 'GET', path: STAT, respond: () => ({ status: 404, json: { error: 'open /x: no such file', code: 'path_not_found' } }) }]);
    const c1 = await connectServer(pt(mFile.fetch));
    const r1 = await callTool(c1.client, 'fs_stat', { sandbox_id: S, path: '/x' });
    expect(r1.isError).toBeFalsy();
    expect(r1.structuredContent!.exists).toBe(false);
    expect(r1.structuredContent!.size).toBeNull();
    await c1.close();

    const mSbx = routeMock([{ method: 'GET', path: STAT, respond: () => ({ status: 404, json: { error: 'gone', code: 'sandbox_not_found' } }) }]);
    const c2 = await connectServer(pt(mSbx.fetch));
    const r2 = await callTool(c2.client, 'fs_stat', { sandbox_id: S, path: '/x' });
    expect(r2.isError).toBe(true);
    await c2.close();
  });

  it('T5.3 stat on a stopped box (409 + GET stopped) → isError, never starts it', async () => {
    const m = routeMock([
      { method: 'GET', path: STAT, respond: () => ({ status: 409, json: { error: 'not running', code: 'sandbox_not_running' } }) },
      { method: 'GET', path: GET_S, respond: () => ({ json: { state: 'stopped' } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'fs_stat', { sandbox_id: S, path: '/f' });
    expect(res.isError).toBe(true);
    expect(m.countPath('POST', '/start')).toBe(0); // read tools never start a box
    await close();
  });
});

describe('T5 fs_mkdir', () => {
  it('mkdir 200 → created:true (pure-TS happy path; -p semantics verified live in T5.4)', async () => {
    const m = routeMock([{ method: 'POST', path: MKDIR, respond: () => ({ json: {} }) }]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'fs_mkdir', { sandbox_id: S, path: '/root/a/b/c' });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.created).toBe(true);
    expect(res.structuredContent!.path).toBe('/root/a/b/c');
    expect(m.countPath('POST', '/files/mkdir')).toBe(1);
    await close();
  });
});

describe('T5 fs_delete', () => {
  const CRITICAL = ['/', '/bin', '/usr/', '//'];
  for (const path of CRITICAL) {
    it(`T5.5 delete ${JSON.stringify(path)} → refused pre-SDK, zero DELETE`, async () => {
      const m = routeMock([{ method: 'DELETE', path: FILES, respond: () => ({ status: 200 }) }]);
      const { client, close } = await connectServer(pt(m.fetch));
      const res = await callTool(client, 'fs_delete', { sandbox_id: S, path });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('refusing to delete');
      expect(m.calls.length).toBe(0);
      await close();
    });
  }

  it('T5.6 delete /root/x 404 file-level → deleted:true "already absent"; recurse only in query when true', async () => {
    const m = routeMock([{ method: 'DELETE', path: FILES, respond: () => ({ status: 404, json: { error: 'no such file', code: 'path_not_found' } }) }]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'fs_delete', { sandbox_id: S, path: '/root/x' });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.deleted).toBe(true);
    expect(res.text).toContain('already absent');
    const del = m.calls.find((c) => c.method === 'DELETE' && c.path.endsWith('/files'))!;
    expect('recurse' in del.query).toBe(false); // default recurse=false → not sent
    await close();
  });

  it('T5.6 recurse:true sends recurse=true', async () => {
    const m = routeMock([{ method: 'DELETE', path: FILES, respond: () => ({ status: 200 }) }]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'fs_delete', { sandbox_id: S, path: '/root/dir', recurse: true });
    expect(res.isError).toBeFalsy();
    const del = m.calls.find((c) => c.method === 'DELETE' && c.path.endsWith('/files'))!;
    expect(del.query.recurse).toBe('true');
    await close();
  });

  it('T5.7 delete /bin/ls (a file UNDER a critical dir) → ALLOWED (exact-match guard)', async () => {
    const m = routeMock([{ method: 'DELETE', path: FILES, respond: () => ({ status: 200 }) }]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'fs_delete', { sandbox_id: S, path: '/bin/ls' });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.deleted).toBe(true);
    expect(m.countPath('DELETE', '/files')).toBe(1);
    await close();
  });
});

describe('T5.9 confinement covers all three', () => {
  const foreign: Record<string, Record<string, unknown>> = {
    fs_stat: { sandbox_id: 'sbx_other', path: '/f' },
    fs_mkdir: { sandbox_id: 'sbx_other', path: '/f' },
    fs_delete: { sandbox_id: 'sbx_other', path: '/f' }, // non-critical → reaches the confinement gate
  };
  for (const [tool, args] of Object.entries(foreign)) {
    it(`${tool} confined + foreign id → pre-SDK reject`, async () => {
      const m = routeMock([]);
      const { client, close } = await connectServer(pt(m.fetch), { confinedSandboxId: A, permissions: ALL_PERMISSIONS });
      const res = await callTool(client, tool, args);
      expect(res.isError).toBe(true);
      expect(res.text).toContain(A);
      expect(m.calls.length).toBe(0);
      await close();
    });
  }
});
