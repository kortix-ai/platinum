// GET /v1/billing/promotions/:code/claim-status: the claim page asks it before
// it draws the Claim button, so a second visit says "Already claimed." instead
// of offering a button that can only answer 409.
//
// The rule itself (this promotion or its claim group, by this org, user or
// folded mailbox) lives in promotions.ts promotionClaimStatus and is tested
// against a real Postgres in promotionClaim.int.test.ts. Pinned here, on the
// real router:
//   - it asks about the CALLER's own org and user, never a value from the request
//   - any member may ask (it reads only their own claims)
//   - it is the same 404 while promotions are off and for a code that is not public
//   - the answer is never cached (it changes the moment the person claims)
//
// Mocking note: mock.module is process-global. Run PER FILE:
//   bun test src/api/billing.claimstatus.test.ts

import { test, expect, mock, beforeEach } from 'bun:test';
import { Hono } from 'hono';

const state = {
  promotionsOn: true,
  calls: [] as any[],
  answer: null as any,
};

mock.module('../db/client', () => {
  const chain: any = { from() { return this; }, where() { return this; }, limit() { return Promise.resolve([]); } };
  const tx: any = { execute: async () => [] };
  return {
    db: { select: () => chain, execute: async () => [], transaction: async (fn: any) => fn(tx) },
    sql: (s: any) => s, url: '',
  };
});

// Snapshot the real module BEFORE mocking it (see billing.hardening.test.ts):
// reading the mocked export from inside the factory would recurse forever.
const cfg = { ...(await import('../config')) };
mock.module('../config', () => ({
  ...cfg,
  cfgBool: (k: string) => (k === cfg.K.PROMOTIONS ? state.promotionsOn : cfg.cfgBool(k)),
}));

const promos = { ...(await import('../promotions')) };
mock.module('../promotions', () => ({
  ...promos,
  promotionClaimStatus: async (args: any) => { state.calls.push(args); return state.answer; },
}));

const { billingRoute } = await import('./billing');

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((err: any, c: any) => c.json({ error: String(err?.message ?? err), code: 'internal' }, 500));
app.route('/', billingRoute);

const OWNER = { orgId: 'org_a', userId: 'u_owner', role: 'org', orgRole: 'owner' };
const MEMBER = { orgId: 'org_a', userId: 'u_member', role: 'org', orgRole: 'member' };
const ORG_KEY = { orgId: 'org_a', userId: null, role: 'org', orgRole: 'owner' };
const CLAIMED = { claimed: true, on_this_org: true, expires_at: '2026-11-15T12:00:00.000Z', expired: false };

beforeEach(() => {
  state.promotionsOn = true;
  state.calls = [];
  state.answer = { claimed: false, on_this_org: false, expires_at: null, expired: false };
  currentAuth = OWNER;
});

test("answers for the caller's own org and user, never cached", async () => {
  state.answer = CLAIMED;
  const r = await app.request('/promotions/g4j42/claim-status?org_id=org_other&user_id=u_other');
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual(CLAIMED);
  expect(r.headers.get('cache-control')).toBe('no-store');
  expect(state.calls).toEqual([{ code: 'g4j42', orgId: 'org_a', userId: 'u_owner' }]);
});

test('a member may ask, and an org key asks with no user', async () => {
  currentAuth = MEMBER;
  expect((await app.request('/promotions/g4j42/claim-status')).status).toBe(200);
  currentAuth = ORG_KEY;
  expect((await app.request('/promotions/g4j42/claim-status')).status).toBe(200);
  expect(state.calls.map((c) => c.userId)).toEqual(['u_member', null]);
});

test('a code that is not public is the same 404 as promotions being off', async () => {
  state.answer = null;
  const notPublic = await app.request('/promotions/secretcode/claim-status');
  state.promotionsOn = false;
  const off = await app.request('/promotions/g4j42/claim-status');
  expect(notPublic.status).toBe(404);
  expect(off.status).toBe(404);
  expect(await notPublic.json()).toEqual(await off.json());
  // Off means the rule is never even read.
  expect(state.calls.length).toBe(1);
});
