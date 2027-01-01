import { expect, test } from 'bun:test';
import { createServer } from 'node:net';
import { __setSharedfsFilesForTests, call, pinSfsCursor, sfsFiles, sfsMeterBatch, sfsRange, sfsTryOrder, sharedfsFilesReachable, sharedfsUsage, unpinSfsCursor, type SfsEntry, type SfsFiles } from './sharedfsFiles';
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

// ---- failover over a comma list of file API addresses ----------------------

/** A port nothing listens on (bound, then released). */
function closedPort(): number {
  const s = Bun.serve({ port: 0, fetch: () => new Response('') });
  const p = s.port!;
  s.stop(true);
  return p;
}

/** A file API that records each call and answers an upload with its length. */
function fileApi() {
  const calls: string[] = [];
  const srv = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      calls.push(`${req.method} ${u.pathname}`);
      if (u.pathname.endsWith('/head')) return Response.json({ stamp: '0000000000000000002a' });
      if (req.method === 'PUT') {
        const n = (await req.arrayBuffer()).byteLength;
        return Response.json({ entry: { path: u.searchParams.get('path'), size: n }, stamp: null });
      }
      return Response.json({ stamp: null });
    },
  });
  return { srv, calls, url: `http://127.0.0.1:${srv.port}` };
}

/** A TCP listener that accepts and closes every connection: reached, then failed. */
async function dropper(): Promise<{ url: string; accepted: () => number; stop: () => void }> {
  let n = 0;
  const s = createServer((sock) => { n++; sock.destroy(); });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, accepted: () => n, stop: () => s.close() };
}

test('a read moves to the next address when the first refuses the connection, and prefers it after', async () => {
  const dead = `http://127.0.0.1:${closedPort()}`;
  const b = fileApi();
  __setSharedfsFilesForTests({ url: `${dead}, ${b.url}/`, token: 't' });
  try {
    expect(await sfsFiles.head('vol_fo')).toBe('0000000000000000002a');
    expect(b.calls).toEqual(['GET /v1/volumes/vol_fo/head']);
    expect(sfsTryOrder([dead, b.url])).toEqual([b.url, dead]);
  } finally {
    __setSharedfsFilesForTests(null);
    b.srv.stop(true);
  }
});

test('a streamed upload never rides a pooled connection, so a dead address refuses it before any byte', async () => {
  // CI flake (12-03, ~3% under parallel load): after a head() on A, A stopped and the upload reused
  // the pooled socket to A, which took the body and reset. That reads as a write A may have got, so
  // it was not resent and the upload failed with 503. Each upload now opens its own connection.
  const ports: Array<[string, number | undefined]> = [];
  const srv = Bun.serve({
    port: 0,
    async fetch(req, server) {
      ports.push([req.method, server.requestIP(req)?.port]);
      if (req.method === 'PUT') return Response.json({ entry: { path: '/a.bin', size: (await req.arrayBuffer()).byteLength }, stamp: null });
      return Response.json({ stamp: '0000000000000000002a' });
    },
  });
  __setSharedfsFilesForTests({ url: `http://127.0.0.1:${srv.port}`, token: 't' });
  const body = () => new ReadableStream<Uint8Array>({ start(ctl) { ctl.enqueue(new Uint8Array(1000).fill(1)); ctl.close(); } });
  try {
    await sfsFiles.head('vol_ka');
    await sfsFiles.head('vol_ka');
    await sfsFiles.put('vol_ka', '/a.bin', body());
    await sfsFiles.put('vol_ka', '/a.bin', body());
    const [h1, h2, p1, p2] = ports.map(([, port]) => port);
    expect(ports.map(([m]) => m)).toEqual(['GET', 'GET', 'PUT', 'PUT']);
    expect(h2).toBe(h1);                 // reads still share a pooled connection
    expect(p1).not.toBe(h1);             // an upload does not take it
    expect(p2).not.toBe(p1);             // nor the previous upload's
  } finally {
    __setSharedfsFilesForTests(null);
    srv.stop(true);
  }
});

test('a streamed upload goes to the next address when the first refused it before reading the body', async () => {
  // A answered a moment ago, so it is not probed: the refusal comes from the upload's own connect.
  const a = fileApi();
  const b = fileApi();
  __setSharedfsFilesForTests({ url: `${a.url},${b.url}`, token: 't' });
  const bytes = new Uint8Array(300_000).fill(7);
  const body = new ReadableStream<Uint8Array>({
    start(ctl) { for (let o = 0; o < bytes.length; o += 65_536) ctl.enqueue(bytes.subarray(o, o + 65_536)); ctl.close(); },
  });
  try {
    expect(await sfsFiles.head('vol_fo')).toBe('0000000000000000002a');
    a.srv.stop(true);
    const r = await sfsFiles.put('vol_fo', '/a.bin', body);
    expect(r.entry.size).toBe(bytes.length);
    expect(a.calls).toEqual(['GET /v1/volumes/vol_fo/head']);
    expect(b.calls).toEqual(['PUT /v1/volumes/vol_fo/file']);
  } finally {
    __setSharedfsFilesForTests(null);
    b.srv.stop(true);
  }
});

test('a write the first address may have received is not resent there or elsewhere; a read is', async () => {
  const d = await dropper();
  const b = fileApi();
  try {
    __setSharedfsFilesForTests({ url: `${d.url},${b.url}`, token: 't' });
    await expect(sfsFiles.mkdir('vol_fo', '/x')).rejects.toMatchObject({ status: 503, code: 'unavailable' });
    expect(d.accepted()).toBeGreaterThan(0);
    expect(b.calls).toEqual([]);
    // The failed address is marked down: the caller's retry goes to the next one.
    await sfsFiles.mkdir('vol_fo', '/x');
    expect(b.calls).toEqual(['POST /v1/volumes/vol_fo/mkdir']);

    __setSharedfsFilesForTests({ url: `${d.url},${b.url}`, token: 't' });
    b.calls.length = 0;
    expect(await sfsFiles.head('vol_fo')).toBe('0000000000000000002a');
    expect(b.calls).toEqual(['GET /v1/volumes/vol_fo/head']);
  } finally {
    __setSharedfsFilesForTests(null);
    b.srv.stop(true);
    d.stop();
  }
});

test('one address keeps the single-URL behaviour: a refused connection answers 503 unavailable', async () => {
  __setSharedfsFilesForTests({ url: `http://127.0.0.1:${closedPort()}`, token: 't' });
  try {
    await expect(sfsFiles.head('vol_fo')).rejects.toMatchObject({ status: 503, code: 'unavailable' });
  } finally {
    __setSharedfsFilesForTests(null);
  }
});

test('the health check answers true when any address answers', async () => {
  const dead = `http://127.0.0.1:${closedPort()}`;
  const b = fileApi();
  __setSharedfsFilesForTests({ url: `${dead},${b.url}`, token: 't' });
  try {
    expect(await sharedfsFilesReachable(2_000)).toBe(true);
  } finally {
    __setSharedfsFilesForTests(null);
    b.srv.stop(true);
  }
});

test('a comma list of tokens (rotation) sends only the first as the bearer, on file calls and the batch usage call', async () => {
  const seen: string[] = [];
  const srv = Bun.serve({ port: 0, fetch: (req) => {
    const auth = req.headers.get('authorization') ?? '';
    seen.push(auth);
    // metad's authAny: the bearer must equal one entry of its own list
    if (auth !== 'Bearer new-key' && auth !== 'Bearer old-key') return new Response('unauthorized', { status: 401 });
    if (new URL(req.url).pathname === '/v1/usage') return Response.json({ volumes: { vol_rot: { files: 1, bytes: 2, stored: 2, stored_exact: true, exists: true } }, errors: {} });
    return Response.json({ stamp: null, entries: [], next_cursor: null });
  } });
  __setSharedfsFilesForTests({ url: `http://127.0.0.1:${srv.port}`, token: ' new-key , old-key' });
  try {
    const r = await sfsMeterBatch([{ id: 'vol_rot', org: 'org_x' }]);
    expect(r.volumes.vol_rot?.files).toBe(1);
    await sfsFiles.list('vol_rot', { path: '/' });
    expect(seen).toEqual(['Bearer new-key', 'Bearer new-key']);
  } finally {
    __setSharedfsFilesForTests(null);
    srv.stop(true);
  }
});

test('each call is counted for alerting: ok, busy, failed, unreachable', async () => {
  const { __resetVolApiStatsForTests, volApiBuckets } = await import('./volApiStats');
  __resetVolApiStatsForTests();
  const answers = [
    () => Response.json({ stamp: null }),
    () => Response.json({ code: 'path_not_found', error: 'no such path' }, { status: 404 }),
    () => Response.json({ code: 'volume_busy', error: 'busy', retry_after: 1 }, { status: 503 }),
    () => Response.json({ error: 'boom' }, { status: 500 }),
  ];
  let i = 0;
  const srv = Bun.serve({ port: 0, fetch: () => answers[i++]!() });
  const port = srv.port;
  __setSharedfsFilesForTests({ url: `http://127.0.0.1:${port}`, token: 't' });
  try {
    for (let k = 0; k < answers.length; k++) await sfsFiles.head('vol_count').catch(() => {});
    srv.stop(true);
    await sfsFiles.head('vol_count').catch(() => {}); // nothing listens: unreachable
    const [b] = volApiBuckets();
    expect([b!.sfs, b!.sfsFail, b!.sfsBusy]).toEqual([5, 2, 1]);
  } finally {
    __setSharedfsFilesForTests(null);
    srv.stop(true);
    __resetVolApiStatsForTests();
  }
});
