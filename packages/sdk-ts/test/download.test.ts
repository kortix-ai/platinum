// A volume file read whose connection breaks mid-body (the gateway's host
// agent restarting) must resume at the same commit or fail: never hand back a
// short file as the whole one.
import { expect, test } from 'bun:test';
import { Platinum, PlatinumConnectionError } from '../src/index.js';
import { readResume } from '../src/download.js';

readResume.backoffMs = 1;

const VOL = { id: 'vol_01J0000000000000000000000A', name: 'data', temporary: false, head_commit_id: 'vc_1' };
const FILE = Uint8Array.from({ length: 300_000 }, (_, i) => (i * 31) & 0xff);
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

/** A body that delivers `bytes` and then breaks, like a dropped connection. */
const breaking = (bytes: Uint8Array) => new ReadableStream<Uint8Array>({
  start(c) { c.enqueue(bytes); },
  pull(c) { c.error(new TypeError('socket connection was closed unexpectedly')); },
});

/**
 * Each content GET answers the requested window: broken after `cut[i]` bytes,
 * or for `{ end: n }` ended cleanly after n bytes (what some runtimes make of
 * a chunked body whose last chunk never came).
 */
function server(cut: Array<number | { end: number } | undefined>) {
  const reads: Array<{ at: string | null; range: string | null }> = [];
  const fetch = (async (url: any, init?: any) => {
    const u = new URL(String(url));
    if (!u.pathname.endsWith('/files/content')) return json(VOL);
    const range = new Headers(init?.headers).get('range');
    reads.push({ at: u.searchParams.get('at'), range });
    const [a, b] = range ? range.slice(6).split('-').map(Number) : [0, FILE.length - 1];
    const want = FILE.subarray(a, b + 1);
    const n = cut[reads.length - 1];
    const body = n === undefined ? want : typeof n === 'number' ? breaking(want.subarray(0, n)) : want.slice(0, n.end);
    return new Response(body, {
      status: range ? 206 : 200,
      headers: { 'x-pt-commit': 'vc_9', 'x-pt-content-length': String(want.length) },
    });
  }) as typeof globalThis.fetch;
  return { reads, pt: new Platinum({ token: 't', apiUrl: 'http://t', fetch }) };
}

test('a read broken or cut short mid-body resumes at the same commit and returns the exact file', async () => {
  const { reads, pt } = server([100_000, { end: 50_000 }]);
  const got = await (await pt.volumes.get('data')).files.readBytes('/f');
  expect(Buffer.compare(got, FILE)).toBe(0);
  expect(reads).toEqual([
    { at: null, range: null },
    { at: 'vc_9', range: 'bytes=100000-299999' },
    { at: 'vc_9', range: 'bytes=150000-299999' },
  ]);
});

test('a read that keeps breaking fails instead of returning a short file', async () => {
  const { reads, pt } = server([100_000, 0, 0, 0, 0, 0]);
  const err = await (await pt.volumes.get('data')).files.readBytes('/f').catch((e) => e);
  expect(err).toBeInstanceOf(PlatinumConnectionError);
  expect(reads.length).toBe(1 + readResume.attempts);
});
