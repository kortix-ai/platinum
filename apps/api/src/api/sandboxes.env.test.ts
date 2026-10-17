import { beforeEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

let row: any;
let writes: any[];
mock.module('../db/client', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => row ? [row] : [] }) }) }),
    update: () => ({ set: (value: any) => ({ where: async () => { writes.push(value); } }) }),
  },
  sql: {}, url: '',
}));
const { sandboxesRoute } = await import('./sandboxes');
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: 'org_test', apiKeyId: 'key_test' });
  await next();
});
app.route('/', sandboxesRoute);

beforeEach(() => {
  row = { id: 'sbx_test', orgId: 'org_test', runtime: 'microvm', state: 'running', deletedAt: null,
    envVars: { ROTATE: 'old-fixture', KEEP: 'keep-fixture', REMOVE: 'remove-fixture' } };
  writes = [];
});
const patch = (body: unknown) => app.request('/sbx_test/env', {
  method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

test('env PATCH merges and deletes keys without returning values or changing other fields', async () => {
  const response = await patch({ env: { ROTATE: 'new-fixture', REMOVE: null }, auto_resume: false });
  expect(response.status).toBe(200);
  expect(writes).toHaveLength(1);
  expect(writes[0].envVars).toEqual({ ROTATE: 'new-fixture', KEEP: 'keep-fixture' });
  const text = await response.text();
  // A running sandbox's next command sees the change, removals included (sandboxEnvExec.ts).
  expect(JSON.parse(text)).toMatchObject({ id: 'sbx_test', env_var_keys: ['KEEP', 'ROTATE'], applies: 'next_exec' });
  for (const value of ['old-fixture', 'new-fixture', 'keep-fixture', 'remove-fixture']) expect(text).not.toContain(value);
});

test.each([{}, { env: null }, { env: [] }, { env: { A: 3 } }, { env: { A: false } }])('invalid env body is refused before writing: %j', async body => {
  const response = await patch(body);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ code: 'invalid_env' });
  expect(writes).toEqual([]);
});

test.each(['missing', 'deleted'])('%s sandbox cannot be patched', async kind => {
  if (kind === 'missing') row = undefined;
  else row.deletedAt = new Date();
  expect((await patch({ env: { A: 'fixture' } })).status).toBe(404);
  expect(writes).toEqual([]);
});

test('patch cannot override Cell-managed storage', async () => {
  row.runtime = 'cell';
  const response = await patch({ env: { AWS_ACCESS_KEY_ID: 'fixture' } });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'runtime_manages_storage' });
  expect(writes).toEqual([]);
});

test('size limit applies to the merged result, including multibyte values', async () => {
  row.envVars = { KEEP: 'é'.repeat(100_000) };
  const response = await patch({ env: { ADD: 'é'.repeat(40_000) } });
  expect(response.status).toBe(413);
  expect(await response.json()).toMatchObject({ code: 'env_too_large', limit: 256 * 1024 });
  expect(writes).toEqual([]);
});

test('a removal is recorded for the command paths to unset; a key set again leaves the list', async () => {
  row.metadata = { envUnset: ['OLD'], res: { cpuPct: 1 } };
  const response = await patch({ env: { REMOVE: null, OLD: 'back-fixture' } });
  expect(response.status).toBe(200);
  // jsonb_set on the one key, never a whole-object write over the heartbeat's keys.
  // The drizzle SQL object: literal chunks carry `value: string[]`, bound params are plain values.
  const chunks = (writes[0].metadata.queryChunks as any[])
    .map((ch) => (Array.isArray(ch?.value) ? ch.value.join('') : typeof ch === 'string' ? ch : ''))
    .join('');
  expect(chunks).toContain('jsonb_set');
  expect(chunks).toContain('["REMOVE"]');
  expect(chunks).not.toContain('"OLD"');
});

test('a stopped sandbox reports next_start', async () => {
  row.state = 'stopped';
  expect(await (await patch({ env: { A: 'fixture' } })).json()).toMatchObject({ applies: 'next_start' });
});
