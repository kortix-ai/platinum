// processService.tailProcess — the poll loop behind every e2b/Daytona process
// stream must keep up with a process writing 1 MB/s.
//
// It read 64 KiB per 100 ms, a ceiling of ~640 KB/s, while the guest keeps only
// the newest 256 KiB of a stream and never blocks the writer; everything above
// the ceiling was evicted before the tail reached it (giga L7, procTail.ts).
// This drives the REAL tailProcess over the native /logs wire shape, with the
// in-process dispatcher replaced by a guest ring that has procmgr.go's exact
// semantics.
//
// mock.module is process-global in bun; CI runs this file on its own, so the
// module stubs here never leak into a sibling suite.

import { test, expect, mock } from 'bun:test';
import { CompatError } from './sandboxService';

mock.module('./sandboxService', () => ({
  CompatError,
  resolveFullId: async (_auth: any, id: string) => id,
}));

/** /logs over a process writing `bytesPerS` for `seconds` into a 256 KiB ring
 *  that drops its oldest bytes, caught up lazily on each read (the ring ends in
 *  the same state as a writer on a timer). */
let guest: ((query: any) => Promise<any>) | null = null;
let reads = 0;
let limits: number[] = [];
function firehose(bytesPerS: number, seconds: number, ring = 256 * 1024) {
  const lines: string[] = [];
  for (let i = 0; i * 100 < bytesPerS * seconds; i++) lines.push(`${String(i).padStart(10, '0')} ${'y'.repeat(79)} firehose\n`);
  const source = Buffer.from(lines.join(''));
  const t0 = Date.now();
  guest = async (q: any) => {
    await Bun.sleep(5);
    const offset = Number(q.stdout_offset ?? 0);
    const limit = Number(q.limit ?? 65536);
    const written = Math.min(source.length, Math.floor(((Date.now() - t0) / 1000) * bytesPerS));
    const earliest = Math.max(0, written - ring);
    const from = Math.max(offset, earliest);
    const to = Math.min(written, from + limit);
    return {
      stdout: source.subarray(from, to).toString('base64'), stderr: '',
      stdout_offset: to, stderr_offset: 0,
      stdout_dropped: offset < earliest ? earliest - offset : 0, stderr_dropped: 0,
      running: written < source.length, drained: to === source.length, exit_code: 0,
    };
  };
  return source;
}

mock.module('./dispatch', () => ({
  internalRequest: async (_auth: any, method: string, path: string, _body?: any, query?: any) => {
    if (method === 'GET' && path.endsWith('/logs') && guest) {
      reads++;
      limits.push(Number(query?.limit));
      return { status: 200, body: await guest(query ?? {}) };
    }
    return { status: 404, body: { error: 'not stubbed' } };
  },
}));

const { tailProcess } = await import('./processService');
const auth: any = { role: 'org', orgId: 'org_test' };

test('a 1 MB/s process tails byte-exact through the compat loop: nothing evicted from the ring', async () => {
  reads = 0; limits = [];
  const source = firehose(1_000_000, 1.5);
  const got: Buffer[] = [];
  let dropped = 0;
  let exited = false;
  for await (const ev of tailProcess(auth, 'sbx_tail', 'p_00112233445566aa')) {
    if (ev.type === 'stdout') { got.push(ev.data); dropped += ev.dropped; }
    if (ev.type === 'exit') { exited = true; break; }
    if (ev.type === 'error' || ev.type === 'end') throw new Error(JSON.stringify(ev));
  }
  expect(exited).toBe(true);
  // Before the fix: ~0.37 MB of the 1.5 MB was evicted and reported as dropped.
  expect(dropped).toBe(0);
  expect(Buffer.concat(got).equals(source)).toBe(true);
  expect(Math.min(...limits)).toBeGreaterThanOrEqual(1024 * 1024);
  // A few more reads than the 10/s a 100 ms poll costs, never a tight loop.
  expect(reads).toBeLessThanOrEqual(Math.ceil(1.5 * 1000 / 25) + 2);
});
