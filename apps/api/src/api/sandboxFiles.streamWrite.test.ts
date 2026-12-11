// PUT /v1/sandboxes/:id/files?stream=true: THE GUEST WRITES WHILE THE BODY ARRIVES.
//
// A plain PUT spools the whole body, then sends it to the guest, so a large
// write costs the upload plus the copy into the guest (Dev 2026-12-11: a
// 16 MiB copy CP -> host -> guest took 150-200 ms after a 300-450 ms upload).
// A scratch write (the SDKs' parts) asks for stream=true: the guest reads the
// spool as it grows. These tests pin that the guest has bytes before the body
// ends, that a failed body stops the guest's write, that a failed guest write
// is redone from the complete spool, and that everything else keeps the plain
// order.
import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const spoolDir = mkdtempSync(join(tmpdir(), 'pt-files-streamwrite-'));
process.env.PT_FILE_UPLOAD_SPOOL_DIR = spoolDir;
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

type Attempt = { bytes: number; text: string; error?: string; aborted: boolean };
/** What the guest's write_file does on each call, in order (the last repeats). */
let plan: Array<'ok' | 'reset-after-first-chunk'>;
const attempts: Attempt[] = [];
/** Resolved with the bytes the guest holds, each time it gets more. */
let onGuestBytes: (n: number) => void = () => {};
const actualInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...actualInvm,
  hostHeartbeating: () => true,
  writeFileStream: async (_id: string, _path: string, body: ReadableStream<Uint8Array>, size: number,
    _mode?: number, _timeout?: number, signal?: AbortSignal) => {
    const step = plan[Math.min(attempts.length, plan.length - 1)];
    const a: Attempt = { bytes: 0, text: '', aborted: false };
    attempts.push(a);
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    const onAbort = () => { a.aborted = true; reader.cancel(signal?.reason).catch(() => {}); };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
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

const { sandboxesRoute } = await import('./sandboxes');
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId: 'org_a', userId: 'usr_1', apiKeyId: null }); await next(); });
app.route('/', sandboxesRoute);

const A = 'a'.repeat(64 * 1024);
const B = 'b'.repeat(32 * 1024);
const enc = (s: string) => new TextEncoder().encode(s);
const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * A client that sends A, then waits (up to 500 ms) until the guest holds A
 * before it sends B and ends. `guestHadA` is whether the guest held A at the
 * moment the client sent the rest: true only when the write streams.
 */
async function putInTwoHalves(query: string, opts: { abortAfterA?: boolean; contentLength?: boolean; route?: string } = {}) {
  let held = 0;
  let sawA!: () => void;
  const aLanded = new Promise<void>((r) => { sawA = r; });
  onGuestBytes = (n) => { held = n; if (n >= A.length) sawA(); };
  const ctl = new AbortController();
  let guestHadA = false;
  let step = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      if (step++ === 0) { c.enqueue(enc(A)); return; }
      await Promise.race([aLanded, nap(500)]);
      guestHadA = held >= A.length;
      if (opts.abortAfterA) { ctl.abort(); c.error(Object.assign(new Error('client gone'), { name: 'AbortError' })); return; }
      c.enqueue(enc(B));
      c.close();
    },
  });
  const headers: Record<string, string> = { 'content-type': 'application/octet-stream' };
  if (opts.contentLength !== false) headers['content-length'] = String(A.length + B.length);
  const req = new Request(`http://cp.test/sbx_w/${opts.route ?? 'files'}?path=/w/.pt-part-0${query}`,
    { method: 'PUT', body, headers, signal: ctl.signal, duplex: 'half' } as any);
  const res = await app.request(req);
  return { res, guestHadA };
}

const spoolFiles = () => readdirSync(spoolDir, { recursive: true }).filter((f) => String(f).endsWith('.upload'));

beforeEach(() => {
  row = { id: 'sbx_w', orgId: 'org_a', state: 'running', hostId: 'host_1', deletedAt: null, internalIp: '10.0.0.9', envVars: {}, metadata: {} };
  attempts.length = 0;
  plan = ['ok'];
  delete process.env.PT_FILE_PUT_STREAM;
});
afterEach(() => { onGuestBytes = () => {}; });

test('stream=true: the guest has the first bytes before the body ends, and the file is whole', async () => {
  const { res, guestHadA } = await putInTwoHalves('&stream=true');
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ ok: true, size: A.length + B.length, streamed: true });
  // Before this change the guest saw nothing until the client had sent B.
  expect(guestHadA).toBe(true);
  expect(attempts.length).toBe(1);
  expect(attempts[0]!.text).toBe(A + B);
  expect(spoolFiles()).toEqual([]);
});

test('a plain PUT keeps its order: the guest gets nothing until the whole body is spooled', async () => {
  let guestBytesWhileSending = 0;
  onGuestBytes = (n) => { guestBytesWhileSending = Math.max(guestBytesWhileSending, n); };
  let step = 0;
  let seenBeforeEnd = -1;
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      if (step++ === 0) { c.enqueue(enc(A)); return; }
      await nap(150);
      seenBeforeEnd = guestBytesWhileSending;
      c.enqueue(enc(B));
      c.close();
    },
  });
  const res = await app.request(new Request('http://cp.test/sbx_w/files?path=/w/f', {
    method: 'PUT', body, headers: { 'content-length': String(A.length + B.length) }, duplex: 'half',
  } as any));
  expect(res.status).toBe(200);
  const out = await res.json() as any;
  expect(out.streamed).toBeUndefined();
  expect(seenBeforeEnd).toBe(0);
  expect(attempts[0]!.text).toBe(A + B);
});

test('stream=true and the client goes away mid-body: 499, the guest write is stopped, nothing is written again', async () => {
  const { res, guestHadA } = await putInTwoHalves('&stream=true', { abortAfterA: true });
  expect(res.status).toBe(499);
  expect(guestHadA).toBe(true);
  expect(attempts.length).toBe(1);
  expect(attempts[0]!.error).toBeDefined();
  expect(attempts[0]!.text).toBe('');
  expect(spoolFiles()).toEqual([]);
});

test('stream=true and the guest write fails while the body arrives whole: written again from the complete spool', async () => {
  plan = ['reset-after-first-chunk', 'ok'];
  const { res } = await putInTwoHalves('&stream=true');
  expect(res.status).toBe(200);
  const out = await res.json() as any;
  expect(out).toMatchObject({ ok: true, size: A.length + B.length });
  expect(out.streamed).toBeUndefined();
  expect(attempts.length).toBe(2);
  expect(attempts[0]!.error).toContain('closed unexpectedly');
  expect(attempts[1]!.text).toBe(A + B);
  expect(spoolFiles()).toEqual([]);
});

test('PT_FILE_PUT_STREAM=0 ignores stream=true: the plain order', async () => {
  process.env.PT_FILE_PUT_STREAM = '0';
  const { res, guestHadA } = await putInTwoHalves('&stream=true');
  expect(res.status).toBe(200);
  expect(((await res.json()) as any).streamed).toBeUndefined();
  expect(guestHadA).toBe(false);
  expect(attempts.length).toBe(1);
  expect(attempts[0]!.text).toBe(A + B);
});

test('stream=true without a Content-Length, or on the atomic route, keeps the plain order', async () => {
  const chunked = await putInTwoHalves('&stream=true', { contentLength: false });
  expect(chunked.res.status).toBe(200);
  expect(chunked.guestHadA).toBe(false);
  expect(((await chunked.res.json()) as any).streamed).toBeUndefined();
  attempts.length = 0;
  const atomic = await putInTwoHalves('&stream=true', { route: 'files/atomic' });
  expect(atomic.res.status).toBe(200);
  expect(atomic.guestHadA).toBe(false);
  expect(((await atomic.res.json()) as any).streamed).toBeUndefined();
});
