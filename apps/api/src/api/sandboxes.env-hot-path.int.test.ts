// env_vars off the hot path (drizzle 0137).
//
// env_vars is an average 24 KB TOASTed jsonb (max 151 KB, prod 2026-10-16), and
// exec (~238k a day) and GET /:id (~1M a day) fetched it on every row read: the
// exec row cache lives 1 s, so nearly every exec missed. Those routes now read the
// trigger-derived env_var_keys / env_version instead, and exec takes env from a
// cache keyed by env_version. These tests exercise:
//   - the hand-lane backfill: live rows get keys, archived ones are left alone
//   - GET /:id and LIST: the same response shape, the right names, even for a
//     row the backfill never reached
//   - exec's env: right after a PATCH on this node, and within the row-cache
//     window when another control plane wrote it
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Sql } from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { sandboxesRoute, sandboxEnvCached, invalidateSbx } from './sandboxes';
import { statementsRunBy } from '../test/statementLog';

let pg: Sql | null = null;
let ORG = '', TPL = '', HOST = '';
const ids: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

async function sbx(env: Record<string, string>, state = 'stopped'): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state });
  ids.push(id);
  await pg!`UPDATE sandboxes SET env_vars = ${pg!.json(env)} WHERE id = ${id}`;
  return id;
}
const derived = async (id: string) =>
  (await pg!`SELECT env_var_keys, env_version FROM sandboxes WHERE id = ${id}`)[0] as { env_var_keys: string[] | null; env_version: number };
/** The row as loadSbxCached reads it: every column but env_vars. */
const liteRow = async (id: string) =>
  (await pg!`SELECT id, env_var_keys AS "envVarKeys", env_version AS "envVersion" FROM sandboxes WHERE id = ${id}`)[0] as any;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
});
afterAll(async () => {
  if (!pg) return;
  try {
    for (const id of ids) {
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
      await pg`DELETE FROM sandboxes WHERE id = ${id}`;
    }
    await pg`DELETE FROM templates WHERE id = ${TPL}`;
    await pg`DELETE FROM hosts WHERE id = ${HOST}`;
    await cleanupOrg(pg, ORG);
  } finally {
    await pg.end();
  }
});


dbTest('the hand-lane backfill fills live rows and leaves archived ones NULL', async () => {
  const live = await sbx({ B: 'x', A: 'y' }, 'running');
  const archived = await sbx({ C: 'z' }, 'archived');
  await pg!`UPDATE sandboxes SET env_var_keys = NULL WHERE id IN (${live}, ${archived})`;
  const sql = readFileSync(join(import.meta.dir, '../../migrations/2026-10-16-sandboxes-env-var-keys-backfill.sql'), 'utf8');
  await pg!.unsafe(sql);
  expect((await derived(live)).env_var_keys).toEqual(['A', 'B']);
  expect((await derived(archived)).env_var_keys).toBeNull();
});

dbTest('GET /:id names the keys from env_var_keys, and from env_vars for a row the backfill never reached', async () => {
  for (const nullKeys of [false, true]) {
    const id = await sbx({ SECRET_TOKEN: 'never-served', PATH_X: '/bin' });
    if (nullKeys) await pg!`UPDATE sandboxes SET env_var_keys = NULL WHERE id = ${id}`;
    const res = await app.request(`/v1/sandboxes/${id}`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('never-served');
    const body = JSON.parse(text);
    expect(body.env_var_keys).toEqual(['PATH_X', 'SECRET_TOKEN']);
    for (const k of ['envVars', 'env_vars', 'envVarKeys', 'envVersion', 'env_version']) expect(body[k]).toBeUndefined();
  }
});

dbTest('LIST carries the same fields as before and now names the real keys', async () => {
  const id = await sbx({ ONE: '1' });
  const res = await app.request(`/v1/sandboxes?limit=200`);
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  const rows = Array.isArray(body) ? body : (body.data ?? body.sandboxes ?? body.items);
  const row = rows.find((r: any) => r.id === id);
  expect(row).toBeTruthy();
  expect(row.env_var_keys).toEqual(['ONE']);
  for (const k of ['envVars', 'envVarKeys', 'envVersion']) expect(row[k]).toBeUndefined();
});

dbTest('exec env: a PATCH on this node is seen at once', async () => {
  const id = await sbx({ A: '1' }, 'running');
  expect(await sandboxEnvCached(await liteRow(id))).toEqual({ A: '1' });
  const res = await app.request(`/v1/sandboxes/${id}/env`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ env: { A: '2', B: '3' } }),
  });
  expect(res.status).toBe(200);
  expect(await sandboxEnvCached(await liteRow(id))).toEqual({ A: '2', B: '3' });
});

dbTest('exec env: another control plane\'s write is seen on the next row read (the version changed)', async () => {
  const id = await sbx({ A: '1' }, 'running');
  const before = await liteRow(id);
  expect(await sandboxEnvCached(before)).toEqual({ A: '1' });
  // Another CP writes env: no invalidateSbx here, only the trigger's version bump.
  await pg!`UPDATE sandboxes SET env_vars = ${pg!.json({ A: 'other-node' })} WHERE id = ${id}`;
  // A row read older than the write (inside CACHE_TTL_MS) may still be served the old env...
  expect(await sandboxEnvCached(before)).toEqual({ A: '1' });
  // ...and the first row read after it carries the new version, so the env is re-read.
  expect(await sandboxEnvCached(await liteRow(id))).toEqual({ A: 'other-node' });
});

// ── egress (prod 2026-11-05) ────────────────────────────────────────────────

dbTest('GET /:id of a row the backfill never reached reads its names, never its values', async () => {
  const id = await sbx({ SECRET_TOKEN: 'v'.repeat(20_000), PATH_X: '/bin', 'Z-low': 'z' }, 'archived');
  await pg!`UPDATE sandboxes SET env_var_keys = NULL WHERE id = ${id}`;
  let res: Response | undefined;
  const sent = await statementsRunBy(async () => { res = await app.request(`/v1/sandboxes/${id}`); });
  expect(res!.status).toBe(200);
  expect((await res!.json() as any).env_var_keys).toEqual(['PATH_X', 'SECRET_TOKEN', 'Z-low']);
  // env_vars is named only inside the derivation, never as a column that comes back.
  const envReads = sent.filter((s) => s.includes('"env_vars"'));
  expect(envReads.length).toBeGreaterThan(0);
  for (const s of envReads) {
    expect(s).toContain('jsonb_object_keys');
    expect(s).not.toMatch(/select "env_vars"/i);
  }
});

dbTest('GET /:id names a keyless row whose env_vars is not an object exactly as before (Object.keys of the value)', async () => {
  for (const [raw, keys] of [[null, []], ['null', []], ['"abc"', ['0', '1', '2']], ['[1, 2]', ['0', '1']], ['7', []]] as const) {
    const id = await sbx({ X: '1' }, 'archived');
    if (raw === null) await pg!`UPDATE sandboxes SET env_vars = NULL WHERE id = ${id}`;
    else await pg!`UPDATE sandboxes SET env_vars = ${raw}::jsonb WHERE id = ${id}`;
    await pg!`UPDATE sandboxes SET env_var_keys = NULL WHERE id = ${id}`;
    const res = await app.request(`/v1/sandboxes/${id}`);
    expect(res.status).toBe(200);
    expect((await res.json() as any).env_var_keys).toEqual([...keys]);
  }
});

dbTest('exec env: an env that did not change is not read again after the entry lapses (same bytes, by hash)', async () => {
  const id = await sbx({ A: '1', BIG: 'b'.repeat(50_000) }, 'running');
  const first = await sandboxEnvCached(await liteRow(id));
  expect(first.A).toBe('1');
  // invalidateSbx (any lifecycle write) lapses the entry, as the TTL does.
  invalidateSbx(id);
  const sent: string[] = [];
  const second = await (async () => {
    let out: Record<string, string> = {};
    sent.push(...await statementsRunBy(async () => { out = await sandboxEnvCached(await liteRow(id)); }));
    return out;
  })();
  // The held object, not a new one: env_vars did not come back.
  expect(second).toBe(first);
  const envRead = sent.filter((s) => s.includes('sha256'));
  expect(envRead).toHaveLength(1);
  expect(envRead[0]).toContain('CASE WHEN');
});

dbTest('exec env: a lost version bump is still caught when the entry lapses (the bytes are compared)', async () => {
  const id = await sbx({ A: '1' }, 'running');
  const row = await liteRow(id);
  expect(await sandboxEnvCached(row)).toEqual({ A: '1' });
  // A write the trigger did not see: env changed, env_version did not.
  await pg!.begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    await tx`UPDATE sandboxes SET env_vars = ${tx.json({ A: 'changed' })} WHERE id = ${id}`;
  });
  expect((await liteRow(id)).envVersion).toBe(row.envVersion);
  invalidateSbx(id);
  expect(await sandboxEnvCached(await liteRow(id))).toEqual({ A: 'changed' });
  // And back again: an env equal to the held one by content, under a newer version, is the held one.
  await pg!`UPDATE sandboxes SET env_vars = ${pg!.json({ A: 'changed', B: '2' })} WHERE id = ${id}`;
  const b = await sandboxEnvCached(await liteRow(id));
  expect(b).toEqual({ A: 'changed', B: '2' });
  await pg!`UPDATE sandboxes SET env_vars = ${pg!.json({ B: '2', A: 'changed' })} WHERE id = ${id}`; // same jsonb, not DISTINCT: no bump
  invalidateSbx(id);
  expect(await sandboxEnvCached(await liteRow(id))).toBe(b);
});

