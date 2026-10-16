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

let statResult: any;
const actualInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...actualInvm,
  statFile: async () => statResult,
}));

const { sandboxesRoute } = await import('./sandboxes');
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId: 'org_stat', userId: 'usr_stat', apiKeyId: null }); await next(); });
app.route('/', sandboxesRoute);

beforeEach(() => {
  row = { id: 'sbx_stat', orgId: 'org_stat', state: 'running', hostId: 'host_1', deletedAt: null, internalIp: '10.0.0.9', envVars: {}, metadata: {} };
});

// The agent omits zero-valued fields, so a 0-byte file's stat had no `size`
// (giga files.deep.stat_empty_file_has_size, dev 2026-10-16).
test('stat of an empty file says size 0', async () => {
  statResult = { ok: true, exit_code: 0, mode: 0o644, mtime: 1792160000000 };
  const res = await app.request('/sbx_stat/files/stat?path=/tmp/empty');
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, exit_code: 0, size: 0, mode: 0o644, is_dir: false, mtime: 1792160000000 });
});

test('stat passes real values through unchanged', async () => {
  statResult = { ok: true, exit_code: 0, size: 4096, mode: 0o755, is_dir: true, mtime: 1792160000000 };
  const res = await app.request('/sbx_stat/files/stat?path=/tmp');
  expect(await res.json()).toEqual(statResult);
});

test('a guest stat error is still a 404 without the zero fields', async () => {
  statResult = { ok: false, error: 'stat /nope: no such file or directory' };
  const res = await app.request('/sbx_stat/files/stat?path=/nope');
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual({ error: 'stat /nope: no such file or directory' });
});
