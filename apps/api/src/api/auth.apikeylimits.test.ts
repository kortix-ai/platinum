// POST /v1/auth/api-keys bounds: at most 64 canonical scopes of at most 128
// characters each (400 bad_scope, the route's existing code for a bad scope),
// and at most PT_API_KEYS_PER_ORG_MAX (default 200) live keys per org, counted
// and inserted in one transaction under pg_advisory_xact_lock(hashtext(
// 'apikey-create:<org>')) the way POST /orgs counts orgs (409 api_key_limit).
//
// Harness: the real authRoute over a stubbed DB (auth.hostscope.test.ts). The
// stub answers the live-key count with whatever the test sets and records the
// statements the transaction ran, so the lock, its key and the order (lock,
// count, insert) are what is asserted. Real Postgres behaviour of the count is
// the same query shape POST /orgs uses; prod max is 28 live keys and 3 scopes.

import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

let inserted: any[] = [];
let liveKeys = 0;
let steps: string[] = [];
let lockKeys: unknown[] = [];

function sqlParts(q: any): { text: string; params: unknown[] } {
  const params: unknown[] = [];
  const text = (q?.queryChunks ?? []).map((c: any) => {
    if (c && Array.isArray(c.value)) return c.value.join('');
    params.push(c);
    return '?';
  }).join('');
  return { text, params };
}

const selectChain: any = {
  from() { return this; }, where() { return this; }, orderBy() { return this; },
  limit() { return Promise.resolve([]); },
};
mock.module('../db/client', () => {
  const db: any = {
    select: () => selectChain,
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    insert: () => ({ values: (v: any) => { steps.push('insert'); inserted.push(v); return Promise.resolve(undefined); } }),
    delete: () => ({ where: async () => undefined }),
    execute: async (q: any) => {
      const { text, params } = sqlParts(q);
      if (text.includes('pg_advisory_xact_lock')) { steps.push('lock'); lockKeys.push(...params); return []; }
      if (text.includes('FROM api_keys')) {
        steps.push('count');
        // The count must be of LIVE keys only.
        expect(text).toContain('revoked_at IS NULL');
        expect(text).toContain('expires_at IS NULL OR expires_at > now()');
        return [{ n: liveKeys }];
      }
      return [];
    },
  };
  db.transaction = async (fn: (tx: any) => any) => { steps.push('begin'); const r = await fn(db); steps.push('commit'); return r; };
  return { db, sql: {}, url: '' };
});
mock.module('../audit', () => ({
  deleteAuditTail: () => ({ token: 'delete-audit-test', query: {} as any, finish: async () => {} }), audit: async () => {}, auditRaw: async () => {}, ctxActor: () => ({}) }));

const { authRoute, API_KEY_SCOPES_MAX, API_KEY_SCOPE_CHARS_MAX, API_KEYS_PER_ORG_DEFAULT, apiKeysPerOrgMax } = await import('./auth');

const app = new Hono<{ Variables: { auth: any } }>();
const OWNER = { orgId: 'org_k', userId: 'usr_k', role: 'org', orgRole: 'owner', sessionId: 'ses_k' };
app.use('*', async (c, next) => { c.set('auth', OWNER); await next(); });
app.onError((err: any, c: any) => {
  if (err?.name === 'ZodError') return c.json({ error: 'invalid request body', code: 'bad_request' }, 400);
  return c.json({ error: String(err?.message ?? err), code: 'internal' }, 500);
});
app.route('/', authRoute);

async function mint(body: Record<string, unknown>) {
  const res = await app.request('/api-keys', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'k', ...body }),
  });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
}

beforeEach(() => {
  inserted = []; liveKeys = 0; steps = []; lockKeys = [];
  delete process.env.PT_API_KEYS_PER_ORG_MAX;
});

const sbx = (i: number) => `sandbox:sbx_${String(i).padStart(26, '0')}`;

describe('scope bounds', () => {
  test(`${API_KEY_SCOPES_MAX} distinct scopes mint`, async () => {
    const r = await mint({ scopes: Array.from({ length: API_KEY_SCOPES_MAX }, (_, i) => sbx(i)) });
    expect(r.status).toBe(200);
    expect(inserted[0].scopes.length).toBe(API_KEY_SCOPES_MAX);
  });

  test(`${API_KEY_SCOPES_MAX + 1} distinct scopes are a 400 bad_scope, nothing stored`, async () => {
    const r = await mint({ scopes: Array.from({ length: API_KEY_SCOPES_MAX + 1 }, (_, i) => sbx(i)) });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe('bad_scope');
    expect(inserted.length).toBe(0);
  });

  test('the count is of CANONICAL scopes: duplicates and case variants collapse first', async () => {
    const r = await mint({ scopes: Array.from({ length: 200 }, (_, i) => (i % 2 ? 'Sandboxes:Read' : ' sandboxes:read ')) });
    expect(r.status).toBe(200);
    expect(inserted[0].scopes).toEqual(['sandboxes:read']);
  });

  test('an absurd raw list is refused before it is canonicalized', async () => {
    const r = await mint({ scopes: Array.from({ length: 5000 }, () => 'sandboxes:read') });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe('bad_scope');
    expect(inserted.length).toBe(0);
  });

  test(`a scope over ${API_KEY_SCOPE_CHARS_MAX} characters is a 400 bad_scope`, async () => {
    // sandbox:<id> accepts ids up to 128, so the full scope can reach 136.
    const long = 'sandbox:' + 'a'.repeat(API_KEY_SCOPE_CHARS_MAX - 'sandbox:'.length + 1);
    const r = await mint({ scopes: [long] });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe('bad_scope');
    const atCap = 'sandbox:' + 'a'.repeat(API_KEY_SCOPE_CHARS_MAX - 'sandbox:'.length);
    expect((await mint({ scopes: [atCap] })).status).toBe(200);
  });

  test('what callers send today still mints: the default, presets, a few scopes', async () => {
    for (const scopes of [undefined, ['*'], ['sandboxes:read'], ['sandboxes:*', 'templates:read', 'volumes:write']]) {
      expect((await mint(scopes ? { scopes } : {})).status).toBe(200);
    }
  });

  test('an unknown scope keeps its existing 400 bad_scope', async () => {
    const r = await mint({ scopes: ['nonsense:fly'] });
    expect(r).toMatchObject({ status: 400, json: { code: 'bad_scope' } });
  });
});

describe('live keys per org', () => {
  test('under the cap: lock, count, insert, in one transaction, locked on the org', async () => {
    liveKeys = API_KEYS_PER_ORG_DEFAULT - 1;
    const r = await mint({});
    expect(r.status).toBe(200);
    expect(steps).toEqual(['begin', 'lock', 'count', 'insert', 'commit']);
    expect(lockKeys).toEqual(['apikey-create:org_k']);
  });

  test(`at ${API_KEYS_PER_ORG_DEFAULT} live keys a mint is a 409 api_key_limit with limit and used, nothing stored`, async () => {
    liveKeys = API_KEYS_PER_ORG_DEFAULT;
    const r = await mint({});
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({ code: 'api_key_limit', limit: API_KEYS_PER_ORG_DEFAULT, used: API_KEYS_PER_ORG_DEFAULT });
    expect(typeof r.json.error).toBe('string');
    expect(r.json.token).toBeUndefined();
    expect(inserted.length).toBe(0);
  });

  test('PT_API_KEYS_PER_ORG_MAX overrides; junk falls back to the default', async () => {
    process.env.PT_API_KEYS_PER_ORG_MAX = '3';
    liveKeys = 3;
    expect((await mint({})).json).toMatchObject({ code: 'api_key_limit', limit: 3, used: 3 });
    liveKeys = 2;
    expect((await mint({})).status).toBe(200);
    for (const v of ['0', '-1', 'off', '']) {
      process.env.PT_API_KEYS_PER_ORG_MAX = v;
      expect(apiKeysPerOrgMax()).toBe(API_KEYS_PER_ORG_DEFAULT);
    }
  });
});
