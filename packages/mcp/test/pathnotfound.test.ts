// FIX 4 — deleted-sandbox vs missing-path honesty.
// A /files 404 must NOT claim "the sandbox exists" when the error can't prove
// it. Covers the new precise API codes (sandbox_not_found / path_not_found) AND
// legacy prod's generic `not_found` on both a missing box and a missing path.
// Original break-test (2026-07-18): fs_list on a bad path reported "Sandbox not
// found" and triggered a wasteful sandbox recreate.
import { describe, expect, test } from 'bun:test';
import { Platinum, NotFoundError } from '@platinum-dev/sdk';
import { isPathNotFound, isSandboxNotFound, toolErrorMessage } from '../src/errors.js';
import { routeMock, connectServer } from './helpers.js';

// The SDK bakes `METHOD /path → status [code]: detail` into the message.
const filesMsg = (code = 'not_found') =>
  `GET /v1/sandboxes/sbx_a/files/list → 404 [${code}]: open /x: no such file`;
const execMsg = (code = 'not_found') =>
  `POST /v1/sandboxes/sbx_a/exec → 404 [${code}]: not found`;

describe('isPathNotFound / isSandboxNotFound classification', () => {
  test('legacy 404: files = path (ambiguous), exec = sandbox', () => {
    const filePath = new NotFoundError(404, {}, filesMsg());
    const sbxPath = new NotFoundError(404, {}, execMsg());
    expect(isPathNotFound(filePath)).toBe(true);
    expect(isPathNotFound(sbxPath)).toBe(false);
    // A files 404 is ambiguous → NOT a sandbox-not-found (so no wasteful recreate).
    expect(isSandboxNotFound(filePath)).toBe(false);
    // A non-files 404 IS the sandbox.
    expect(isSandboxNotFound(sbxPath)).toBe(true);
  });

  test('precise sandbox_not_found code = sandbox EVEN on a /files route', () => {
    const e = new NotFoundError(404, {}, filesMsg('sandbox_not_found'), 'sandbox_not_found');
    expect(isSandboxNotFound(e)).toBe(true);
  });

  test('precise path_not_found code is never a sandbox-not-found', () => {
    const e = new NotFoundError(404, {}, filesMsg('path_not_found'), 'path_not_found');
    expect(isSandboxNotFound(e)).toBe(false);
  });
});

describe('toolErrorMessage honesty by code', () => {
  test('sandbox_not_found → deleted/expired, steer to sandbox_list + sandbox_create', () => {
    const msg = toolErrorMessage(
      new NotFoundError(404, {}, filesMsg('sandbox_not_found'), 'sandbox_not_found'),
      { sandboxId: 'sbx_a' });
    expect(msg).toMatch(/Sandbox sbx_a not found/);
    expect(msg).toMatch(/sandbox_list/);
    expect(msg).toMatch(/sandbox_create/);
  });

  test('path_not_found → the sandbox EXISTS but the path does not', () => {
    const msg = toolErrorMessage(
      new NotFoundError(404, {}, filesMsg('path_not_found'), 'path_not_found'),
      { sandboxId: 'sbx_a' });
    expect(msg).toMatch(/Path not found/);
    expect(msg).toMatch(/the sandbox exists/);
    expect(msg).toMatch(/fs_list/);
  });

  test('legacy files 404 (generic code) → HONEST ambiguous, does NOT assert the box exists', () => {
    const msg = toolErrorMessage(new NotFoundError(404, {}, filesMsg('not_found')), { sandboxId: 'sbx_a' });
    expect(msg).toMatch(/either the path doesn't exist, or the sandbox was deleted/);
    expect(msg).toMatch(/sandbox_list/);
    expect(msg).toMatch(/fs_list/);
    expect(msg).not.toMatch(/the sandbox exists/); // must NOT claim existence
  });

  test('legacy non-files 404 (generic code) → Sandbox not found', () => {
    const msg = toolErrorMessage(new NotFoundError(404, {}, execMsg('not_found')), { sandboxId: 'sbx_a' });
    expect(msg).toMatch(/Sandbox sbx_a not found/);
  });
});

describe('fs_list recovery gate', () => {
  const TAGGED = {
    id: 'sbx_default', name: null, state: 'running', cpu: 1, ramMb: 512, diskGb: 2,
    createdAt: '2026-07-18T00:00:00Z', metadata: { mcp_default: true },
  };

  test('legacy /files 404 on the default box: ambiguous error, NO recreate', async () => {
    const mock = routeMock([
      { method: 'GET', path: '/v1/sandboxes', respond: () => ({ json: { rows: [TAGGED], total: 1, has_more: false } }) },
      { method: 'GET', path: '/v1/sandboxes/sbx_default/files/list',
        respond: () => ({ status: 404, json: { error: 'open /nope: no such file', code: 'not_found' } }) },
    ]);
    const platinum = new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: mock.fetch });
    const { client, close } = await connectServer(platinum);
    const res = await client.callTool({ name: 'fs_list', arguments: { path: '/nope' } }) as any;
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/either the path doesn't exist, or the sandbox was deleted/);
    expect(res.content[0].text).not.toMatch(/the sandbox exists/);
    // The bug was a spurious recreate: no POST /v1/sandboxes must happen.
    expect(mock.count('POST', '/v1/sandboxes')).toBe(0);
    await close();
  });

  test('precise sandbox_not_found on the default box: recreate + retry (read tool)', async () => {
    const mock = routeMock([
      // 1st list (find) → the old default; 2nd list (recovery re-scan) → empty.
      { method: 'GET', path: '/v1/sandboxes', respond: ({ hit }) =>
        hit === 0
          ? { json: { rows: [TAGGED], total: 1, has_more: false } }
          : { json: { rows: [], total: 0, has_more: false } } },
      // hint GET during the recovery re-resolve → gone.
      { method: 'GET', path: '/v1/sandboxes/sbx_default', respond: () => ({ status: 404, json: { error: 'gone', code: 'sandbox_not_found' } }) },
      // list on the OLD box → precise sandbox_not_found (box deleted underneath us).
      { method: 'GET', path: '/v1/sandboxes/sbx_default/files/list',
        respond: () => ({ status: 404, json: { error: 'gone', code: 'sandbox_not_found' } }) },
      { method: 'GET', path: '/v1/templates', respond: () => ({ json: [{ id: 't', name: 'pt-base', state: 'ready', defaultRamMb: 512 }] }) },
      { method: 'POST', path: '/v1/sandboxes', respond: () => ({ json: { id: 'sbx_fresh', state: 'running' } }) },
      // list on the NEW box → success.
      { method: 'GET', path: '/v1/sandboxes/sbx_fresh/files/list', respond: () => ({ json: { ok: true, entries: [] } }) },
    ]);
    const platinum = new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: mock.fetch });
    const { client, close } = await connectServer(platinum);
    const res = await client.callTool({ name: 'fs_list', arguments: { path: '/x' } }) as any;
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.sandbox_id).toBe('sbx_fresh');   // recovered onto a fresh box
    expect(mock.count('POST', '/v1/sandboxes')).toBe(1);          // one recreate
    await close();
  });
});
