// flags.files_put_stream_new: A PLAIN PUT OF A NEW FILE IS WRITTEN WHILE IT UPLOADS.
//
// The plain order (spool the whole body, then write) protects an existing file
// from an interrupted upload. A path with no file at it has nothing to protect,
// so with the flag on the guest stats the path once the body is admitted and
// arriving, and a clean ENOENT lets the write start before the body ends. These
// tests pin that the guest has bytes before the body ends only for a new path,
// that the stat is asked only once the first byte is spooled and the write waits
// for its answer, that every other stat answer keeps the plain order, that a
// failed guest write is redone from the complete spool, that a failed body
// removes nothing, and that the flag is off by default.
//
// Run: cd apps/api && bun test ./src/api/sandboxFiles.streamNew.test.ts
import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const spoolDir = mkdtempSync(join(tmpdir(), 'pt-files-streamnew-'));
process.env.PT_FILE_UPLOAD_SPOOL_DIR = spoolDir;
process.env.PT_FILE_PUT_STREAM_NEW_MIN_BYTES = String(64 * 1024);
afterAll(() => rmSync(spoolDir, { recursive: true, force: true }));

const { Hono } = await import('hono');

let row: any;
const dbFake: any = {
  select: () => {
    const chain: any = {
      from: () => chain, where: () => chain, orderBy: () => chain,
      limit: () => Promise.resolve(row ? [row] : []),
      then: (resolve: any, reject: any) => Promise.resolve(row ? [row] : []).then(resolve, reject),
    };
    return chain;
  },
  insert: () => ({ values: async () => undefined, returning: async () => [] }),
  update: () => ({ set: () => ({ where: async () => undefined }) }),
  delete: () => ({ where: async () => undefined }),
  execute: async () => [],
  transaction: async (fn: any) => fn(dbFake),
};
mock.module('../db/client', () => ({ db: dbFake, sql: {}, url: '' }));

type Attempt = { path: string; bytes: number; text: string; error?: string; aborted: boolean };
const attempts: Attempt[] = [];
/** What the guest's stat answers for the path, in order (the last repeats). */
let stats: Array<{ ok: boolean; size?: number; is_dir?: boolean; error?: string } | 'throw'>;
let statCalls = 0;
let statDelayMs = 0;
const deletes: string[] = [];
/** What the guest's write_file does on each call, in order (the last repeats). */
let plan: Array<'ok' | 'reset-after-first-chunk'>;
/** When the stat answered and when the guest got its first byte (performance.now()). */
let statAnsweredAt = 0;
let firstGuestByteAt = 0;
let statAskedWithSpoolBytes = -1;
/** Bytes the test client has handed to the request body so far. */
let clientSent = 0;
let onGuestBytes: (n: number) => void = () => {};
const actualInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...actualInvm,
  hostHeartbeating: () => true,
  statFile: async () => {
    const s = stats[Math.min(statCalls++, stats.length - 1)]!;
    statAskedWithSpoolBytes = clientSent;
    if (statDelayMs) await new Promise((r) => setTimeout(r, statDelayMs));
    statAnsweredAt = performance.now();
    if (s === 'throw') throw new Error('vsock rpc proxy: connect ECONNREFUSED');
    return s;
  },
  deletePath: async (_id: string, path: string) => { deletes.push(path); return { ok: true }; },
  writeFileStream: async (_id: string, path: string, body: ReadableStream<Uint8Array>, size: number,
    _mode?: number, _timeout?: number, signal?: AbortSignal) => {
    const step = plan[Math.min(attempts.length, plan.length - 1)];
    const a: Attempt = { path, bytes: 0, text: '', aborted: false };
    attempts.push(a);
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    const onAbort = () => { a.aborted = true; reader.cancel(signal?.reason).catch(() => {}); };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        if (!firstGuestByteAt) firstGuestByteAt = performance.now();
        chunks.push(next.value);
        a.bytes += next.value.byteLength;
        onGuestBytes(a.bytes);
        if (step === 'reset-after-first-chunk') throw Object.assign(new Error('The socket connection was closed unexpectedly.'), { code: 'ECONNRESET' });
      }
      if (a.aborted) throw Object.assign(new Error('file write aborted'), { name: 'AbortError' });
      if (a.bytes !== size) throw new Error(`write_file source truncated: ${a.bytes} < ${size}`);
      a.text = new TextDecoder().decode(Buffer.concat(chunks));
      return { ok: true, size, file_mode: 0o644 };
    } catch (e) {
      a.error = (e as Error).message;
      reader.cancel(e).catch(() => {});
      throw e;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  },
}));

const config = await import('../config');
const { sandboxesRoute } = await import('./sandboxes');
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: 'org_a', userId: 'usr_1', apiKeyId: null }); await next(); });
app.route('/', sandboxesRoute);

const A = 'a'.repeat(64 * 1024);
const B = 'b'.repeat(32 * 1024);
const enc = (s: string) => new TextEncoder().encode(s);
const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MISSING = { ok: false, error: 'stat /w/new.bin: no such file or directory' };

/**
 * A client that sends A, then waits (up to 500 ms) until the guest holds A
 * before it sends B and ends. `guestHadA`: the guest held A when the client sent
 * the rest, true only when the write streams.
 */
async function putInTwoHalves(opts: { abortAfterA?: boolean; contentLength?: boolean; query?: string; route?: string; body?: [string, string] } = {}) {
  const [first, rest] = opts.body ?? [A, B];
  let held = 0;
  let sawA!: () => void;
  const aLanded = new Promise<void>((r) => { sawA = r; });
  onGuestBytes = (n) => { held = n; if (n >= first.length) sawA(); };
  const ctl = new AbortController();
  let guestHadA = false;
  let step = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      if (step++ === 0) { c.enqueue(enc(first)); clientSent += first.length; return; }
      await Promise.race([aLanded, nap(500)]);
      guestHadA = held >= first.length;
      if (opts.abortAfterA) { ctl.abort(); c.error(Object.assign(new Error('client gone'), { name: 'AbortError' })); return; }
      c.enqueue(enc(rest));
      clientSent += rest.length;
      c.close();
    },
  });
  const headers: Record<string, string> = { 'content-type': 'application/octet-stream' };
  if (opts.contentLength !== false) headers['content-length'] = String(first.length + rest.length);
  const req = new Request(`http://cp.test/sbx_n/${opts.route ?? 'files'}?path=/w/new.bin${opts.query ?? ''}`,
    { method: 'PUT', body, headers, signal: ctl.signal, duplex: 'half' } as any);
  const res = await app.request(req);
  return { res, guestHadA };
}

const spoolFiles = () => readdirSync(spoolDir, { recursive: true }).filter((f) => String(f).endsWith('.upload'));
const orgFlag = (on: boolean | undefined) =>
  config.__setConfigValueForTest(config.K.ORG_OVERRIDES, on === undefined ? undefined : { org_a: { filesPutStreamNew: on } });

beforeEach(() => {
  row = { id: 'sbx_n', orgId: 'org_a', state: 'running', hostId: 'host_1', deletedAt: null, internalIp: '10.0.0.9', envVars: {}, metadata: {} };
  attempts.length = 0;
  deletes.length = 0;
  stats = [MISSING];
  statCalls = 0;
  statDelayMs = 0;
  plan = ['ok'];
  statAnsweredAt = 0;
  firstGuestByteAt = 0;
  statAskedWithSpoolBytes = -1;
  clientSent = 0;
  delete process.env.PT_FILE_PUT_STREAM;
  orgFlag(true);
});
afterEach(() => {
  onGuestBytes = () => {};
  orgFlag(undefined);
  config.__setConfigValueForTest(config.K.FILES_PUT_STREAM_NEW, undefined);
});

test('off by default: a plain PUT of a new path keeps the plain order and stats nothing', async () => {
  orgFlag(undefined);
  expect(config.filesPutStreamNewEnabled('org_a')).toBe(false);
  const { res, guestHadA } = await putInTwoHalves();
  expect(res.status).toBe(200);
  expect(((await res.json()) as any).streamed).toBeUndefined();
  expect(guestHadA).toBe(false);
  expect(statCalls).toBe(0);
  expect(attempts[0]!.text).toBe(A + B);
});

test('on, and the path is new: the guest has the first bytes before the body ends, and the file is whole', async () => {
  const { res, guestHadA } = await putInTwoHalves();
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ ok: true, size: A.length + B.length, streamed: true });
  expect(guestHadA).toBe(true);
  expect(statCalls).toBe(1);
  expect(attempts.length).toBe(1);
  expect(attempts[0]!.text).toBe(A + B);
  expect(deletes).toEqual([]);
  expect(spoolFiles()).toEqual([]);
});

test('the global flag turns it on too, and an org override of false turns it off for that org', async () => {
  orgFlag(undefined);
  config.__setConfigValueForTest(config.K.FILES_PUT_STREAM_NEW, true);
  expect((await putInTwoHalves()).guestHadA).toBe(true);
  attempts.length = 0;
  orgFlag(false);
  const off = await putInTwoHalves();
  expect(off.guestHadA).toBe(false);
  expect(attempts[0]!.text).toBe(A + B);
});

test('an existing file, a directory, a busy volume or a failed stat: the plain order from the complete spool', async () => {
  for (const s of [
    { ok: true, size: 5, is_dir: false },
    { ok: true, size: 4096, is_dir: true },
    { ok: false, error: 'volume_busy: /w is being mounted' },
    { ok: false, error: 'stat /w/new.bin: permission denied' },
    'throw' as const,
  ]) {
    attempts.length = 0;
    stats = [s];
    statCalls = 0;
    const { res, guestHadA } = await putInTwoHalves();
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).streamed).toBeUndefined();
    expect(guestHadA).toBe(false);
    expect(attempts.length).toBe(1);
    expect(attempts[0]!.text).toBe(A + B);
  }
  expect(deletes).toEqual([]);
  expect(spoolFiles()).toEqual([]);
});

test('the stat is asked once the first byte is in, and the write waits for its answer', async () => {
  statDelayMs = 150;
  const { res } = await putInTwoHalves();
  expect(res.status).toBe(200);
  expect(statCalls).toBe(1);
  // Asked after the body's first bytes reached the control plane, not as the request arrived.
  expect(statAskedWithSpoolBytes).toBeGreaterThan(0);
  // The guest saw no byte before the stat said the path is new (and the stat had answered by the reply).
  expect(statAnsweredAt).toBeGreaterThan(0);
  expect(firstGuestByteAt).toBeGreaterThanOrEqual(statAnsweredAt);
  expect(attempts.length).toBe(1);
  expect(attempts[0]!.text).toBe(A + B);
});

test('a PUT whose body fails before its first byte never stats the guest', async () => {
  const res = await app.request(new Request('http://cp.test/sbx_n/files?path=/w/new.bin', {
    method: 'PUT', body: new ReadableStream({ start(c) { c.error(new Error('client gone')); } }),
    headers: { 'content-length': String(A.length + B.length) }, duplex: 'half',
  } as any));
  expect(res.status).toBeGreaterThanOrEqual(400);
  expect(statCalls).toBe(0);
  expect(attempts.length).toBe(0);
});

test('the streamed write fails while the body arrives whole: written again from the complete spool, without streamed', async () => {
  plan = ['reset-after-first-chunk', 'ok'];
  const { res } = await putInTwoHalves();
  expect(res.status).toBe(200);
  const out = await res.json() as any;
  expect(out).toMatchObject({ ok: true, size: A.length + B.length });
  expect(out.streamed).toBeUndefined();
  expect(attempts.length).toBe(2);
  expect(attempts[0]!.error).toContain('closed unexpectedly');
  expect(attempts[1]!.text).toBe(A + B);
  expect(spoolFiles()).toEqual([]);
});

test('the client goes away mid-body: 499, the write is stopped, and nothing is removed on its behalf', async () => {
  const { res, guestHadA } = await putInTwoHalves({ abortAfterA: true });
  expect(res.status).toBe(499);
  expect(guestHadA).toBe(true);
  expect(attempts.length).toBe(1);
  expect(attempts[0]!.error).toBeDefined();
  // A removal by path could not tell this write's partial file from one a retry put there meanwhile.
  expect(deletes).toEqual([]);
  expect(statCalls).toBe(1);
  expect(spoolFiles()).toEqual([]);
});

test('stream=true, the atomic route, no Content-Length, or a body under the minimum: not this path', async () => {
  const streamed = await putInTwoHalves({ query: '&stream=true' });
  expect(streamed.guestHadA).toBe(true);
  expect(statCalls).toBe(0);
  for (const opts of [{ route: 'files/atomic' }, { contentLength: false }, { body: ['x'.repeat(1024), 'y'.repeat(1024)] as [string, string] }]) {
    attempts.length = 0;
    const { res, guestHadA } = await putInTwoHalves(opts);
    expect(res.status).toBe(200);
    expect(guestHadA).toBe(false);
    expect(attempts.length).toBe(1);
  }
  expect(statCalls).toBe(0);
});

test('PT_FILE_PUT_STREAM=0 switches it off with stream=true', async () => {
  process.env.PT_FILE_PUT_STREAM = '0';
  const { res, guestHadA } = await putInTwoHalves();
  expect(res.status).toBe(200);
  expect(guestHadA).toBe(false);
  expect(statCalls).toBe(0);
});
