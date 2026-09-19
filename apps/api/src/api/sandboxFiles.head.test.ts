import { beforeEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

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

let statCalls = 0;
let statResult: any;
let readCalls = 0;
const actualInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...actualInvm,
  statFile: async () => { statCalls++; return statResult; },
  readFileStream: async () => { readCalls++; throw new Error('HEAD must not open read_file'); },
}));

const { sandboxesRoute } = await import('./sandboxes');
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId: 'org_head', userId: 'usr_head', apiKeyId: null }); await next(); });
app.route('/', sandboxesRoute);

beforeEach(() => {
  statCalls = 0; readCalls = 0;
  statResult = { ok: true, size: 7, mode: 0o640 };
  row = { id: 'sbx_head', orgId: 'org_head', state: 'running', hostId: 'host_1', deletedAt: null, internalIp: '10.0.0.9', envVars: {}, metadata: {} };
});

test('HEAD file responses use stat metadata and reserve no response stream', async () => {
  const response = await app.request('/sbx_head/files?path=/tmp/x', { method: 'HEAD' });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-length')).toBe('7');
  expect(response.headers.get('x-pt-mode')).toBe('640');
  expect(await response.text()).toBe('');
  expect({ statCalls, readCalls }).toEqual({ statCalls: 1, readCalls: 0 });
});

test('HEAD range beyond EOF has no payload stream and preserves range headers', async () => {
  const response = await app.request('/sbx_head/files?path=/tmp/x&offset=99&limit=3', { method: 'HEAD' });
  expect(response.status).toBe(206);
  expect(response.headers.get('content-length')).toBe('0');
  expect(response.headers.get('x-total-bytes')).toBe('7');
  expect(response.headers.get('x-pt-eof')).toBe('true');
  expect(readCalls).toBe(0);
});

test('HEAD agrees with GET on paths it cannot download', async () => {
  statResult = { ok: true, size: 4096, mode: 0o755, is_dir: true };
  expect((await app.request('/sbx_head/files?path=/tmp', { method: 'HEAD' })).status).toBe(404);
  statResult = { ok: false, error: 'stat /tmp/nope: no such file or directory' };
  expect((await app.request('/sbx_head/files?path=/tmp/nope', { method: 'HEAD' })).status).toBe(404);
  statResult = { ok: true, size: 7, mode: 0o640 };
  expect((await app.request('/sbx_head/files?path=/tmp/x&limit=0', { method: 'HEAD' })).status).toBe(400);
  expect(readCalls).toBe(0);
});
