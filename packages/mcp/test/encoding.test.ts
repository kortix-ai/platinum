// T4 (base64 half) — encoding on fs_read / fs_write (C4).
// base64 gives a byte-exact round trip for binary data: reads slice raw bytes
// (no UTF-8 snapping) and cap the SOURCE span so the encoded string stays under
// the 50 KB budget; writes validate + decode the base64 before writing raw bytes.
// All pure-TS via routeMock/connectServer/callTool.

import { describe, it, expect } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, callTool, routeMock } from './helpers.js';

const pt = (f: typeof fetch) => new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: f });
const S = 'sbx1';
const FILES = /^\/v1\/sandboxes\/[^/]+\/files$/;

// fs_read pages via the RANGED GET /files endpoint (files.readRange): serve the
// requested [offset, offset+limit) window and report the file's full size + EOF
// exactly as the real API does (x-total-bytes / x-pt-eof).
const rangedFiles = (bytes: Uint8Array) => ({
  method: 'GET' as const, path: FILES,
  respond: ({ query }: { query: Record<string, string> }) => {
    const off = Number(query.offset ?? 0);
    const lim = Number(query.limit ?? bytes.length);
    return {
      raw: bytes.subarray(off, off + lim),
      headers: { 'x-total-bytes': String(bytes.length), 'x-pt-eof': String(off + lim >= bytes.length) },
    };
  },
});
const readMock = (bytes: Uint8Array) =>
  connectServer(pt(routeMock([rangedFiles(bytes)]).fetch));

describe('T4 base64 encoding', () => {
  it('T4.6 read base64 of 00 FF FE 61 00 → exact encode; decodes back byte-exact', async () => {
    const bytes = new Uint8Array([0x00, 0xff, 0xfe, 0x61, 0x00]);
    const { client, close } = await readMock(bytes);
    const res = await callTool(client, 'fs_read', { sandbox_id: S, path: '/f', encoding: 'base64' });
    const sc = res.structuredContent!;
    expect(sc.encoding).toBe('base64');
    expect(sc.content).toBe(Buffer.from(bytes).toString('base64'));
    // round trip
    expect(Array.from(new Uint8Array(Buffer.from(sc.content as string, 'base64')))).toEqual(Array.from(bytes));
    expect(sc.shown_bytes).toBe(5);
    expect(sc.total_bytes).toBe(5);
    expect(sc.next_offset).toBeNull();
    await close();
  });

  it('T4.7 read base64 60 KB → source capped at 37500, content 50000 chars, paging reproduces the file', async () => {
    const file = new Uint8Array(60_000);
    for (let i = 0; i < file.length; i++) file[i] = i % 256;
    const { client, close } = await readMock(file);

    const p1 = await callTool(client, 'fs_read', { sandbox_id: S, path: '/f', encoding: 'base64' }); // default limit 50000
    expect((p1.structuredContent!.content as string).length).toBe(50_000); // 37500 bytes → 50000 b64 chars
    expect(p1.structuredContent!.shown_bytes).toBe(37_500);
    expect(p1.structuredContent!.next_offset).toBe(37_500);
    expect(p1.structuredContent!.truncated).toBe(true);

    const p2 = await callTool(client, 'fs_read', { sandbox_id: S, path: '/f', encoding: 'base64', offset: 37_500 });
    expect(p2.structuredContent!.shown_bytes).toBe(22_500);
    expect(p2.structuredContent!.next_offset).toBeNull();

    // Decode each page independently and concat bytes → the whole file.
    const acc = [
      ...new Uint8Array(Buffer.from(p1.structuredContent!.content as string, 'base64')),
      ...new Uint8Array(Buffer.from(p2.structuredContent!.content as string, 'base64')),
    ];
    expect(acc).toEqual(Array.from(file));
    await close();
  });

  it('T4.8 write base64 AP/+YQA= → PUT carries the exact 5 bytes; bytes_written 5', async () => {
    const expected = new Uint8Array([0x00, 0xff, 0xfe, 0x61, 0x00]);
    const b64 = Buffer.from(expected).toString('base64');
    expect(b64).toBe('AP/+YQA='); // the literal from the design
    const m = routeMock([{ method: 'PUT', path: FILES, respond: () => ({ status: 200 }) }]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'fs_write', { sandbox_id: S, path: '/f', content: b64, encoding: 'base64' });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.bytes_written).toBe(5);
    const put = m.calls.find((c) => c.method === 'PUT' && c.path.endsWith('/files'));
    expect(put).toBeDefined();
    expect(Array.from(put!.body as Uint8Array)).toEqual(Array.from(expected));
    await close();
  });

  it('T4.9 write base64 invalid input → isError, zero PUT', async () => {
    for (const content of ['not base64!!', 'AAA', 'A===']) {
      const m = routeMock([{ method: 'PUT', path: FILES, respond: () => ({ status: 200 }) }]);
      const { client, close } = await connectServer(pt(m.fetch));
      const res = await callTool(client, 'fs_write', { sandbox_id: S, path: '/f', content, encoding: 'base64' });
      expect(res.isError, `${content} rejected`).toBe(true);
      expect(res.text).toContain('base64');
      expect(m.countPath('PUT', '/files'), `${content} zero PUT`).toBe(0);
      await close();
    }
  });

  it('T4.10 write base64 over the decode-size ceiling → rejected before decode, zero PUT', async () => {
    const content = 'A'.repeat(6_990_512); // valid chars, %4==0, but > 6_990_508 → decodes to > 5 MB
    const m = routeMock([{ method: 'PUT', path: FILES, respond: () => ({ status: 200 }) }]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'fs_write', { sandbox_id: S, path: '/f', content, encoding: 'base64' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('5 MB');
    expect(m.countPath('PUT', '/files')).toBe(0);
    await close();
  });

  it('utf8 read tags encoding:"utf8"', async () => {
    const { client, close } = await readMock(new Uint8Array([0x61, 0x62]));
    const res = await callTool(client, 'fs_read', { sandbox_id: S, path: '/f' });
    expect(res.structuredContent!.encoding).toBe('utf8');
    expect(res.structuredContent!.content).toBe('ab');
    await close();
  });
});
