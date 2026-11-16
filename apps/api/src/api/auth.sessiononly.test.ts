// Account routes a person drives are session-only; two org routes refuse OAuth.
//
// Invite accept/decline checked only
// `auth.userId`, which every user-minted pt_live_ key and every OAuth token
// carries: a CI key or an OAuth client could join an org for its user.
// POST /orgs, POST /orgs/leave, PATCH /profile and DELETE /orgs/invites/:id
// lacked the OAuth refusal their siblings have (leave revokes all the user's
// keys). Prod (30 d): accept/decline were never called by a key;
// invite revokes by key (3) keep working. Review 2026-11-16.
// Run: bun test src/api/auth.sessiononly.test.ts
import { expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

const chain: any = { from() { return this; }, where() { return this; }, orderBy() { return this; }, limit() { return Promise.resolve([]); } };
mock.module('../db/client', () => {
  const db: any = {
    select: () => chain, update: () => ({ set: () => ({ where: async () => undefined }) }),
    insert: () => ({ values: async () => undefined }), delete: () => ({ where: async () => undefined }), execute: async () => [],
  };
  db.transaction = async (fn: any) => fn(db);
  return { db, sql: {}, url: '' };
});
mock.module('../audit', () => ({
  deleteAuditTail: () => ({ token: 't', query: {} as any, finish: async () => {} }), audit: async () => {}, auditRaw: async () => {}, ctxActor: () => ({}) }));

const { authRoute } = await import('./auth');
const appAs = (auth: any) => {
  const a = new Hono<any>();
  a.use('*', async (c: any, next: any) => { c.set('auth', auth); await next(); });
  a.onError((err: any, c: any) => c.json({ error: String(err?.message ?? err), code: err?.name === 'ZodError' ? 'bad_request' : 'internal' }, err?.name === 'ZodError' ? 400 : 500));
  a.route('/', authRoute);
  return a;
};
const KEY = { orgId: 'org_s', userId: 'usr_s', role: 'org', orgRole: 'owner', apiKeyId: 'key_s', scopes: ['*'] };
const OAUTH = { ...KEY, apiKeyId: null, oauth: { clientId: 'cli_x' } };
const json = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('a key or an OAuth token cannot accept or decline an invite', async () => {
  for (const auth of [KEY, OAUTH]) {
    const a = appAs(auth);
    const calls: Array<[string, RequestInit]> = [
      ['/orgs/invites/accept', json({ code: 'inv_code' })],
      ['/orgs/invites/inv_1/decline', json({})],
    ];
    for (const [path, init] of calls) {
      const r = await a.request(path, init);
      expect({ path, key: auth.apiKeyId, status: r.status, code: ((await r.json()) as any).code })
        .toEqual({ path, key: auth.apiKeyId, status: 403, code: 'session_required' });
    }
  }
});

test('an OAuth token cannot create an org, leave one or revoke an invite; a key still revokes and leaves', async () => {
  const o = appAs(OAUTH);
  for (const [path, init] of [['/orgs', json({ name: 'via oauth' })], ['/orgs/leave', json({})], ['/orgs/invites/inv_1', { method: 'DELETE' }], ['/profile', { ...json({ image: null }), method: 'PATCH' }]] as const) {
    const r = await o.request(path, init as RequestInit);
    expect({ path, status: r.status, code: ((await r.json()) as any).code }).toEqual({ path, status: 403, code: 'oauth_forbidden' });
  }
  const k = await appAs(KEY).request('/orgs/invites/inv_1', { method: 'DELETE' });
  expect(k.status).not.toBe(403);
  // A user's own key may leave (giga's last-owner check drives it that way).
  expect(((await (await appAs(KEY).request('/orgs/leave', json({}))).json()) as any).code).not.toBe('oauth_forbidden');
});
