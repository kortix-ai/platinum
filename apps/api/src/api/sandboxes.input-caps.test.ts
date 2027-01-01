// Input caps on two owner routes, at route level over a stubbed DB and guest:
//
//   POST /:id/ssh-keys   keys[] holds 1..64 strings of 1..16384 chars; anything
//                        else is the route's own 400 {error} (code bad_request
//                        via ensureErrorCode), and nothing reaches the guest
//   PATCH /:id/env       at most 1024 keys, every SET key a valid env name
//                        (ENV_KEY_RE); refusals are 400 invalid_env like the
//                        route's other bad bodies, and nothing is written. A
//                        null for an invalid key the box already holds still
//                        removes it (create never validated keys). The log line
//                        and the audit row list only keys set or really removed.
//
// Run: cd apps/api && bun test src/api/sandboxes.input-caps.test.ts

import { test, expect, mock, beforeEach, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { getTableName } from 'drizzle-orm';
import { apiOnError } from '../apiOnError';
import { ensureErrorCode } from '../apiError';

const jsonOf = async (r: { json(): Promise<unknown> }): Promise<any> => r.json();

const tableName = (t: any) => { try { return getTableName(t); } catch { return 'other'; } };

const ORG = 'org_caps';
let seq = 0;
let ID = 'sbx_caps0';
let row: any = null;
let updates: Array<{ table: string; set: any }> = [];
let audits: Array<{ action: string; meta?: any }> = [];
let writes: Array<{ path: string; bytes: number }> = [];

const rows = () => (row ? [row] : []);
function mkHandle(): any {
  return {
    select: () => {
      const chain: any = {
        from: () => chain, where: () => chain, orderBy: () => chain,
        limit: () => chain,
        for: () => Promise.resolve(rows()),
        then: (res: any, rej: any) => Promise.resolve(rows()).then(res, rej),
      };
      return chain;
    },
    insert: () => ({ values: async () => undefined }),
    update: (t: any) => ({ set: (v: any) => ({ where: async () => { updates.push({ table: tableName(t), set: v }); } }) }),
    delete: () => ({ where: async () => undefined }),
    execute: async () => [],
  };
}
const dbFake: any = mkHandle();
dbFake.transaction = async (cb: any) => cb(mkHandle());
mock.module('../db/client', () => ({ db: dbFake, sql: {}, url: '' }));

const actualAudit = await import('../audit');
mock.module('../audit', () => ({
  ...actualAudit,
  audit: async (_c: any, action: string, opts?: any) => { audits.push({ action, meta: opts?.metadata }); },
}));

const actualInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...actualInvm,
  writeFile: async (_id: string, path: string, data: Uint8Array) => { writes.push({ path, bytes: data.length }); return { ok: true }; },
}));

const { sandboxesRoute, ENV_PATCH_MAX_KEYS, SSH_KEYS_MAX, SSH_KEY_MAX_CHARS, envPatchRefusal, envPatchUnknownRemovals, sshKeysRefusal } = await import('./sandboxes');

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', ensureErrorCode);
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, userId: 'usr_a', apiKeyId: 'key_a' }); await next(); });
app.onError(apiOnError);
app.route('/', sandboxesRoute);

const send = async (method: string, path: string, body: unknown): Promise<Response> => app.request(path, {
  method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGigaGigaGigaGigaGigaGigaGigaGigaGigaGigaGiga giga';

beforeEach(() => {
  ID = `sbx_caps${++seq}`;
  updates = []; audits = []; writes = [];
  row = {
    id: ID, orgId: ORG, state: 'running', hostId: 'host_1', deletedAt: null, internalIp: '10.0.0.9',
    metadata: {}, runtime: null, templateId: null, envVars: { KEEP: 'k', DROP: 'd' },
  };
});

// ── ssh-keys ────────────────────────────────────────────────────────────────

test('ssh-keys: a normal call (the SDKs send keys:[pub]) and 64 keys pass and reach the guest', async () => {
  const one = await send('POST', `/${ID}/ssh-keys`, { keys: [KEY] });
  expect(one.status).toBe(200);
  expect(await jsonOf(one)).toEqual({ ok: true, count: 1 });
  const many = await send('POST', `/${ID}/ssh-keys`, { keys: Array.from({ length: SSH_KEYS_MAX }, () => KEY) });
  expect(many.status).toBe(200);
  expect(writes.map((w) => w.path)).toEqual(['/root/.ssh/authorized_keys', '/root/.ssh/authorized_keys']);
});

test('ssh-keys: 65 keys, an empty key, an over-long key or a non-string is 400 {error} and nothing is written', async () => {
  for (const keys of [
    Array.from({ length: SSH_KEYS_MAX + 1 }, () => KEY),
    [KEY, ''],
    ['x'.repeat(SSH_KEY_MAX_CHARS + 1)],
    [KEY, 42],
  ]) {
    const r = await send('POST', `/${ID}/ssh-keys`, { keys });
    expect(r.status).toBe(400);
    const b = await jsonOf(r);
    expect(typeof b.error).toBe('string');
    expect(b.code).toBe('bad_request');             // same shape as `keys[] required`
  }
  expect(writes).toEqual([]);
  expect(audits).toEqual([]);
  // The existing refusal is unchanged.
  const none = await send('POST', `/${ID}/ssh-keys`, { keys: [] });
  expect(none.status).toBe(400);
  expect((await jsonOf(none)).error).toBe('keys[] required');
});

test('ssh-keys: a key of exactly 16384 chars passes', () => {
  expect(sshKeysRefusal(['x'.repeat(SSH_KEY_MAX_CHARS)])).toBeNull();
  expect(sshKeysRefusal(Array.from({ length: SSH_KEYS_MAX }, () => KEY))).toBeNull();
});

// ── PATCH /env ──────────────────────────────────────────────────────────────

test('env: the giga shape (add, change, null-remove) passes and audits only real changes', async () => {
  const log = spyOn(console, 'log').mockImplementation(() => {});
  try {
    const r = await send('PATCH', `/${ID}/env`, { env: { NEW: 'n', KEEP: 'k2', DROP: null, NEVER_SET: null } });
    expect(r.status, JSON.stringify(await jsonOf(r.clone()))).toBe(200);
    expect((await jsonOf(r)).env_var_keys).toEqual(['KEEP', 'NEW']);
    expect(updates.find((u) => u.table === 'sandboxes')?.set.envVars).toEqual({ KEEP: 'k2', NEW: 'n' });
    // NEVER_SET was not stored: removing it changed nothing, so it is not listed.
    expect(audits).toEqual([{ action: 'sandbox.env_update', meta: { set: ['KEEP', 'NEW'], removed: ['DROP'] } }]);
    const line = log.mock.calls.map((a) => String(a[0])).find((s) => s.startsWith('[env]'))!;
    expect(line).toEndWith(': DROP,KEEP,NEW');
  } finally { log.mockRestore(); }
});

test('env: a SET key outside the env-name rule is 400 invalid_env and nothing is written', async () => {
  for (const k of ['A B', '1ABC', 'FOO-BAR', 'a.b', '', 'X=Y']) {
    const r = await send('PATCH', `/${ID}/env`, { env: { OK: '1', [k]: 'v' } });
    expect(r.status, k).toBe(400);
    const b = await jsonOf(r);
    expect(b.code).toBe('invalid_env');
    expect(b.error).toBe('invalid body');
  }
  expect(updates).toEqual([]);
  expect(audits).toEqual([]);
});

test('env: more than 1024 keys is 400 invalid_env; exactly 1024 passes', async () => {
  const over = Object.fromEntries(Array.from({ length: ENV_PATCH_MAX_KEYS + 1 }, (_, i) => [`K_${i}`, null]));
  const r = await send('PATCH', `/${ID}/env`, { env: over });
  expect(r.status).toBe(400);
  expect((await jsonOf(r)).code).toBe('invalid_env');
  expect(updates).toEqual([]);
  const at = Object.fromEntries(Array.from({ length: ENV_PATCH_MAX_KEYS }, (_, i) => [`K_${i}`, 'v']));
  expect(envPatchRefusal(at)).toBeNull();
  const log = spyOn(console, 'log').mockImplementation(() => {});
  try {
    const ok = await send('PATCH', `/${ID}/env`, { env: at });
    expect(ok.status).toBe(200);
    // The log line names a bounded prefix, not all 1024 keys.
    const line = log.mock.calls.map((a) => String(a[0])).find((s) => s.startsWith('[env]'))!;
    expect(line).toEndWith(`(+${ENV_PATCH_MAX_KEYS - 64} more)`);
    expect(line.length).toBeLessThan(1024);
  } finally { log.mockRestore(); }
});

test('env: a null for an invalid key the box already holds removes it; one it does not hold is refused', async () => {
  row.envVars = { 'FOO-BAR': 'from-create', KEEP: 'k' };
  const log = spyOn(console, 'log').mockImplementation(() => {});
  const fix = await send('PATCH', `/${ID}/env`, { env: { 'FOO-BAR': null } }).finally(() => log.mockRestore());
  expect(fix.status).toBe(200);
  expect(updates.find((u) => u.table === 'sandboxes')?.set.envVars).toEqual({ KEEP: 'k' });
  expect(audits[0].meta).toEqual({ set: [], removed: ['FOO-BAR'] });

  updates = []; audits = [];
  const junk = await send('PATCH', `/${ID}/env`, { env: { 'NOT-THERE': null } });
  expect(junk.status).toBe(400);
  expect((await jsonOf(junk)).code).toBe('invalid_env');
  expect(updates).toEqual([]);
});

test('env helpers: envPatchUnknownRemovals only names invalid, unheld null keys', () => {
  expect(envPatchUnknownRemovals({ 'A-B': '1' }, { 'A-B': null, 'C-D': null, VALID_GONE: null, X: 'y' })).toEqual(['C-D']);
  expect(envPatchRefusal({ GOOD_1: 'v', _x: null, 'BAD-NULL': null })).toBeNull();
  expect(envPatchRefusal({ 'BAD-SET': 'v' })).toContain('invalid env var key');
});
