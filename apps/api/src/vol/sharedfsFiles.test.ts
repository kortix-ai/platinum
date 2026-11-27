import { expect, test } from 'bun:test';
import { __setSharedfsFilesForTests, call, pinSfsCursor, sfsFiles, sfsRange, sharedfsUsage, unpinSfsCursor, type SfsEntry, type SfsFiles } from './sharedfsFiles';
import { VolConflict } from './volConflict';

test('a listing cursor carries the stamp of its first page', () => {
  const c = pinSfsCursor('0000000000000000002a', 'name with/slash and ü')!;
  expect(unpinSfsCursor(c)).toEqual({ stamp: '0000000000000000002a', cursor: 'name with/slash and ü' });
  expect(pinSfsCursor('0000000000000000002a', null)).toBeNull();
  expect(unpinSfsCursor(undefined)).toBeNull();
  expect(() => unpinSfsCursor('/a/b')).toThrow('cursor');
});

test('a byte range becomes off/len; a suffix range reads the whole file', () => {
  expect(sfsRange('bytes=10-19')).toEqual({ off: 10, len: 10 });
  expect(sfsRange('bytes=5-')).toEqual({ off: 5 });
  expect(sfsRange('bytes=-5')).toBeNull();
  expect(sfsRange(undefined)).toBeNull();
});

test('without the file API configured, calls answer 503 sharedfs_files_unavailable', async () => {
  const saved = [process.env.PT_SHAREDFS_FILES_URL, process.env.PT_SHAREDFS_FILES_TOKEN];
  delete process.env.PT_SHAREDFS_FILES_URL;
  delete process.env.PT_SHAREDFS_FILES_TOKEN;
  __setSharedfsFilesForTests(null);
  try {
    await expect(sfsFiles.head('vol_x')).rejects.toMatchObject({ status: 503, code: 'sharedfs_files_unavailable' });
  } finally {
    if (saved[0] !== undefined) process.env.PT_SHAREDFS_FILES_URL = saved[0];
    if (saved[1] !== undefined) process.env.PT_SHAREDFS_FILES_TOKEN = saved[1];
  }
});

const ent = (path: string, type: SfsEntry['type'], size: number, mtime: number): SfsEntry => ({ path, type, size, mtime, mode: 0o644, ino: 1, ver: 1, fp: 'x' });
const fakeFiles = (list: SfsFiles['list'], rootMtime = 0): SfsFiles => ({
  list, stat: async () => ({ stamp: null, entry: ent('/', 'dir', 0, rootMtime) }),
} as unknown as SfsFiles);

test('usage counts the bytes of files and the newest change of any entry or the root', async () => {
  let walks = 0;
  const files = fakeFiles(async (_v, q) => {
    walks++;
    expect(q).toMatchObject({ path: '/', recursive: true });
    return { stamp: null, next_cursor: null, entries: [ent('/a', 'dir', 4096, 1_000), ent('/a/b.bin', 'file', 300, 2_000), ent('/c.txt', 'file', 12, 1_500)] };
  }, 5_000);
  const u = await sharedfsUsage('vol_usage_a', files);
  expect(u).toEqual({ used_bytes: 312, file_count: 2, last_change_at: new Date(5_000).toISOString(), too_large: false });
  // A second read inside the cache window costs no walk.
  await sharedfsUsage('vol_usage_a', files);
  expect(walks).toBe(1);
});

test('a busy volume answers a fast retryable 503 with retry_after', async () => {
  const srv = Bun.serve({ port: 0, fetch: () => Response.json({ code: 'volume_busy', error: 'the volume is busy', retryable: true, retry_after: 2 }, { status: 503 }) });
  __setSharedfsFilesForTests({ url: `http://127.0.0.1:${srv.port}`, token: 't' });
  try {
    await expect(sfsFiles.head('vol_busy')).rejects.toMatchObject({ status: 503, code: 'unavailable', extra: { retryable: true, retry_after: 2 } });
  } finally {
    __setSharedfsFilesForTests(null);
    srv.stop(true);
  }
});

test('an empty folder lists as no entries, not null', async () => {
  const srv = Bun.serve({ port: 0, fetch: () => Response.json({ stamp: null, entries: null, next_cursor: null }) });
  __setSharedfsFilesForTests({ url: `http://127.0.0.1:${srv.port}`, token: 't' });
  try {
    expect((await sfsFiles.list('vol_empty', { path: '/', recursive: true })).entries).toEqual([]);
  } finally {
    __setSharedfsFilesForTests(null);
    srv.stop(true);
  }
});

test('usage of a volume past the walk cap is unknown, not zero', async () => {
  const files = fakeFiles(async () => { throw new VolConflict(413, 'too_many_entries', 'more than 20000 entries'); });
  expect(await sharedfsUsage('vol_usage_big', files)).toEqual({ used_bytes: null, file_count: null, last_change_at: null, too_large: true });
});

/** A file API that answers a read slowly: `n` 64 KiB chunks, `gapMs` apart. */
function slowFileApi(n: number, gapMs: number) {
  const srv = Bun.serve({
    port: 0, idleTimeout: 0,
    async fetch(req) {
      if (req.method === 'PUT') {
        let size = 0;
        for await (const c of req.body!) size += c.byteLength;
        return Response.json({ stamp: null, entry: ent('/f', 'file', size, 0) });
      }
      let i = 0;
      return new Response(new ReadableStream({
        async pull(c) {
          if (i++ >= n) { c.close(); return; }
          await Bun.sleep(gapMs);
          c.enqueue(new Uint8Array(65536));
        },
      }), { headers: { 'content-length': String(n * 65536) } });
    },
  });
  __setSharedfsFilesForTests({ url: `http://127.0.0.1:${srv.port}`, token: 't' });
  return { stop() { __setSharedfsFilesForTests(null); srv.stop(true); } };
}

test('a streamed read outlives the call timeout: the timer stops at the headers', async () => {
  // 12 chunks 100 ms apart: 1.2 s of body against a 400 ms timeout.
  const api = slowFileApi(12, 100);
  try {
    const res = await call('GET', 'vol_slow', 'read', { path: '/f' }, { timeoutMs: 400, streamAnswer: true });
    expect((await res.arrayBuffer()).byteLength).toBe(12 * 65536);
  } finally { api.stop(); }
});

test('a streamed upload is bounded by its stalls, not its length', async () => {
  const api = slowFileApi(0, 0);
  try {
    let i = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(c) {
        if (i++ >= 12) { c.close(); return; }
        await Bun.sleep(100);
        c.enqueue(new Uint8Array(65536));
      },
    });
    const r = await call('PUT', 'vol_slow', 'file', { path: '/f' }, { body, timeoutMs: 400 });
    expect(((await r.json()) as { entry: SfsEntry }).entry.size).toBe(12 * 65536);
    // A body that stalls past the timeout is cut.
    const stall = new ReadableStream<Uint8Array>({ async pull(c) { await Bun.sleep(1_000); c.close(); } });
    await expect(call('PUT', 'vol_slow', 'file', { path: '/g' }, { body: stall, timeoutMs: 200 })).rejects.toMatchObject({ status: 503 });
  } finally { api.stop(); }
});
