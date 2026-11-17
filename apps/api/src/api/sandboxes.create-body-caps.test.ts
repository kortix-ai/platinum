// POST /v1/sandboxes — the body cap and the ssh_keys caps, at route level.
//
//   - SPAWN_BODY_MAX (1 MiB) was checked against Content-Length only. A
//     chunked body declares none, so it was read up to the /v1 JSON cap
//     (8 MiB) or Bun's 128 MiB for an admin. It is now read through the capped
//     reader and refused at 1 MiB with the same 413 as a declared length.
//   - create's ssh_keys had no count or size bound; it now meets the one
//     POST /:id/ssh-keys has (sshKeysRefusal: 64 keys of 1..16384 chars).
//   - the keys are no longer merged into the row's metadata (nothing reads
//     them there, and the merge ran after the 16 KiB metadata check), and the
//     post-boot injection poller reads three columns, not the whole row.
//
// The route runs over a stubbed DB; what follows the checks under test is not
// what this file tests, so the admitted cases only assert they were not
// refused by them. The chunked 413, ssh_keys 400, metadata and poller cases
// fail without the fix.
//
// Run: cd apps/api && bun test src/api/sandboxes.create-body-caps.test.ts

import { test, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import { readFileSync } from 'fs';
import { join } from 'path';
import { apiOnError } from '../apiOnError';

const selectChain: any = {
  from() { return this; }, innerJoin() { return this; }, leftJoin() { return this; }, where() { return this; },
  orderBy() { return this; }, offset() { return this; }, for() { return Promise.resolve([]); },
  limit() { return Promise.resolve([]); },
  then(res: any, rej: any) { return Promise.resolve([]).then(res, rej); },
};
const dbStub: any = {
  select: () => selectChain,
  execute: async () => [],
  insert: () => ({ values: () => { const p: any = Promise.resolve(undefined); p.onConflictDoNothing = () => Promise.resolve(undefined); p.returning = () => Promise.resolve([]); return p; } }),
  update: () => ({ set: () => ({ where: async () => undefined }) }),
  delete: () => ({ where: async () => undefined }),
};
dbStub.transaction = async (cb: any) => cb(dbStub);
mock.module('../db/client', () => ({ db: dbStub, sql: {}, url: '' }));

const { sandboxesRoute, SSH_KEYS_MAX } = await import('./sandboxes');

const app = new Hono<{ Variables: { auth: any } }>();
let declared: string | undefined | null = null;
app.use('*', async (c, next) => {
  declared = c.req.header('content-length');
  c.set('auth', { role: 'org', orgId: 'org_bodycap', userId: 'usr_a', apiKeyId: 'key_a' });
  await next();
});
app.onError(apiOnError);
app.route('/', sandboxesRoute);

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGigaGigaGigaGigaGigaGigaGigaGigaGigaGigaGiga giga';

/** A body sent chunked: a stream, so no Content-Length is declared. */
function chunked(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let at = 0;
  return new ReadableStream({
    pull(ctrl) {
      if (at >= bytes.length) { ctrl.close(); return; }
      ctrl.enqueue(bytes.slice(at, at + 64 * 1024));
      at += 64 * 1024;
    },
  });
}
const createChunked = (text: string) => app.request('/', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: chunked(text), duplex: 'half',
} as RequestInit);
const create = (body: unknown) => app.request('/', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const padded = (bytes: number) => JSON.stringify({ template: 'tpl_x', envVars: { PAD: 'x'.repeat(bytes) } });

test('a chunked create body past 1 MiB is refused 413 with the create hint, before it is parsed', async () => {
  const r = await createChunked(padded(1536 * 1024));
  expect(declared).toBeUndefined();   // nothing for the Content-Length check to see
  const b = await r.json() as any;
  expect({ status: r.status, code: b.code, max_bytes: b.max_bytes }).toEqual({ status: 413, code: 'payload_too_large', max_bytes: 1024 * 1024 });
  expect(b.hint).toContain('files API');
});

test('a declared Content-Length past 1 MiB is refused with the same body', async () => {
  const text = padded(1536 * 1024);
  const r = await app.request('/', {
    method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(text.length) }, body: text,
  });
  expect(declared).toBe(String(text.length));
  const b = await r.json() as any;
  expect({ status: r.status, code: b.code, max_bytes: b.max_bytes }).toEqual({ status: 413, code: 'payload_too_large', max_bytes: 1024 * 1024 });
  expect(b.hint).toContain('files API');
});

test('a chunked create body under 1 MiB is still read and parsed', async () => {
  const r = await createChunked(padded(900 * 1024));
  expect(r.status).not.toBe(413);
  const b = await r.json().catch(() => ({})) as any;
  expect(b.code).not.toBe('payload_too_large');
});

test('ssh_keys: 65 keys, an empty key or an over-long key is 400 bad_request naming ssh_keys', async () => {
  const cases: Array<[unknown[], string]> = [
    [Array.from({ length: SSH_KEYS_MAX + 1 }, () => KEY), `ssh_keys[] holds ${SSH_KEYS_MAX + 1} keys; at most ${SSH_KEYS_MAX}`],
    [[KEY, ''], 'ssh_keys[1] must be a string of 1 to 16384 characters'],
    [['x'.repeat(16 * 1024 + 1)], 'ssh_keys[0] must be a string of 1 to 16384 characters'],
  ];
  for (const [keys, msg] of cases) {
    const r = await create({ template: 'tpl_x', ssh_keys: keys });
    const b = await r.json() as any;
    expect({ status: r.status, code: b.code, error: b.error }).toEqual({ status: 400, code: 'bad_request', error: msg });
  }
});

test('ssh_keys: one key, 64 keys or none pass the cap (the SDKs send [pub])', async () => {
  for (const keys of [[KEY], Array.from({ length: SSH_KEYS_MAX }, () => KEY), []]) {
    const r = await create({ template: 'tpl_x', ssh_keys: keys });
    const b = await r.json().catch(() => ({})) as any;
    expect(String(b.error ?? '')).not.toContain('ssh_keys');
  }
});

const SRC = readFileSync(join(import.meta.dir, 'sandboxes.ts'), 'utf8');

test('the keys are not merged into the row metadata', () => {
  const at = SRC.indexOf('const sbxMetadata = {');
  expect(at).toBeGreaterThan(-1);
  const block = SRC.slice(at, SRC.indexOf('};', at));
  expect(block).not.toContain('ssh_keys');
});

test('the key-injection poller selects only the columns it reads', () => {
  const at = SRC.indexOf('if (body.ssh_keys.length > 0) {');
  expect(at).toBeGreaterThan(-1);
  const poller = SRC.slice(at, SRC.indexOf('})().catch(() => {});', at));
  expect(poller).not.toContain('db.select().from(sandboxes)');
  expect(poller).toContain('db.select({ state: sandboxes.state, internalIp: sandboxes.internalIp, deletedAt: sandboxes.deletedAt })');
});
