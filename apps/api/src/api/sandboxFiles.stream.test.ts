// GET/HEAD/PUT /v1/sandboxes/:id/files admission and release.
//
// A streamed download holds a per-org transfer slot for as long as the client
// reads; an upload holds a slot, a memory envelope and a disk spool until the
// guest write finishes. These tests pin that every one of those is released
// exactly once on every way a transfer can end.
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Read at module load by bodyBudget.ts / limits.ts / fileUploadSpool.ts, so set
// before any of them is imported (all imports below are dynamic).
const spoolDir = mkdtempSync(join(tmpdir(), 'pt-files-stream-'));
process.env.PT_FILE_UPLOAD_SPOOL_DIR = spoolDir;
process.env.PT_BODY_BUDGET_MAX_TRANSFERS_PER_ORG = '2';
process.env.PT_MAX_REQUEST_BODY_BYTES = String(64 * 1024);
process.env.PT_VSOCK_RPC_PROXY_MAX_REQUEST_BYTES = String(32 * 1024);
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

// Count what the route (and the spool) take from the real transfer pool.
const actualBudget = await import('../bodyBudget');
// Captured before mock.module: the namespace's live bindings are replaced by the mock.
const realAcquireBodyTransfer = actualBudget.acquireBodyTransfer;
const bodyBudgetStats = actualBudget.bodyBudgetStats;
const transferCalls: Array<string | null | undefined> = [];
let transferReleases = 0;
mock.module('../bodyBudget', () => ({
  ...actualBudget,
  acquireBodyTransfer: async (orgId: string | null | undefined, waitMs?: number, signal?: AbortSignal) => {
    transferCalls.push(orgId);
    const release = await realAcquireBodyTransfer(orgId, waitMs, signal);
    // Every call counts: "exactly once" means no caller leans on idempotence.
    return () => { transferReleases++; release(); };
  },
}));

type ReadImpl = (range?: { offset: number; length: number }, signal?: AbortSignal) => Promise<any>;
type WriteImpl = (body: ReadableStream<Uint8Array>, size: number) => Promise<void>;
let readImpl: ReadImpl;
let writeImpl: WriteImpl;
let readCalls = 0;
let statCalls = 0;
const actualInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...actualInvm,
  statFile: async () => { statCalls++; return { ok: true, size: 9, mode: 0o600 }; },
  readFileStream: async (_id: string, _path: string, _t: number, _admit: unknown, range?: any, signal?: AbortSignal) => {
    readCalls++;
    return readImpl(range, signal);
  },
  // A current agent's ack: file_mode is the mode the written file has.
  writeFileStream: async (_id: string, _path: string, body: ReadableStream<Uint8Array>, size: number, mode: number) => {
    await writeImpl(body, size);
    return { ok: true, size, mode, file_mode: mode };
  },
}));

const { fileUploadSpoolStats } = await import('../fileUploadSpool');
const { sandboxesRoute } = await import('./sandboxes');

let orgId = 'org_a';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId, userId: 'usr_1', apiKeyId: null }); await next(); });
app.route('/', sandboxesRoute);

const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));
const enc = new TextEncoder();

/** A pull-based 3-chunk source that records how it settled. */
function slowSource() {
  const state = { pulls: 0, cancels: 0 };
  const chunks = ['abc', 'def', 'ghi'];
  const stream = new ReadableStream<Uint8Array>({
    async pull(c) {
      await nap(5);
      const next = chunks[state.pulls++];
      if (next === undefined) c.close(); else c.enqueue(enc.encode(next));
    },
    cancel() { state.cancels++; },
  });
  return { stream, state };
}

function fullRead(source: ReturnType<typeof slowSource>) {
  return async () => ({ size: 9, mode: 0o640, body: source.stream, stream: source.stream, returned: 9, eof: true });
}

const settleTurn = () => nap(20);

beforeEach(() => {
  row = { id: 'sbx_s', orgId: 'org_a', state: 'running', hostId: 'host_1', deletedAt: null, internalIp: '10.0.0.9', envVars: {}, metadata: {} };
  orgId = 'org_a';
  transferCalls.length = 0; transferReleases = 0; readCalls = 0; statCalls = 0;
  readImpl = async () => { throw new Error('unexpected read'); };
  writeImpl = async () => { throw new Error('unexpected write'); };
});

function expectIdle() {
  const s = bodyBudgetStats();
  expect({ activeTransfers: s.activeTransfers, inUseBytes: s.inUseBytes, transferWaiters: s.transferWaiters })
    .toEqual({ activeTransfers: 0, inUseBytes: 0, transferWaiters: 0 });
}

test('GET streams the body and releases the transfer once, after the client has read it all', async () => {
  const source = slowSource();
  readImpl = fullRead(source);
  const res = await app.request('/sbx_s/files?path=/tmp/x');
  expect(res.status).toBe(200);
  expect(res.body).toBeInstanceOf(ReadableStream);
  expect(res.headers.get('x-pt-mode')).toBe('640');
  expect(transferCalls).toEqual(['org_a']);
  // The handler has returned but nothing has been sent yet: the slot is held.
  expect(source.state.pulls).toBeLessThan(3);
  expect(transferReleases).toBe(0);
  expect(bodyBudgetStats().activeTransfers).toBe(1);

  expect(await res.text()).toBe('abcdefghi');
  await settleTurn();
  expect(transferReleases).toBe(1);
  expect(source.state.cancels).toBe(0);
  expectIdle();
});

test('GET puts the download under the bounded drain timeout while the body is open, then re-arms it when the body settles', async () => {
  const calls: Array<[Request, number]> = [];
  const server = { timeout: (req: Request, seconds: number) => { calls.push([req, seconds]); } };
  const source = slowSource();
  readImpl = fullRead(source);
  const req = new Request('http://cp.test/sbx_s/files?path=/tmp/x');
  const res = await app.request(req, undefined, server);
  expect(res.status).toBe(200);
  expect(calls.map(([, s]) => s)).toEqual([255]);
  expect(calls[0][0]).toBe(req);
  expect(await res.text()).toBe('abcdefghi');
  await settleTurn();
  expect(calls.map(([, s]) => s)).toEqual([255, 255]);
  expect(transferReleases).toBe(1);

  // A read that fails before a body exists never touches the timeout.
  calls.length = 0;
  readImpl = async () => { throw new Error('no such file or directory'); };
  const missing = await app.request('/sbx_s/files?path=/tmp/missing', undefined, server);
  expect(missing.status).toBe(404);
  expect(calls).toEqual([]);
  expectIdle();
});

test('GET releases the transfer once and cancels the guest stream when the client goes away', async () => {
  const source = slowSource();
  readImpl = fullRead(source);
  const res = await app.request('/sbx_s/files?path=/tmp/x');
  const reader = res.body!.getReader();
  const first = await reader.read();
  expect(new TextDecoder().decode(first.value)).toBe('abc');
  expect(transferReleases).toBe(0);
  await reader.cancel(new Error('client disconnected'));
  await settleTurn();
  expect(transferReleases).toBe(1);
  expect(source.state.cancels).toBe(1);
  expectIdle();
});

test('GET range streams 206 with the size contract headers and releases once', async () => {
  const source = slowSource();
  let seen: any;
  readImpl = async (range) => { seen = range; return { size: 100, mode: 0o644, body: source.stream, stream: source.stream, returned: 9, eof: false }; };
  const res = await app.request('/sbx_s/files?path=/tmp/x&offset=10&limit=9');
  expect(res.status).toBe(206);
  expect(seen).toEqual({ offset: 10, length: 9 });
  expect(res.headers.get('x-total-bytes')).toBe('100');
  expect(res.headers.get('x-pt-eof')).toBe('false');
  expect(await res.text()).toBe('abcdefghi');
  await settleTurn();
  expect(transferReleases).toBe(1);
  expectIdle();
});

test('GET releases the transfer when the guest read fails, and keeps the path_not_found contract', async () => {
  readImpl = async () => { throw new Error('open /tmp/x: no such file or directory'); };
  const res = await app.request('/sbx_s/files?path=/tmp/x');
  expect(res.status).toBe(404);
  expect((await res.json() as any).code).toBe('path_not_found');
  expect(transferReleases).toBe(1);
  expectIdle();
});

test('GET aborted while opening the guest read answers 499 and holds nothing', async () => {
  readImpl = async () => { throw Object.assign(new Error('file read aborted'), { name: 'AbortError' }); };
  const res = await app.request('/sbx_s/files?path=/tmp/x');
  expect(res.status).toBe(499);
  expect(transferReleases).toBe(1);
  expectIdle();
});

test('GET for an org at its transfer cap is refused 503 + retry-after while other orgs still stream', async () => {
  const held = [slowSource(), slowSource()];
  let i = 0;
  readImpl = async () => { const s = held[i++]; return { size: 9, mode: 0o644, body: s.stream, stream: s.stream, returned: 9, eof: true }; };
  const a1 = await app.request('/sbx_s/files?path=/tmp/x');
  const a2 = await app.request('/sbx_s/files?path=/tmp/x');
  expect([a1.status, a2.status]).toEqual([200, 200]);

  const refused = await app.request('/sbx_s/files?path=/tmp/x');
  expect(refused.status).toBe(503);
  expect(refused.headers.get('retry-after')).toBe('1');
  expect((await refused.json() as any).code).toBe('overloaded');
  expect(readCalls).toBe(2); // refused before the guest was contacted

  orgId = 'org_b';
  const other = slowSource();
  readImpl = fullRead(other);
  const b = await app.request('/sbx_s/files?path=/tmp/x');
  expect(b.status).toBe(200);
  expect(await b.text()).toBe('abcdefghi');

  await a1.body!.cancel();
  await a2.body!.cancel();
  await settleTurn();
  expect(transferReleases).toBe(3);
  expectIdle();
});

test('HEAD answers from stat with no body, no transfer slot and no guest read', async () => {
  const res = await app.request('/sbx_s/files?path=/tmp/x', { method: 'HEAD' });
  expect(res.status).toBe(200);
  expect(res.headers.get('content-length')).toBe('9');
  expect(await res.text()).toBe('');
  expect({ statCalls, readCalls, transfers: transferCalls.length }).toEqual({ statCalls: 1, readCalls: 0, transfers: 0 });
  expectIdle();
});

function expectSpoolIdle() {
  const s = fileUploadSpoolStats();
  expect({ active: s.active, usedBytes: s.usedBytes }).toEqual({ active: 0, usedBytes: 0 });
  const leftovers = readdirSync(spoolDir, { recursive: true }).filter((f) => String(f).endsWith('.upload'));
  expect(leftovers).toEqual([]);
}

async function drain(body: ReadableStream<Uint8Array>) {
  let n = 0;
  for await (const chunk of body) n += chunk.byteLength;
  return n;
}

test('PUT spools the body, streams it to the guest and releases everything', async () => {
  let wrote = -1;
  writeImpl = async (body, size) => { wrote = await drain(body); expect(wrote).toBe(size); };
  const payload = new Uint8Array(20_000).fill(7);
  const res = await app.request('/sbx_s/files?path=/tmp/up', { method: 'PUT', body: payload, headers: { 'content-length': String(payload.byteLength) } });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, size: 20_000, mode: '644' });
  expect(wrote).toBe(20_000);
  expect(transferCalls).toEqual(['org_a']);
  expect(transferReleases).toBe(1);
  expectIdle();
  expectSpoolIdle();
});

test('PUT whose guest write fails releases the transfer, the envelope and the spool', async () => {
  writeImpl = async (body) => {
    const reader = body.getReader();
    await reader.read();
    await reader.cancel(new Error('guest went away'));
    throw new Error('write_file: guest went away');
  };
  const res = await app.request('/sbx_s/files?path=/tmp/up', { method: 'PUT', body: 'hello world' });
  expect(res.status).toBe(500);
  expect(transferReleases).toBe(1);
  expectIdle();
  expectSpoolIdle();
});

test('PUT whose body overruns the cap mid-stream is 413 and never reaches the guest', async () => {
  let writes = 0;
  writeImpl = async () => { writes++; };
  const big = new ReadableStream<Uint8Array>({
    pull(c) { c.enqueue(new Uint8Array(16 * 1024)); },
  });
  const res = await app.request('/sbx_s/files?path=/tmp/up', { method: 'PUT', body: big, duplex: 'half' } as any);
  expect(res.status).toBe(413);
  expect(writes).toBe(0);
  expect(transferReleases).toBe(transferCalls.length);
  expectIdle();
  expectSpoolIdle();
});

test('PUT whose chunked body Bun cuts at maxRequestBodySize answers (and logs) 413, not 500', async () => {
  let writes = 0;
  writeImpl = async () => { writes++; };
  let pulls = 0;
  const cut = new ReadableStream<Uint8Array>({
    pull(c) {
      if (pulls++ < 1) c.enqueue(new Uint8Array(1024));
      else c.error(new Error('Request body exceeded maxRequestBodySize'));
    },
  });
  const res = await app.request('/sbx_s/files?path=/tmp/up', { method: 'PUT', body: cut, duplex: 'half' } as any);
  expect(res.status).toBe(413);
  expect(await res.json()).toMatchObject({ code: 'payload_too_large' });
  expect(writes).toBe(0);
  expect(transferReleases).toBe(transferCalls.length);
  expectIdle();
  expectSpoolIdle();
});

test('PUT declaring more than the host proxy carries in one write is 413 before anything is admitted', async () => {
  let writes = 0;
  writeImpl = async () => { writes++; };
  const max = actualInvm.maxWriteFilePayloadBytes();
  const payload = new Uint8Array(max + 1);
  const res = await app.request('/sbx_s/files?path=/tmp/up', { method: 'PUT', body: payload, headers: { 'content-length': String(payload.byteLength) } });
  expect(res.status).toBe(413);
  expect(await res.json()).toMatchObject({ code: 'payload_too_large', max_bytes: max });
  expect(writes).toBe(0);
  expect(transferCalls.length).toBe(0);
  expectIdle();
  expectSpoolIdle();
});

test('PUT refused by the write transport guard after spooling is 413 and releases everything', async () => {
  writeImpl = async (body, size) => {
    await body.cancel();
    throw new actualInvm.WriteTooLargeForTransport(size, 10);
  };
  const res = await app.request('/sbx_s/files?path=/tmp/up', { method: 'PUT', body: 'hello world' });
  expect(res.status).toBe(413);
  expect(await res.json()).toMatchObject({ code: 'payload_too_large', max_bytes: 10 });
  expect(transferReleases).toBe(transferCalls.length);
  expectIdle();
  expectSpoolIdle();
});

test('PUT whose client aborts mid-upload answers 499 and releases everything', async () => {
  let writes = 0;
  writeImpl = async () => { writes++; };
  const ctl = new AbortController();
  const trickle = new ReadableStream<Uint8Array>({
    async pull(c) { await nap(10); c.enqueue(new Uint8Array(64)); },
  });
  setTimeout(() => ctl.abort(), 60);
  const req = new Request('http://cp/sbx_s/files?path=/tmp/up', { method: 'PUT', body: trickle, signal: ctl.signal, duplex: 'half' } as any);
  const res = await app.request(req);
  expect(res.status).toBe(499);
  expect(writes).toBe(0);
  expect(transferReleases).toBe(transferCalls.length);
  expectIdle();
  expectSpoolIdle();
});

test('PUT with a malformed Content-Length is 400 before anything is admitted', async () => {
  const res = await app.request('/sbx_s/files?path=/tmp/up', { method: 'PUT', body: 'abc', headers: { 'content-length': '-1' } });
  expect(res.status).toBe(400);
  expect(transferCalls.length).toBe(0);
});
