// PUT /v1/sandboxes/:id/files/atomic — the atomic whole-file replace.
//
// Its OWN route, not a flag on PUT /:id/files, and that is the load-bearing
// part: a query parameter is ignored by a control plane that predates it, so a
// client asking an older CP for an atomic replace would get the in-place write
// it was trying to avoid, and a 200. A route either exists or 404s.
//
// Three things have to hold, and only the first is about the happy path:
//   1. the atomic route reaches the guest as the replace_file verb.
//   2. an agent that predates the verb produces a 409 the caller can act on,
//      never a 500 and never a quiet fall back to the in-place write.
//   3. PUT /:id/files is EXACTLY the request it was before, down to the
//      arguments writeFileStream is called with and the response body.
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const spoolDir = mkdtempSync(join(tmpdir(), 'pt-files-atomic-'));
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

// Every argument, not just the flag: the non-atomic call has to stay identical.
type WriteCall = { args: any[]; bytes: number };
const writeCalls: WriteCall[] = [];
let writeImpl: (body: ReadableStream<Uint8Array>) => Promise<void> = async () => {};
const actualInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...actualInvm,
  writeFileStream: async (...args: any[]) => {
    const body = args[2] as ReadableStream<Uint8Array>;
    let bytes = 0;
    const call: WriteCall = { args, bytes: 0 };
    writeCalls.push(call);
    await writeImpl(body);
    if (!body.locked) for await (const chunk of body) bytes += chunk.byteLength;
    call.bytes = bytes;
    // A current agent's ack: file_mode is the mode the written file has.
    return { ok: true, size: args[3], mode: args[4], file_mode: args[4] };
  },
}));

const { sandboxesRoute } = await import('./sandboxes');

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId: 'org_a', userId: 'usr_1', apiKeyId: null }); await next(); });
app.route('/', sandboxesRoute);

beforeEach(() => {
  row = { id: 'sbx_s', orgId: 'org_a', state: 'running', hostId: 'host_1', deletedAt: null, internalIp: '10.0.0.9', envVars: {}, metadata: {} };
  writeCalls.length = 0;
  writeImpl = async () => {};
});

const put = (route: string, query: string, body: string) =>
  app.request(`/sbx_s/${route}?${query}`, { method: 'PUT', body, headers: { 'content-length': String(body.length) } });
const putAtomic = (body: string) => put('files/atomic', 'path=/tmp/up', body);
const putPlain = (body: string) => put('files', 'path=/tmp/up', body);

/** The options object writeFileStream was called with (9th argument). */
const optsOf = (call: WriteCall) => call.args[8];

test('the atomic route asks for the replace, and the reply says so', async () => {
  const res = await putAtomic('hello world');
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, size: 11, mode: '644', atomic: true });
  expect(writeCalls).toHaveLength(1);
  expect(optsOf(writeCalls[0])).toEqual({ atomic: true });
  expect(writeCalls[0].bytes).toBe(11);
});

test('a plain PUT is byte-for-byte the request it always was', async () => {
  const res = await putPlain('hello world');
  expect(res.status).toBe(200);
  // No `atomic` key at all — a client parsing this response strictly must not
  // start seeing a new field because the flag exists.
  expect(await res.json()).toEqual({ ok: true, size: 11, mode: '644' });
  const [id, path, , size, mode, timeoutMs, signal, limits, opts] = writeCalls[0].args;
  expect([id, path, size, mode, timeoutMs]).toEqual(['sbx_s', '/tmp/up', 11, 0o644, 120000]);
  expect(signal).toBeInstanceOf(AbortSignal);
  expect(limits).toEqual({});
  expect(opts).toEqual({ atomic: false });
});

test('an atomic= query parameter on the plain route buys nothing', async () => {
  // The flag is not the mechanism and never was: whatever it says, PUT /files
  // is the in-place write. A client that wants the replace has to reach a route
  // an older control plane does not have.
  for (const value of ['true', '1', 'True']) {
    writeCalls.length = 0;
    const res = await put('files', `path=/tmp/up&atomic=${value}`, 'hello world');
    expect(res.status).toBe(200);
    expect(optsOf(writeCalls[0])).toEqual({ atomic: false });
    expect(await res.json()).toEqual({ ok: true, size: 11, mode: '644' });
  }
});

test('the atomic route keeps every guard the plain route has', async () => {
  // One handler, two routes: the path checks, the Content-Length checks and the
  // spool all have to be the same on both, not re-implemented for the new one.
  const nul = await app.request('/sbx_s/files/atomic?path=/tmp/a%00b', { method: 'PUT', body: 'x' });
  expect(nul.status).toBe(400);
  const dots = await app.request('/sbx_s/files/atomic?path=/tmp/../etc/passwd', { method: 'PUT', body: 'x' });
  expect(dots.status).toBe(400);
  const nopath = await app.request('/sbx_s/files/atomic', { method: 'PUT', body: 'x' });
  expect(nopath.status).toBe(400);
  expect(writeCalls).toHaveLength(0);

  // …including the sandbox guards: a gone sandbox 404s with its own code, which
  // is what lets a client tell it apart from a control plane that lacks the route.
  row = null;
  const gone = await putAtomic('hello world');
  expect(gone.status).toBe(404);
  expect((await gone.json() as any).code).toBe('sandbox_not_found');
});

test('a guest agent that predates replace_file is a 409, not a 500', async () => {
  writeImpl = async (body) => {
    await body.cancel('guest refused');
    throw new Error('unknown op: replace_file');
  };
  const res = await putAtomic('hello world');
  expect(res.status).toBe(409);
  const body = await res.json() as any;
  expect(body.code).toBe('atomic_write_unsupported');
  expect(body.error).toContain('predates atomic replace');
  expect(body.error).toContain('/files/atomic');
  expect(body.error).toContain('rebuild the template');
  expect(body.agent_error).toBe('unknown op: replace_file');
});

test('an unknown-op reply on a plain write stays the 500 it was', async () => {
  // Only the atomic path may claim the 409: an `unknown op` on a write_file
  // means something genuinely unexpected, and hiding it behind a 409 about
  // atomic replace would send whoever reads it to rebuild the wrong thing.
  writeImpl = async (body) => {
    await body.cancel('guest refused');
    throw new Error('unknown op: write_file');
  };
  const res = await putPlain('hello world');
  expect(res.status).toBe(500);
  // No `code` here: this mini-app skips the ensureErrorCode middleware, which
  // is what stamps the status-derived code on a bare {error} in the real app.
  expect(await res.json()).toEqual({ error: 'unknown op: write_file' });
});

test('any other guest failure on an atomic write is not mistaken for an old agent', async () => {
  writeImpl = async (body) => {
    await body.cancel('guest refused');
    throw new Error('rename /tmp/.pt-replace.up.0123456789abcdef.tmp: read-only file system');
  };
  const res = await putAtomic('hello world');
  expect(res.status).toBe(500);
  expect((await res.json() as any).error).toContain('read-only file system');
});

// An old agent reads the header, answers `unknown op` and closes; a body still
// streaming through the host proxy then dies on a broken pipe before that reply
// is read. The route has to ask the agent rather than surface the transport error.
const brokenPipe = 'vsock write_file proxy 502: vsock write: write unix @->/var/platinum/data/vms/sbx_s/vsock.sock: write: broken pipe';

test('a large atomic write to an old agent is still the 409, not the broken pipe', async () => {
  writeImpl = async (body) => {
    await body.cancel('guest closed');
    // The follow-up probe (empty path, zero bytes) gets the agent's real answer.
    throw new Error(writeCalls.length === 1 ? brokenPipe : 'unknown op: replace_file');
  };
  const res = await putAtomic('x'.repeat(4096));
  expect(res.status).toBe(409);
  expect((await res.json() as any).code).toBe('atomic_write_unsupported');
  expect(writeCalls).toHaveLength(2);
  const [, probePath, , probeSize] = writeCalls[1].args;
  expect([probePath, probeSize, optsOf(writeCalls[1])]).toEqual(['', 0, { atomic: true }]);
});

test('a broken pipe on a current agent stays the 500 it is', async () => {
  writeImpl = async (body) => {
    await body.cancel('guest closed');
    throw new Error(writeCalls.length === 1 ? brokenPipe : 'path required');
  };
  const res = await putAtomic('x'.repeat(4096));
  expect(res.status).toBe(500);
  expect((await res.json() as any).error).toContain('broken pipe');
});

test('a plain write never probes for replace_file', async () => {
  writeImpl = async (body) => { await body.cancel('guest closed'); throw new Error(brokenPipe); };
  const res = await putPlain('x'.repeat(4096));
  expect(res.status).toBe(500);
  expect(writeCalls).toHaveLength(1);
});
