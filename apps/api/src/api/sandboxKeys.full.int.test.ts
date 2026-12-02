// POST /v1/sandboxes/:id/keys: a key confined to one sandbox, minted by any
// credential that may act on it. A key that is itself confined to a sandbox
// mints only for that sandbox's direct children (sandboxKeys.ts), so a tree of
// agents can hand each level its own narrower key. Before this route a
// confined key could mint nothing, so it could only pass ITSELF down, and a
// grandchild was out of every key's reach.
//
// Asserted through the WHOLE server with real pt_live_ keys: which sandbox a
// key may touch is decided by the /v1 scope middleware (server.ts), so a
// route-level harness would be asserting a gate it stubbed.
//
// Run:
//   DATABASE_URL=... bun test src/api/sandboxKeys.full.int.test.ts
import { beforeAll, afterAll, describe, expect } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { DELEGATION_DEPTH_MAX, SANDBOX_KEYS_PER_SANDBOX } from '../sandboxKeys';

process.env.PORT = '0';
let pg: ReturnType<typeof postgres> | null = null;
let srv: { port: number; stop?: (force?: boolean) => void } | null = null;
let ORG = '', TPL = '';
// A (root) ← B ← C: a three-level tree. D and E stand alone.
let A = '', B = '', C = '', D = '', E = '';
let FULL = '', FULL_ID = '';

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function insertKey(scopes: string[], tag: string): Promise<{ token: string; id: string }> {
  const pub = `sk${tag}${Math.random().toString(36).slice(2, 10)}`;
  const token = `pt_live_${pub}_${Math.random().toString(36).slice(2, 18)}`;
  const id = 'key_' + pub;
  await pg!`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name)
            VALUES (${id}, ${ORG}, ${'pt_live_' + pub}, ${await sha256Hex(token)}, ${pg!.json(scopes)}, ${'sandbox-keys ' + tag})`;
  return { token, id };
}

const call = async (token: string, method: string, path: string, body?: unknown) => {
  const res = await fetch(`http://127.0.0.1:${srv!.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : method === 'POST' ? { body: '{}' } : {}),
  });
  const text = await res.text();
  let json: any = null; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
};
const mint = (token: string, sbx: string, body: Record<string, unknown> = {}) =>
  call(token, 'POST', `/v1/sandboxes/${sbx}/keys`, body);

async function box(parentId: string | null = null): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL }, { state: 'stopped' });
  if (parentId) await pg!`UPDATE sandboxes SET parent_id = ${parentId} WHERE id = ${id}`;
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  A = await box(); B = await box(A); C = await box(B); D = await box(); E = await box();
  ({ token: FULL, id: FULL_ID } = await insertKey(['*'], 'f'));
  srv = (await import('../server')).default as any;
});

afterAll(async () => {
  if (!pg) return;
  try { srv?.stop?.(true); } catch {}
  try {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`;
    for (let i = 0; i < 20; i++) {
      const left = await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}
        AND id NOT IN (SELECT parent_id FROM sandboxes WHERE org_id = ${ORG} AND parent_id IS NOT NULL) RETURNING id`;
      if (left.length === 0) break;
    }
    await pg`DELETE FROM api_keys WHERE org_id = ${ORG}`;
    await pg`DELETE FROM templates WHERE id = ${TPL}`;
    await cleanupOrg(pg, ORG);
  } finally {
    await pg.end();
  }
});

describe('POST /v1/sandboxes/:id/keys', () => {
  dbTest('a full-access key mints a key confined to one sandbox, expiring in 24 h by default', async () => {
    const r = await mint(FULL, A, { name: 'agent-a' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.scopes).toEqual([`sandbox:${A}`]);
    expect(r.body.sandbox_id).toBe(A);
    expect(r.body.parent_key_id).toBe(FULL_ID);
    expect(r.body.token).toMatch(/^pt_live_/);
    const ttl = new Date(r.body.expires_at).getTime() - Date.now();
    expect(ttl).toBeGreaterThan(23 * 3_600_000);
    expect(ttl).toBeLessThanOrEqual(24 * 3_600_000);
    const own = await call(r.body.token, 'GET', `/v1/sandboxes/${A}`);
    expect(own.status).toBe(200);
    const other = await call(r.body.token, 'GET', `/v1/sandboxes/${D}`);
    expect(other.status).toBe(403);
  });

  dbTest('a confined key mints for its direct child, and that key reaches the grandchild', async () => {
    const a = await mint(FULL, A);
    // Still true, and the reason for this route: the account-level mint refuses a confined key.
    const viaAuth = await call(a.body.token, 'POST', '/v1/auth/api-keys', { name: 'x', scopes: [`sandbox:${B}`] });
    expect(viaAuth.status).toBe(403);
    // The grandchild is out of A's scope, so A's key cannot touch it.
    expect((await call(a.body.token, 'GET', `/v1/sandboxes/${C}`)).status).toBe(403);

    const b = await mint(a.body.token, B);
    expect(b.status, JSON.stringify(b.body)).toBe(201);
    expect(b.body.scopes).toEqual([`sandbox:${B}`]);
    expect(b.body.parent_key_id).toBe(a.body.id);
    expect(new Date(b.body.expires_at).getTime()).toBeLessThanOrEqual(new Date(a.body.expires_at).getTime());

    const c = await mint(b.body.token, C);
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    expect((await call(b.body.token, 'GET', `/v1/sandboxes/${C}`)).status).toBe(200);
    expect((await call(c.body.token, 'GET', `/v1/sandboxes/${C}`)).status).toBe(200);
    // Each key stays inside its own subtree.
    expect((await call(b.body.token, 'GET', `/v1/sandboxes/${A}`)).status).toBe(403);
    expect((await call(c.body.token, 'GET', `/v1/sandboxes/${B}`)).status).toBe(403);
  });

  dbTest('a confined key cannot mint for its own sandbox or reach past its children', async () => {
    const a = await mint(FULL, A);
    const self = await mint(a.body.token, A);
    expect(self.status).toBe(403);
    expect(self.body.code).toBe('key_not_narrower');
    const grand = await mint(a.body.token, C);
    expect(grand.status).toBe(403);
    expect(grand.body.code).toBe('sandbox_out_of_scope');
  });

  dbTest('revoking a key revokes every key minted from it, down the chain', async () => {
    const a = await mint(FULL, A);
    const b = await mint(a.body.token, B);
    const c = await mint(b.body.token, C);
    expect((await call(c.body.token, 'GET', `/v1/sandboxes/${C}`)).status).toBe(200);
    const del = await call(FULL, 'DELETE', `/v1/auth/api-keys/${a.body.id}`);
    expect(del.status, JSON.stringify(del.body)).toBe(200);
    expect((await call(a.body.token, 'GET', `/v1/sandboxes/${A}`)).status).toBe(401);
    expect((await call(b.body.token, 'GET', `/v1/sandboxes/${B}`)).status).toBe(401);
    expect((await call(c.body.token, 'GET', `/v1/sandboxes/${C}`)).status).toBe(401);
  });

  dbTest('a minted key never outlives the key that minted it, and lasts at most 30 days', async () => {
    const short = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const a = await mint(FULL, A, { expires_at: short });
    expect(a.status).toBe(201);
    const b = await mint(a.body.token, B, { expires_at: new Date(Date.now() + 10 * 86_400_000).toISOString() });
    expect(b.status).toBe(201);
    expect(new Date(b.body.expires_at).getTime()).toBeLessThanOrEqual(new Date(a.body.expires_at).getTime());
    const long = await mint(FULL, D, { expires_at: new Date(Date.now() + 90 * 86_400_000).toISOString() });
    expect(long.status).toBe(201);
    expect(new Date(long.body.expires_at).getTime() - Date.now()).toBeLessThanOrEqual(30 * 86_400_000);
    const past = await mint(FULL, D, { expires_at: new Date(Date.now() - 60_000).toISOString() });
    expect(past.status).toBe(400);
  });

  dbTest(`a sandbox holds at most ${SANDBOX_KEYS_PER_SANDBOX} live keys; list and revoke work per sandbox`, async () => {
    const live = (await call(FULL, 'GET', `/v1/sandboxes/${E}/keys`)).body.keys.length;
    for (let i = live; i < SANDBOX_KEYS_PER_SANDBOX; i++) expect((await mint(FULL, E)).status).toBe(201);
    const over = await mint(FULL, E);
    expect(over.status).toBe(409);
    expect(over.body.code).toBe('sandbox_key_limit');
    const list = await call(FULL, 'GET', `/v1/sandboxes/${E}/keys`);
    expect(list.status).toBe(200);
    expect(list.body.keys).toHaveLength(SANDBOX_KEYS_PER_SANDBOX);
    expect(list.body.keys[0].token).toBeUndefined();
    const gone = await call(FULL, 'DELETE', `/v1/sandboxes/${E}/keys/${list.body.keys[0].id}`);
    expect(gone.status).toBe(200);
    expect((await mint(FULL, E)).status).toBe(201);
    expect((await call(FULL, 'DELETE', `/v1/sandboxes/${D}/keys/${list.body.keys[1].id}`)).status).toBe(404);
  });

  dbTest('a key for a deleted sandbox is revoked at the next mint', async () => {
    const lone = await box();
    const k = await mint(FULL, lone);
    expect(k.status).toBe(201);
    await pg!`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${lone}`;
    expect((await mint(FULL, D)).status).toBe(201);
    const [row] = await pg!`SELECT revoked_at FROM api_keys WHERE id = ${k.body.id}`;
    expect(row.revoked_at).not.toBeNull();
  });

  dbTest(`keys are minted at most ${DELEGATION_DEPTH_MAX} levels below a root`, async () => {
    let parent: string | null = null;
    const chain: string[] = [];
    for (let i = 0; i <= DELEGATION_DEPTH_MAX + 1; i++) { parent = await box(parent); chain.push(parent); }
    const ok = await mint(FULL, chain[DELEGATION_DEPTH_MAX]);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const deep = await mint(FULL, chain[DELEGATION_DEPTH_MAX + 1]);
    expect(deep.status).toBe(409);
    expect(deep.body.code).toBe('delegation_too_deep');
  });

  dbTest("delegated keys do not count toward the org's ordinary key cap", async () => {
    const [{ n }] = await pg!`SELECT count(*)::int AS n FROM api_keys WHERE org_id = ${ORG} AND revoked_at IS NULL
                               AND (expires_at IS NULL OR expires_at > now()) AND sandbox_id IS NULL`;
    const prev = process.env.PT_API_KEYS_PER_ORG_MAX;
    process.env.PT_API_KEYS_PER_ORG_MAX = String(Number(n) + 1);
    try {
      expect((await mint(FULL, D)).status).toBe(201);
      const r = await call(FULL, 'POST', '/v1/auth/api-keys', { name: 'ordinary', scopes: ['sandboxes:read'] });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
    } finally {
      if (prev === undefined) delete process.env.PT_API_KEYS_PER_ORG_MAX; else process.env.PT_API_KEYS_PER_ORG_MAX = prev;
    }
  });
});
