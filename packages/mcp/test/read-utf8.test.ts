// T4 (UTF-8 half) — boundary-safe fs_read paging (S4).
// Fixture "aé€😀b" = 61 | C3 A9 | E2 82 AC | F0 9F 98 80 | 62  (11 bytes) exercises
// 1-, 2-, 3-, and 4-byte sequences. Invariant: paged reads never split a
// character (no U+FFFD) and following next_offset reproduces the file byte-exact.
// The ONLY place a partial sequence may survive is a window that reaches EOF.

import { describe, it, expect } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, callTool, routeMock } from './helpers.js';
import { utf8Window } from '../src/output.js';

const pt = (f: typeof fetch) => new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: f });
const S = 'sbx1';
const FILES = /^\/v1\/sandboxes\/[^/]+\/files$/;

// "aé€😀b"
const FIX = new Uint8Array([0x61, 0xc3, 0xa9, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x98, 0x80, 0x62]);
const TOTAL = FIX.length; // 11
const FULL = new TextDecoder().decode(FIX); // 'aé€😀b'
const dec = (a: Uint8Array) => new TextDecoder('utf-8', { fatal: false }).decode(a);

// fs_read now pages via the RANGED GET /files endpoint (files.readRange), so the
// double serves the requested [offset, offset+limit) window and reports the file's
// full size + EOF exactly as the real API does (x-total-bytes / x-pt-eof).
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
const connectFixture = (bytes: Uint8Array) =>
  connectServer(pt(routeMock([rangedFiles(bytes)]).fetch));

describe('T4 fs_read UTF-8 window', () => {
  it('T4.1 every offset×limit: no U+FFFD, next_offset & shown_bytes match utf8Window', async () => {
    const { client, close } = await connectFixture(FIX);
    for (let offset = 0; offset <= TOTAL; offset++) {
      for (let limit = 1; limit <= TOTAL; limit++) {
        const { start, end } = utf8Window(FIX, offset, limit);
        const res = await callTool(client, 'fs_read', { sandbox_id: S, path: '/f', offset, limit });
        const sc = res.structuredContent!;
        const label = `offset=${offset} limit=${limit}`;
        expect(sc.content as string, label).not.toContain('�');
        expect(sc.content as string, label).toBe(dec(FIX.subarray(start, end)));
        expect(sc.shown_bytes as number, label).toBe(end - start);
        expect(sc.offset as number, label).toBe(offset);          // echoes the request
        expect(sc.next_offset as number | null, label).toBe(end < TOTAL ? end : null);
      }
    }
    await close();
  });

  it('T4.1b following next_offset always moves forward, even when limit is smaller than a character', async () => {
    const { client, close } = await connectFixture(FIX);
    for (let limit = 1; limit <= 4; limit++) {
      for (let from = 0; from < TOTAL; from++) {
        const label = `from=${from} limit=${limit}`;
        let offset: number | null = from;
        let got = '';
        for (let calls = 0; offset !== null; calls++) {
          expect(calls, label).toBeLessThan(TOTAL);
          const sc = (await callTool(client, 'fs_read', { sandbox_id: S, path: '/f', offset, limit })).structuredContent!;
          if (sc.next_offset !== null) expect(sc.next_offset as number, label).toBeGreaterThan(offset);
          got += sc.content as string;
          offset = sc.next_offset as number | null;
        }
        if ((FIX[from] & 0xc0) !== 0x80) expect(got, label).toBe(dec(FIX.subarray(from)));
      }
    }
    await close();
  });

  it('T4.2 offset mid-character → startAdjusted marker, content resumes at the next char', async () => {
    const { client, close } = await connectFixture(FIX);
    const res = await callTool(client, 'fs_read', { sandbox_id: S, path: '/f', offset: 2, limit: 11 }); // byte 2 = é's tail
    expect(res.text).toContain('was mid-character');
    expect((res.structuredContent!.content as string).startsWith('€')).toBe(true); // resumes at byte 3
    expect(res.structuredContent!.content).toBe('€😀b');
    await close();
  });

  it('T4.3 paging property: follow next_offset from 0 → null, concat is byte-exact', async () => {
    const { client, close } = await connectFixture(FIX);
    let offset: number | null = 0;
    let acc = '';
    let guard = 0;
    while (offset !== null && guard++ < 100) {
      const res = await callTool(client, 'fs_read', { sandbox_id: S, path: '/f', offset, limit: 4 });
      acc += res.structuredContent!.content as string;
      offset = res.structuredContent!.next_offset as number | null;
    }
    expect(acc).toBe(FULL);
    await close();
  });

  it('T4.4 limit cutting inside the 4-byte 😀 snaps back; next page starts with 😀 intact', async () => {
    const { client, close } = await connectFixture(FIX);
    const p1 = await callTool(client, 'fs_read', { sandbox_id: S, path: '/f', offset: 0, limit: 8 }); // 8 lands inside 😀
    expect(p1.structuredContent!.content).toBe('aé€');       // snapped back to before 😀
    expect(p1.structuredContent!.next_offset).toBe(6);
    expect(p1.structuredContent!.content as string).not.toContain('�');
    const p2 = await callTool(client, 'fs_read', { sandbox_id: S, path: '/f', offset: 6, limit: 8 });
    expect((p2.structuredContent!.content as string).startsWith('😀')).toBe(true);
    await close();
  });

  it('T4.5 window reaching EOF is NOT snapped — a file ending mid-sequence lossy-decodes its tail', async () => {
    const truncated = new Uint8Array([0x61, 0xe2, 0x82]); // 'a' + an incomplete '€'
    const { client, close } = await connectFixture(truncated);
    const res = await callTool(client, 'fs_read', { sandbox_id: S, path: '/f' }); // default offset 0, full limit
    expect(res.structuredContent!.content as string).toContain('�'); // allowed ONLY at end===total
    expect(res.structuredContent!.truncated).toBe(false);
    expect(res.structuredContent!.next_offset).toBeNull();
    await close();
  });
});
