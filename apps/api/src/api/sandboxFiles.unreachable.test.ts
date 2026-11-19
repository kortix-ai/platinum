// The file API while the sandbox's host agent restarts, and while a pull has
// a volume unmounted. Neither is an answer about the path: a 404 told a client
// that an existing file was gone (volume history checker, kill -9 of the host
// agent: GET /files answered 404 not_found "Unable to connect"). Both are
// retryable refusals: 503 unavailable and 409 volume_busy.
import { beforeEach, expect, mock, test } from 'bun:test';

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

// What bun throws when nothing listens on the host agent's port.
const refused = () => Object.assign(new Error('Unable to connect. Is the computer able to access the url?'), { code: 'ConnectionRefused' });
let fail: () => unknown = refused;
let reads = 0;
const actualInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...actualInvm,
  // A host that stopped heartbeating fails on the first refusal: no 12 s of retries in a test.
  hostHeartbeating: () => false,
  readFileStream: async () => { reads++; throw fail(); },
  statFile: async () => { throw fail(); },
  listDir: async () => { throw fail(); },
  deletePath: async () => { throw fail(); },
  mkdir: async () => { throw fail(); },
}));

const { sandboxesRoute } = await import('./sandboxes');
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId: 'org_a', userId: 'usr_1', apiKeyId: null }); await next(); });
app.route('/', sandboxesRoute);

beforeEach(() => {
  row = { id: 'sbx_s', orgId: 'org_a', state: 'running', hostId: 'host_1', deletedAt: null, internalIp: '10.0.0.9', envVars: {}, metadata: {} };
  fail = refused;
  reads = 0;
});

const calls: Array<[string, string]> = [
  ['GET', '/sbx_s/files?path=/root/x'],
  ['GET', '/sbx_s/files/stat?path=/root/x'],
  ['GET', '/sbx_s/files/list?path=/root'],
  ['DELETE', '/sbx_s/files?path=/root/x'],
  ['POST', '/sbx_s/files/mkdir?path=/root/d'],
];

test('a host agent that does not answer is a retryable 503, never a 404', async () => {
  for (const [method, url] of calls) {
    const res = await app.request(url, { method });
    expect([method, url, res.status]).toEqual([method, url, 503]);
    const body = await res.json() as any;
    expect(body.code).toBe('unavailable');
    expect(body.retryable).toBe(true);
    expect(res.headers.get('retry-after')).toBe('2');
    expect(res.headers.get('should-retry')).toBe('true');
  }
});

test('a connection the host agent cut, and a guest the proxy could not dial, are 503 too', async () => {
  for (const f of [
    () => Object.assign(new Error('The socket connection was closed unexpectedly.'), { code: 'ECONNRESET' }),
    () => new Error('vsock read_file proxy 502: vsock dial: connection refused'),
  ]) {
    fail = f;
    const res = await app.request('/sbx_s/files?path=/root/x');
    expect(res.status).toBe(503);
  }
});

test('a path under a volume a pull has unmounted is 409 volume_busy', async () => {
  fail = () => new Error('volume_busy: the volume at /data is being pulled and is not mounted; retry shortly');
  for (const [method, url] of calls) {
    const res = await app.request(url.replace('/root', '/data'), { method });
    expect([method, url, res.status]).toEqual([method, url, 409]);
    const body = await res.json() as any;
    expect(body.code).toBe('volume_busy');
    expect(body.retryable).toBe(true);
    expect(res.headers.get('should-retry')).toBe('true');
  }
});

test('a volume detached while the request waited for it is 409 volume_detached, not retryable', async () => {
  fail = () => new Error('volume_detached: the volume at /data was detached');
  for (const [method, url] of calls) {
    const res = await app.request(url.replace('/root', '/data'), { method });
    expect([method, url, res.status]).toEqual([method, url, 409]);
    const body = await res.json() as any;
    expect(body.code).toBe('volume_detached');
    expect(body.retryable).toBe(false);
    expect(res.headers.get('should-retry')).toBe('false');
  }
});

test('a missing file is still the 404 path_not_found it was', async () => {
  fail = () => new Error('open /root/x: no such file or directory');
  const res = await app.request('/sbx_s/files?path=/root/x');
  expect(res.status).toBe(404);
  expect((await res.json() as any).code).toBe('path_not_found');
  expect(reads).toBe(1);
});

// The other side of the 503: a reply the guest DID send, over the 16 MiB frame
// cap. The host agent answers it 502 "oversized framed reply N" (vsockrpc.go),
// which wore the unreachable shape, so a directory too big to list answered 503
// unavailable "Retry" on every try (prod 2026-11-16, ~80k long names).
test('a listing over the reply cap is 413 list_too_large, not a retryable 503', async () => {
  const hostText = 'vsock-rpc proxy 502: oversized framed reply 17000123\n';
  for (const f of [
    // The host agent's text on a plain error, as the client threw it before …
    () => new Error(hostText),
    // … and what it throws now (invmAgent.ts RpcReplyTooLarge).
    () => new (actualInvm as any).RpcReplyTooLarge(hostText, 17000123),
  ]) {
    fail = f;
    const res = await app.request('/sbx_s/files/list?path=/root/big');
    expect(res.status).toBe(413);
    const body = await res.json() as any;
    expect(body.code).toBe('list_too_large');
    expect(body.retryable).toBe(false);
    expect(body.max_bytes).toBe(16 * 1024 * 1024);
    expect(body.error).toContain('/root/big');
    expect(body.error).toContain('files/find');
    expect(body.error).not.toMatch(/retry/i);
    expect(res.headers.get('should-retry')).toBe('false');
    expect(res.headers.get('retry-after')).toBeNull();
  }
});

// A file the guest found and that is over what one download returns. The
// client threw "file too large: N > M" and the route's catch-all made it 404
// not_found (prod 2026-11-16, a 256 MiB + 1 file): a client took a present
// file for a missing one.
test('a file over the download cap is 413 file_too_large with both sizes, not 404', async () => {
  fail = () => new (actualInvm as any).FileTooLargeToRead(268435457, 268435456);
  const res = await app.request('/sbx_s/files?path=/root/big.bin');
  expect(res.status).toBe(413);
  const body = await res.json() as any;
  expect(body.code).toBe('file_too_large');
  expect(body.size).toBe(268435457);
  expect(body.max_bytes).toBe(268435456);
  expect(body.error).toContain('/root/big.bin');
  expect(body.error).toContain('offset and limit');
  expect(reads).toBe(1);
});
