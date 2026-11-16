// POST /v1/sandboxes/:id/expose/revoke — only a token this CP signed for this
// sandbox is stored.
//
// token_revocations rows live forever and every host edge reloads the whole
// table every 30 s, so the route used to be a permanent, uncapped write for any
// string of 8+ chars whose payload named the sandbox. What is pinned here:
//   - the giga contract (checks_deep_network.py network.expose_error_contracts,
//     verify/p1-wave3-e2e.sh): short / dotless / undecodable -> 400, a payload
//     naming another sandbox -> 403, a real token -> 200 {ok:true}
//   - a token over 512 chars -> 400, nothing stored
//   - a payload naming this sandbox with a bad or foreign signature -> 400
//     {code: invalid_token}, nothing stored
//   - an expired but genuine token -> 200 {ok:true}, nothing stored
//   - at most 1000 live revocations per org, counted under a per-org advisory
//     lock: past it 409 revocation_limit, nothing stored; another org, and a
//     token already stored, are unaffected; the org's rows more than an hour
//     past their expiry are pruned (they never counted, and every verifier
//     refuses an expired token anyway)
//
// Run: cd apps/api && bun test src/api/sandboxes.revoke.test.ts

import { test, expect, mock, beforeEach } from 'bun:test';
import { Hono } from 'hono';
import { getTableName } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { mintHmacToken, previewTokenSecret } from '../hmac';
import { apiOnError } from '../apiOnError';
import { ensureErrorCode } from '../apiError';

const jsonOf = async (r: { json(): Promise<unknown> }): Promise<any> => r.json();

const tableName = (t: any) => { try { return getTableName(t); } catch { return 'other'; } };
const dialect = new PgDialect();
const rendered = (q: any): { sql: string; params: unknown[] } => { try { return dialect.sqlToQuery(q); } catch { return { sql: '', params: [] }; } };

let row: any = null;
let inserts: Array<{ table: string; values: any }> = [];
let notifies: number = 0;
let audits: Array<{ action: string; meta?: any }> = [];
// token_revocations as the route reads it, which of the sandboxes those rows
// name belong to the caller's org, and what the route deleted / locked.
let storedTokens: string[] = [];
let orgSandboxIds = new Set<string>();
let deletes: string[] = [];
let lockKeys: string[] = [];

const dbFake: any = {
  select: (cols?: Record<string, unknown>) => {
    let table = 'other';
    const rows = () => {
      if (table === 'token_revocations') return storedTokens.map((token) => ({ token }));
      if (table === 'sandboxes' && cols && Object.keys(cols).join() === 'id') return [...orgSandboxIds].map((id) => ({ id }));
      return row ? [row] : [];
    };
    const chain: any = {
      from: (t: any) => { table = tableName(t); return chain; }, where: () => chain, orderBy: () => chain,
      limit: () => Promise.resolve(rows()),
      then: (res: any, rej: any) => Promise.resolve(rows()).then(res, rej),
    };
    return chain;
  },
  insert: (t: any) => ({
    values: (v: any) => {
      inserts.push({ table: tableName(t), values: v });
      const done: any = Promise.resolve(undefined);
      done.onConflictDoNothing = () => Promise.resolve(undefined);
      done.returning = () => Promise.resolve([]);
      return done;
    },
  }),
  update: () => ({ set: () => ({ where: async () => undefined }) }),
  delete: (t: any) => ({ where: async (w: any) => {
    if (tableName(t) === 'token_revocations') deletes.push(...(rendered(w).params as string[]));
  } }),
  execute: async (q: any) => {
    const { sql, params } = rendered(q);
    if (sql.includes('pg_advisory_xact_lock')) { lockKeys.push(String(params[0])); return []; }
    if (sql.includes('pg_notify')) notifies++;
    return [];
  },
};
dbFake.transaction = async (cb: any) => cb(dbFake);
mock.module('../db/client', () => ({ db: dbFake, sql: {}, url: '' }));

const actualAudit = await import('../audit');
mock.module('../audit', () => ({
  ...actualAudit,
  audit: async (_c: any, action: string, opts?: any) => { audits.push({ action, meta: opts?.metadata }); },
}));

const { sandboxesRoute, revokeTokenVerdict, REVOKE_TOKEN_MAX_CHARS, orgRevocationLedger, revokedTokenClaims, revocationsPerOrgMax, REVOCATION_PRUNE_GRACE_S } = await import('./sandboxes');

const ORG = 'org_revoke';
const ID = 'sbx_01REVOKE0000000000000000AA';
const app = new Hono<{ Variables: { auth: any } }>();
// server.ts's own choke point: a bare {error} leaves with a status-derived code.
app.use('*', ensureErrorCode);
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, userId: 'usr_a', apiKeyId: 'key_a' }); await next(); });
app.onError(apiOnError);
app.route('/', sandboxesRoute);

const revoke = async (body: unknown, id = ID): Promise<Response> => app.request(`/${id}/expose/revoke`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const b64u = (s: string | Uint8Array) => Buffer.from(s).toString('base64url');
const stored = () => inserts.filter((i) => i.table === 'token_revocations');

/** A token signed with some other key: right shape, right sandbox, wrong signer. */
async function foreignSigned(sandboxId: string, x: number): Promise<string> {
  const payload = new TextEncoder().encode(JSON.stringify({ s: sandboxId, p: 8080, g: 0, x }));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('not-this-cp'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, payload));
  return `${b64u(payload)}.${b64u(sig)}`;
}

beforeEach(() => {
  inserts = []; notifies = 0; audits = [];
  storedTokens = []; orgSandboxIds = new Set([ID]); deletes = []; lockKeys = [];
  row = { id: ID, orgId: ORG, state: 'running', hostId: 'host_1', deletedAt: null, metadata: {}, exposedPorts: [8080] };
});

test('the test process has a preview secret (else every case below is vacuous)', () => {
  expect(previewTokenSecret()).toBeTruthy();
});

test('a real token for this sandbox is stored and pushed to the edges: 200 {ok:true}', async () => {
  const token = await mintHmacToken(ID, 8080, 3600);
  expect(token.length).toBeLessThan(REVOKE_TOKEN_MAX_CHARS);
  const r = await revoke({ token, reason: 'leaked' });
  expect(r.status).toBe(200);
  expect(await jsonOf(r)).toEqual({ ok: true });
  expect(stored()).toEqual([{ table: 'token_revocations', values: { token, reason: 'leaked' } }]);
  expect(notifies).toBe(1);
  expect(audits.map((a) => a.action)).toEqual(['sandbox.revoke_token']);
});

test('giga contract: short, dotless and undecodable tokens and a missing token are 400 with a code', async () => {
  for (const body of [{ token: 'short' }, { token: 'notatoken12345' }, { token: 'abcdefgh.ijkl' }, {}]) {
    const r = await revoke(body);
    expect(r.status, JSON.stringify(body)).toBe(400);
    expect(typeof (await jsonOf(r)).code).toBe('string');
  }
  expect(stored()).toEqual([]);
});

test('giga contract: a payload naming another sandbox is still 403 (signed or not)', async () => {
  const foreign = b64u(JSON.stringify({ s: 'sbx_00000000000000000000000000', p: 8080, g: 0, x: 2 ** 31 }));
  const r1 = await revoke({ token: `${foreign}.c2lnbmF0dXJl` });
  expect(r1.status).toBe(403);
  expect((await jsonOf(r1)).error).toBe('token does not belong to sandbox');
  // p1-wave3-e2e.sh: a REAL token of sandbox A revoked through sandbox B.
  const realOfOther = await mintHmacToken('sbx_01OTHER00000000000000000AA', 8080, 3600);
  const r2 = await revoke({ token: realOfOther });
  expect(r2.status).toBe(403);
  expect(stored()).toEqual([]);
});

test('a token over 512 chars is refused before anything is stored', async () => {
  const pad = 'A'.repeat(REVOKE_TOKEN_MAX_CHARS);
  const token = `${b64u(JSON.stringify({ s: ID, p: 8080, g: 0, x: 2 ** 31, pad }))}.c2lnbmF0dXJl`;
  expect(token.length).toBeGreaterThan(REVOKE_TOKEN_MAX_CHARS);
  const r = await revoke({ token });
  expect(r.status).toBe(400);
  expect((await jsonOf(r)).code).toBe('bad_request');
  expect(stored()).toEqual([]);
  expect(notifies).toBe(0);
});

test('a payload naming this sandbox with a made-up signature is 400 invalid_token, nothing stored', async () => {
  const forged = `${b64u(JSON.stringify({ s: ID, p: 8080, g: 0, x: 2 ** 31 }))}.c2lnbmF0dXJl`;
  const r = await revoke({ token: forged });
  expect(r.status).toBe(400);
  expect(await jsonOf(r)).toEqual({ error: 'invalid token', code: 'invalid_token' });
  expect(stored()).toEqual([]);
  expect(notifies).toBe(0);
  expect(audits).toEqual([]);
});

test('a token signed by another key, or a real token with its signature altered, is 400 invalid_token', async () => {
  const other = await foreignSigned(ID, Math.floor(Date.now() / 1000) + 3600);
  const real = await mintHmacToken(ID, 8080, 3600);
  const [p, s] = real.split('.');
  const flipped = `${p}.${s[0] === 'A' ? 'B' : 'A'}${s.slice(1)}`;
  for (const token of [other, flipped]) {
    const r = await revoke({ token });
    expect(r.status).toBe(400);
    expect((await jsonOf(r)).code).toBe('invalid_token');
  }
  expect(stored()).toEqual([]);
});

test('a non-canonical spelling of a real token is invalid_token (the edge never serves it)', async () => {
  const real = await mintHmacToken(ID, 8080, 3600);
  const padded = real.replace('.', '=.');          // atob() tolerates the `=`; canonical b64url does not
  const r = await revoke({ token: padded });
  expect(r.status).toBe(400);
  expect((await jsonOf(r)).code).toBe('invalid_token');
  expect(stored()).toEqual([]);
});

test('an expired but genuine token answers 200 {ok:true} and stores nothing', async () => {
  const expired = await mintHmacToken(ID, 8080, -60);
  const r = await revoke({ token: expired });
  expect(r.status).toBe(200);
  expect(await jsonOf(r)).toEqual({ ok: true });
  expect(stored()).toEqual([]);
  expect(notifies).toBe(0);
  expect(audits).toEqual([{ action: 'sandbox.revoke_token', meta: { expired: true } }]);
});

test('an unknown or deleted sandbox is 404 sandbox_not_found (giga ghost check)', async () => {
  row = null;
  const r = await revoke({ token: `${b64u(JSON.stringify({ s: 'x', x: 1 }))}.c2ln` });
  expect(r.status).toBe(404);
  expect((await jsonOf(r)).code).toBe('sandbox_not_found');
});

test('revokeTokenVerdict: revoke / expired / invalid, and invalid with no secret', async () => {
  const secret = previewTokenSecret()!;
  const now = Math.floor(Date.now() / 1000);
  const live = await mintHmacToken(ID, 8080, 3600);
  expect(await revokeTokenVerdict(live, secret, ID, now)).toBe('revoke');
  expect(await revokeTokenVerdict(live, secret, ID, now + 7200)).toBe('expired');
  expect(await revokeTokenVerdict(live, secret, 'sbx_other', now)).toBe('invalid');
  expect(await revokeTokenVerdict(live, 'another-secret', ID, now)).toBe('invalid');
  expect(await revokeTokenVerdict(live, null, ID, now)).toBe('invalid');
  // Signed, but with no usable expiry: never verifies at the edge, so never stored.
  const payload = new TextEncoder().encode(JSON.stringify({ s: ID, p: 8080, g: 0 }));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const noExpiry = `${b64u(payload)}.${b64u(new Uint8Array(await crypto.subtle.sign('HMAC', key, payload)))}`;
  expect(await revokeTokenVerdict(noExpiry, secret, ID, now)).toBe('invalid');
});

// ── the per-org cap on live revocations ────────────────────────────────────

/** A stored revocation naming `sandboxId` with signed expiry `x` (signature not judged by the ledger). */
const storedFor = (sandboxId: string, x: number, n = 0) => `${b64u(JSON.stringify({ s: sandboxId, p: 8080, g: n, x }))}.c2ln`;
const now = () => Math.floor(Date.now() / 1000);

test('cap: 1000 per org, env-overridable; junk and other orgs never count', () => {
  expect(revocationsPerOrgMax({})).toBe(1000);
  expect(revocationsPerOrgMax({ PT_TOKEN_REVOCATIONS_PER_ORG_MAX: '5' })).toBe(5);
  for (const bad of ['', 'abc', '0', '-1']) expect(revocationsPerOrgMax({ PT_TOKEN_REVOCATIONS_PER_ORG_MAX: bad })).toBe(1000);
  const t = now();
  const tokens = [
    storedFor(ID, t + 60), storedFor(ID, t - 60),                       // live; expired but within grace: both count
    storedFor(ID, t - REVOCATION_PRUNE_GRACE_S - 1),                    // past grace: pruned, not counted
    storedFor('sbx_someone_else', t + 60),                              // another org's
    'legacy-unsigned-junk-row', `${b64u('{"s":"' + ID + '"}')}.x`,      // unreadable / no expiry: left alone
  ];
  const l = orgRevocationLedger(tokens, new Set([ID]), t);
  expect(l).toEqual({ live: 2, stale: [tokens[2]] });
  expect(revokedTokenClaims('legacy-unsigned-junk-row')).toBeNull();
});

test('at 1000 live revocations in the org: 409 revocation_limit, nothing stored or pushed', async () => {
  const t = now();
  storedTokens = Array.from({ length: 1000 }, (_, i) => storedFor(ID, t + 3600, i));
  const token = await mintHmacToken(ID, 8080, 3600);
  const r = await revoke({ token });
  expect(r.status).toBe(409);
  expect(await jsonOf(r)).toMatchObject({ code: 'revocation_limit', limit: 1000, used: 1000 });
  expect(stored()).toEqual([]);
  expect(notifies).toBe(0);
  expect(lockKeys).toEqual([`token-revoke:${ORG}`]);
});

test('at 999 the revoke is stored; rows of other orgs never count against this one', async () => {
  const t = now();
  storedTokens = [
    ...Array.from({ length: 999 }, (_, i) => storedFor(ID, t + 3600, i)),
    ...Array.from({ length: 50 }, (_, i) => storedFor('sbx_other_org_box', t + 3600, i)),
  ];
  const token = await mintHmacToken(ID, 8080, 3600);
  const r = await revoke({ token });
  expect(r.status).toBe(200);
  expect(stored()).toEqual([{ table: 'token_revocations', values: { token, reason: null } }]);
  expect(notifies).toBe(1);
});

test('a token already stored is answered ok at the cap (re-revoking changes nothing)', async () => {
  const token = await mintHmacToken(ID, 8080, 3600);
  storedTokens = [token, ...Array.from({ length: 999 }, (_, i) => storedFor(ID, now() + 3600, i))];
  const r = await revoke({ token });
  expect(r.status).toBe(200);
  expect(await jsonOf(r)).toEqual({ ok: true });
});

test("the org's rows an hour past expiry are pruned and free their place", async () => {
  const t = now();
  const old = Array.from({ length: 10 }, (_, i) => storedFor(ID, t - REVOCATION_PRUNE_GRACE_S - 5, i));
  storedTokens = [...old, ...Array.from({ length: 995 }, (_, i) => storedFor(ID, t + 3600, 100 + i)), storedFor('sbx_other_org_box', t - 99_999)];
  const token = await mintHmacToken(ID, 8080, 3600);
  const r = await revoke({ token });
  expect(r.status).toBe(200);
  expect(deletes.sort()).toEqual([...old].sort());       // only this org's, only past grace
  expect(stored()).toHaveLength(1);
});
