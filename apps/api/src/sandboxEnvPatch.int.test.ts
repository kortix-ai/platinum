import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type { JSONValue, Sql } from 'postgres';
import { z } from 'zod';
import type { AuthCtx } from './auth';
import { sandboxesRoute } from './api/sandboxes';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';

let pg: Sql;
let orgId = '', templateId = '', hostId = '';
const app = new Hono<{ Variables: { auth: AuthCtx } }>();
app.use('*', async (c, next) => {
  // A key stored with no scopes authenticates as ['*'] (auth.ts); an empty list
  // would be a key that reaches nothing, which no real credential is.
  c.set('auth', { orgId, apiKeyId: null, role: 'org', scopes: ['*'] });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
const storedSchema = z.object({
  env_vars: z.record(z.string(), z.string()), auto_resume: z.boolean(),
  metadata: z.object({ envUnset: z.array(z.string()).optional() }).passthrough(),
});
const responseSchema = z.object({ id: z.string(), env_var_keys: z.array(z.string()), applies: z.enum(['next_exec', 'next_start']) });
const errorSchema = z.object({ code: z.string() });

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  orgId = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  hostId = await makeHost(pg, { state: 'ready' });
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id=${orgId})`;
  await pg`DELETE FROM sandboxes WHERE org_id=${orgId}`;
  await pg`DELETE FROM templates WHERE id=${templateId}`;
  await pg`DELETE FROM hosts WHERE id=${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});
async function fixture(env: Record<string, string>, metadata: Record<string, JSONValue> = {}) {
  const id = await makeSandbox(pg, { orgId, templateId, hostId });
  await pg`UPDATE sandboxes SET env_vars=${pg.json(env)}, metadata=${pg.json(metadata)}, auto_resume=true WHERE id=${id}`;
  return id;
}
async function stored(id: string) {
  const rows = await pg`SELECT env_vars, metadata, auto_resume FROM sandboxes WHERE id=${id}`;
  return storedSchema.parse(rows[0]);
}
function patch(id: string, body: unknown) {
  return app.request(`/v1/sandboxes/${id}/env`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}
function latch() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}
function concurrentPatches(id: string, patches: Record<string, string | null>[]) {
  const gate = latch();
  let arrived = 0;
  return Promise.all(patches.map(env => {
    // No prefetch: pull starts only when the real handler reads its JSON body,
    // after its initial ownership lookup. Only arrival timing is controlled.
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (++arrived === patches.length) gate.release();
        await gate.ready;
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ env })));
        controller.close();
      },
    }, { highWaterMark: 0 });
    return app.request(`/v1/sandboxes/${id}/env`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body });
  }));
}

dbTest('env PATCH merges values and removals without leaking values or replacing unrelated metadata', async () => {
  const env = { ROTATE: 'private-old-fixture', KEEP: 'private-keep-fixture', REMOVE: 'private-remove-fixture' };
  const id = await fixture(env, { envUnset: ['OLD'], marker: 'preserve', res: { cpuPct: 1 } });
  const response = await patch(id, { env: { ROTATE: 'private-new-fixture', REMOVE: null, OLD: 'private-restored-fixture' }, auto_resume: false });
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(responseSchema.parse(JSON.parse(text))).toEqual({ id, env_var_keys: ['KEEP', 'OLD', 'ROTATE'], applies: 'next_exec' });
  for (const value of [...Object.values(env), 'private-new-fixture', 'private-restored-fixture']) expect(text).not.toContain(value);
  expect(await stored(id)).toEqual({ env_vars: { KEEP: env.KEEP, ROTATE: 'private-new-fixture', OLD: 'private-restored-fixture' }, auto_resume: true, metadata: { envUnset: ['REMOVE'], marker: 'preserve', res: { cpuPct: 1 } } });
});

dbTest('concurrent disjoint env additions preserve both successful patches and omitted values', async () => {
  const id = await fixture({ KEEP: 'private-kept-fixture' });
  const responses = await concurrentPatches(id, [{ LEFT: 'private-left-fixture' }, { RIGHT: 'private-right-fixture' }]);
  expect(responses.map(response => response.status)).toEqual([200, 200]);
  expect((await stored(id)).env_vars).toEqual({ KEEP: 'private-kept-fixture', LEFT: 'private-left-fixture', RIGHT: 'private-right-fixture' });
});

dbTest('concurrent env removals do not resurrect values or lose prior boot-environment unsets', async () => {
  const id = await fixture({ KEEP: 'private-kept-fixture', LEFT: 'private-left-fixture', RIGHT: 'private-right-fixture' }, { envUnset: ['OLDER'], marker: 'preserve' });
  const responses = await concurrentPatches(id, [{ LEFT: null }, { RIGHT: null }]);
  expect(responses.map(response => response.status)).toEqual([200, 200]);
  const row = await stored(id);
  expect(row.env_vars).toEqual({ KEEP: 'private-kept-fixture' });
  expect(row.metadata.envUnset?.slice().sort()).toEqual(['LEFT', 'OLDER', 'RIGHT']);
  expect(row.metadata.marker).toBe('preserve');
});

dbTest('concurrent individually valid patches cannot bypass the merged environment byte ceiling', async () => {
  const initial = { KEEP: 'private-kept-fixture' };
  const id = await fixture(initial);
  const left = Object.fromEntries([0, 1, 2].map(i => [`LEFT_${i}`, 'L'.repeat(50 * 1024)]));
  const right = Object.fromEntries([0, 1, 2].map(i => [`RIGHT_${i}`, 'R'.repeat(50 * 1024)]));
  const responses = await concurrentPatches(id, [left, right]);
  expect(responses.map(response => response.status).sort()).toEqual([200, 413]);
  const rejected = responses.find(response => response.status === 413);
  expect(errorSchema.parse(await rejected?.json()).code).toBe('env_too_large');
  const row = await stored(id);
  const permitted: Record<string, string>[] = [{ ...initial, ...left }, { ...initial, ...right }];
  expect(permitted).toContainEqual(row.env_vars);
  expect(Buffer.byteLength(JSON.stringify(row.env_vars), 'utf8')).toBeLessThanOrEqual(256 * 1024);
});

dbTest('env PATCH accepts the Linux per-string boundary and rejects one extra byte without changing it', async () => {
  const initial = { KEEP: 'private-kept-fixture' };
  const id = await fixture(initial);
  const key = 'SINGLE';
  const value = 'x'.repeat(128 * 1024 - Buffer.byteLength(key, 'utf8') - 2);
  const accepted = await patch(id, { env: { [key]: value } });
  expect(accepted.status).toBe(200);
  expect((await stored(id)).env_vars).toEqual({ ...initial, [key]: value });
  const rejected = await patch(id, { env: { [key]: value + 'x' } });
  expect(rejected.status).toBe(400);
  expect(errorSchema.parse(await rejected.json()).code).toBe('env_var_too_large');
  expect((await stored(id)).env_vars).toEqual({ ...initial, [key]: value });
});

dbTest('create refuses an oversized merged environment value before allocating a sandbox', async () => {
  const idsSchema = z.array(z.object({ id: z.string() }));
  const before = idsSchema.parse(await pg`SELECT id FROM sandboxes WHERE org_id=${orgId} ORDER BY id`);
  const response = await app.request('/v1/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ template_id: templateId, env: { SINGLE: 'x'.repeat(128 * 1024) }, envVars: { OTHER: 'private-other-fixture' } }),
  });
  expect(response.status).toBe(400);
  expect(errorSchema.parse(await response.json()).code).toBe('env_var_too_large');
  expect(idsSchema.parse(await pg`SELECT id FROM sandboxes WHERE org_id=${orgId} ORDER BY id`)).toEqual(before);
});

dbTest('a sandbox deleted during a slow request body cannot have its environment patched', async () => {
  const env = { KEEP: 'private-kept-fixture' };
  const id = await fixture(env);
  const reading = latch(), send = latch();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      reading.release();
      await send.ready;
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ env: { ADDED: 'private-added-fixture' } })));
      controller.close();
    },
  }, { highWaterMark: 0 });
  const response = app.request(`/v1/sandboxes/${id}/env`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body });
  await reading.ready;
  // This must complete before the client finishes uploading: no row lock may be
  // held across body I/O. The post-body mutation must then recheck the tombstone.
  await pg`UPDATE sandboxes SET deleted_at=now() WHERE id=${id}`;
  send.release();
  expect((await response).status).toBe(404);
  expect((await stored(id)).env_vars).toEqual(env);
});

dbTest('invalid env bodies return invalid_env and leave stored values unchanged', async () => {
  const env = { KEEP: 'private-kept-fixture' };
  const id = await fixture(env);
  for (const body of [{}, { env: null }, { env: [] }, { env: { A: 3 } }, { env: { A: false } }]) {
    const response = await patch(id, body);
    expect(response.status).toBe(400);
    expect(errorSchema.parse(await response.json()).code).toBe('invalid_env');
  }
  expect((await stored(id)).env_vars).toEqual(env);
});

dbTest('missing and already deleted sandboxes cannot be patched', async () => {
  const env = { KEEP: 'private-kept-fixture' };
  const id = await fixture(env);
  await pg`UPDATE sandboxes SET deleted_at=now() WHERE id=${id}`;
  for (const target of [id, `${id}_missing`]) expect((await patch(target, { env: { ADDED: 'private-added-fixture' } })).status).toBe(404);
  expect((await stored(id)).env_vars).toEqual(env);
});

dbTest('Cell-managed storage variables remain refused without changing stored values', async () => {
  const env = { KEEP: 'private-kept-fixture' };
  const id = await fixture(env);
  await pg`UPDATE sandboxes SET runtime='cell' WHERE id=${id}`;
  const response = await patch(id, { env: { AWS_ACCESS_KEY_ID: 'private-refused-fixture' } });
  expect(response.status).toBe(409);
  expect(errorSchema.parse(await response.json()).code).toBe('runtime_manages_storage');
  expect((await stored(id)).env_vars).toEqual(env);
});

dbTest('the merged environment ceiling counts UTF-8 bytes and rejects without a partial write', async () => {
  const env = { KEEP_A: 'é'.repeat(50_000), KEEP_B: 'é'.repeat(50_000) };
  const id = await fixture(env);
  const response = await patch(id, { env: { ADD: 'é'.repeat(40_000) } });
  expect(response.status).toBe(413);
  expect(errorSchema.parse(await response.json()).code).toBe('env_too_large');
  expect((await stored(id)).env_vars).toEqual(env);
});

dbTest('a stopped sandbox reports next_start without echoing environment values', async () => {
  const id = await fixture({});
  await pg`UPDATE sandboxes SET state='stopped' WHERE id=${id}`;
  const response = await patch(id, { env: { ADDED: 'private-added-fixture' } });
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(responseSchema.parse(JSON.parse(text))).toEqual({ id, env_var_keys: ['ADDED'], applies: 'next_start' });
  expect(text).not.toContain('private-added-fixture');
});
