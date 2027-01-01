// browser_downloads, browser_download_read and browser_upload with the API mocked, and browser_upload's
// selector against a fake browser (fakeCdp.ts): what each sends and returns, how a binary file reads,
// and that a name that would leave the browser's directory is refused before any request.

import { describe, expect, it } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, callTool, routeMock } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';
import { BrowserPool } from '../src/browserPool.js';
import { startFakeCdp } from './fakeCdp.js';

const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0xfe]);
const file = (name: string, size: number, mime: string) => ({ name, size, mime, created_at: '2026-12-04T10:00:00.000Z', sha256: 'a'.repeat(64) });

async function setup() {
  const cdp = startFakeCdp('none');
  const m = routeMock([
    { method: 'GET', path: '/v1/browsers/brw_1/downloads', respond: () => ({ json: {
      downloads: [file('notes.txt', 11, 'text/plain;charset=utf-8'), file('invoice.pdf', PDF.length, 'application/pdf')],
      running: [{ name: 'big.iso', received_bytes: 5, total_bytes: 9, started_at: '2026-12-04T10:00:00.000Z' }],
      total_bytes: 11 + PDF.length, max_file_bytes: 1, max_total_bytes: 1, max_files: 1000, truncated: false,
    } }) },
    { method: 'GET', path: '/v1/browsers/brw_1/downloads/notes.txt', respond: () => ({ raw: 'hello notes' }) },
    { method: 'GET', path: '/v1/browsers/brw_1/downloads/invoice.pdf', respond: () => ({ raw: PDF }) },
    { method: 'POST', path: '/v1/browsers/brw_1/uploads', respond: ({ query }) => ({ status: 201, json: {
      ...file(query.name, 5, 'application/pdf'), path: `/var/lib/pt-browser-files/uploads/${query.name}`,
    } }) },
    { method: 'GET', path: '/v1/browsers/brw_1', respond: () => ({ json: { id: 'brw_1', status: 'running' } }) },
    { method: 'POST', path: '/v1/browsers/brw_1/cdp-url', respond: () => ({ json: { cdp_url: `${cdp.url}?t=SECRET-cdp-token-123`, expires_at: '2099-01-01T00:00:00Z' } }) },
  ]);
  const c = await connectServer(new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: m.fetch, retries: 0 }),
    { permissions: ALL_PERMISSIONS, browserPool: new BrowserPool({ connectTimeoutMs: 2_000 }) });
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await callTool(c.client, name, args);
    expect(JSON.stringify(r)).not.toContain('SECRET-cdp-token');
    return r as typeof r & { structuredContent: any };
  };
  return { cdp, m, call, close: async () => { await c.close(); cdp.stop(); } };
}

describe('browser file tools', () => {
  it('browser_downloads lists; browser_download_read reads text as text and a binary file as base64, paged', async () => {
    const t = await setup();
    const l = await t.call('browser_downloads', { browser_id: 'brw_1' });
    expect(l.isError).toBeFalsy();
    expect(l.structuredContent.downloads.map((f: any) => f.name)).toEqual(['notes.txt', 'invoice.pdf']);
    expect(l.structuredContent.running).toEqual([{ name: 'big.iso', received_bytes: 5, total_bytes: 9 }]);
    expect(l.text).toContain('(still downloading) big.iso  5 of 9 bytes');
    const txt = await t.call('browser_download_read', { browser_id: 'brw_1', name: 'notes.txt' });
    expect(txt.structuredContent).toMatchObject({ encoding: 'utf8', content: 'hello notes', returned: 11, next_offset: null });
    const bin = await t.call('browser_download_read', { browser_id: 'brw_1', name: 'invoice.pdf', limit: 4 });
    expect(bin.structuredContent).toMatchObject({ encoding: 'utf8', content: '%PDF', returned: 4, next_offset: 4 });
    const rest = await t.call('browser_download_read', { browser_id: 'brw_1', name: 'invoice.pdf', offset: 4 });
    expect(rest.structuredContent).toMatchObject({ encoding: 'base64', content: Buffer.from(PDF.subarray(4)).toString('base64'), next_offset: null });
    const none = await t.call('browser_download_read', { browser_id: 'brw_1', name: 'missing.txt' });
    expect(none.isError).toBe(true);
    await t.close();
  });

  it('browser_upload puts the file in and, with a selector, on the file input of the current tab', async () => {
    const t = await setup();
    const r = await t.call('browser_upload', { browser_id: 'brw_1', name: 'cv.pdf', content_base64: Buffer.from('%PDF!').toString('base64'), selector: 'input[type=file]' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ name: 'cv.pdf', path: '/var/lib/pt-browser-files/uploads/cv.pdf', set_on: 'input[type=file]' });
    const post = t.m.calls.find((x) => x.method === 'POST' && x.path === '/v1/browsers/brw_1/uploads')!;
    expect(post.query).toEqual({ name: 'cv.pdf' });
    expect(new TextDecoder().decode(post.body as Uint8Array)).toBe('%PDF!');
    expect(t.cdp.st.fileInputs).toEqual([{ nodeId: 30, files: ['/var/lib/pt-browser-files/uploads/cv.pdf'] }]);
    await t.close();
  });

  it('names that would leave the directory, and a call with both or neither content, are refused before any request', async () => {
    const t = await setup();
    const n = t.m.calls.length;
    for (const name of ['../x', '.bashrc', 'a/b', 'a\nb', '']) {
      expect((await t.call('browser_upload', { browser_id: 'brw_1', name, content: 'x' })).isError).toBe(true);
      expect((await t.call('browser_download_read', { browser_id: 'brw_1', name })).isError).toBe(true);
    }
    expect((await t.call('browser_upload', { browser_id: 'brw_1', name: 'a.txt' })).isError).toBe(true);
    expect((await t.call('browser_upload', { browser_id: 'brw_1', name: 'a.txt', content: 'x', content_base64: 'eA==' })).isError).toBe(true);
    expect(t.m.calls.length).toBe(n);
    await t.close();
  });
});

describe('browser file tools by group', () => {
  it('the download tools are exec, like every page-content tool; browser_upload is write, and its selector needs exec too', async () => {
    const cdp = startFakeCdp('none');
    const m = routeMock([
      { method: 'POST', path: '/v1/browsers/brw_1/uploads', respond: ({ query }) => ({ status: 201, json: {
        ...file(query.name, 1, 'text/plain'), path: `/var/lib/pt-browser-files/uploads/${query.name}`,
      } }) },
    ]);
    const c = await connectServer(new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: m.fetch, retries: 0 }),
      { permissions: ['read', 'write'], browserPool: new BrowserPool({ connectTimeoutMs: 2_000 }) });
    const names = (await c.client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('browser_upload');
    expect(names).not.toContain('browser_downloads');
    expect(names).not.toContain('browser_download_read');
    const r = await callTool(c.client, 'browser_upload', { browser_id: 'brw_1', name: 'a.txt', content: 'x', selector: 'input[type=file]' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('exec group');
    expect(m.calls.length).toBe(0);
    expect(cdp.st.fileInputs).toEqual([]);
    expect((await callTool(c.client, 'browser_upload', { browser_id: 'brw_1', name: 'a.txt', content: 'x' })).isError).toBeFalsy();
    await c.close();
    cdp.stop();
  });
});
