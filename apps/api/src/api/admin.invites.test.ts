// Tests for the beta-invites admin routes and the shared createInvite() helper.
//
// Covers the invariants the beta launch depends on:
//   - Admin invite path is admin-only (403 for org role, 200 for admin).
//   - Body must specify exactly one of orgId or orgName (400 for neither/both).
//   - orgName path creates a fresh bauth_organization row on the fly.
//   - Helper dedups a still-pending invite for the same email into the same
//     row + response shape (no duplicate insert, no re-email).
//   - Helper refuses when the target address is already a member (409).
//   - Signup-gate hook allows an invited email under invite-only mode. (Not
//     exercised here — Better Auth's hook path needs a live auth boot to reach.
//     End-to-end verify covers it.)

import { test, expect, mock, beforeEach } from 'bun:test';
import { Hono } from 'hono';

// ── programmable DB stub ────────────────────────────────────────────────────
// Queue of successive query results. Each `.limit(...)` for `select().from()`
// or each `.execute(sql...)` shift one entry. Tests set up the queue per case.
let executeQueue: any[][] = [];
let selectQueue: any[][] = [];
let inserts: Array<{ table: string; values: any }> = [];
let updates: Array<{ table: string; set: any; where?: any }> = [];

// Stub trick: `db.select().from(TABLE)` — we tag TABLE with a name via the
// stubbed schema module below so tests can match on `table` name if needed.
const nextSelect = () => selectQueue.shift() ?? [];
const selectChain: any = {
  from() { return this; },
  where() { return this; },
  orderBy() { return this; },
  limit() { return Promise.resolve(nextSelect()); },
};

const dbStub: any = {
    select: () => selectChain,
    insert: (t: any) => ({
      values: (v: any) => {
        inserts.push({ table: t?._name ?? 'unknown', values: v });
        const p: any = Promise.resolve(undefined);
        p.onConflictDoUpdate = async () => undefined;
        return p;
      },
    }),
    update: (t: any) => ({
      set: (v: any) => ({ where: async (w: any) => { updates.push({ table: t?._name ?? 'unknown', set: v, where: w }); } }),
    }),
    delete: () => ({ where: async () => undefined }),
    // The per-org invite lock (invites.ts) is not a query a test answers.
    execute: async (q: any) => (String(q).includes('pg_advisory_xact_lock') ? [] : executeQueue.shift() ?? []),
    transaction: async (fn: any) => fn(dbStub),
};
mock.module('../db/client', () => ({
  db: dbStub,
  sql: {},
  url: '',
}));

// Tag the schema tables so inserts can be inspected by name.
mock.module('../auth/schema', () => ({
  bauthInvitation:   { _name: 'bauth_invitation' } as any,
  bauthOrganization: { _name: 'bauth_organization' } as any,
  bauthUser:         { _name: 'bauth_user' } as any,
  bauthMember:       { _name: 'bauth_member' } as any,
  bauthOAuthClient:  { _name: 'bauth_oauth_client' } as any,
  bauthSession:      { _name: 'bauth_session' } as any,
}));

// Silence audit writes.
mock.module('../audit', () => ({
  deleteAuditTail: () => ({ token: 'delete-audit-test', query: {} as any, finish: async () => {} }),
  auditRaw:  async () => undefined,
  ctxActor:  () => ({ actorUserId: null, actorType: 'admin_token', source: null, ip: '127.0.0.1', apiKeyId: null }),
  audit:     async () => undefined,
}));

// Deterministic email path — helper never actually calls Mailtrap.
mock.module('../email/client', () => ({
  sendEmail:   async () => ({ sent: true, status: 200 }),
  emailEnabled: () => true,
  appBaseUrl:  () => 'http://localhost:3000',
  emailFrom:   () => ({ email: 'noreply@platinum.dev', name: 'Platinum' }),
}));
mock.module('../email/templates/invite', () => ({
  renderInviteEmail: () => ({ subject: 'x', html: 'x', text: 'x' }),
}));

// drizzle-orm helpers used at import time. Return no-ops that satisfy the
// call shape — the stubbed db above doesn't inspect them.
// This is a WHOLE-module replacement, so it has to cover every helper anything
// in adminRoute's import graph names — not just this file's own usage.
mock.module('drizzle-orm', () => ({
  notInArray: () => ({}),
  isNotNull: () => ({}),
  sql: Object.assign((strings: TemplateStringsArray, ..._v: any[]) => strings.join(''), { join: () => '' }),
  eq:  () => ({}),
  asc: () => ({}),
  desc: () => ({}),
  and: () => ({}),
  gt:  () => ({}),
  lt:  () => ({}),
  ne:  () => ({}),
  or:  () => ({}),
  isNull:  () => ({}),
  inArray: () => ({}),
  is: () => false,
  SQL: class {},
  fillPlaceholders: (params: unknown[]) => params,
  getTableColumns: () => ({}),
}));

const { adminRoute } = await import('./admin');

// Build a tiny Hono app that mounts the admin routes with a stubbed auth ctx.
let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', adminRoute);

beforeEach(() => {
  executeQueue = [];
  selectQueue  = [];
  inserts      = [];
  updates      = [];
  currentAuth  = null;
});

const ADMIN_AUTH = { userId: 'usr_admin', orgId: 'org_admin', role: 'admin', apiKeyId: null, orgRole: 'owner' };
const ORG_AUTH   = { userId: 'usr_user',  orgId: 'org_1',     role: 'org',   apiKeyId: null, orgRole: 'admin' };

// ── admin gate ──────────────────────────────────────────────────────────────
test('POST /invites — org-role caller is refused (admin only)', async () => {
  currentAuth = ORG_AUTH;
  const res = await app.request('/invites', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'x@y.com', orgId: 'org_1' }),
  });
  expect(res.status).toBe(403);
  const j = await res.json() as any;
  expect(j.error).toBe('admin only');
});

// ── body validation ─────────────────────────────────────────────────────────
test('POST /invites — refuses when both orgId and orgName are given', async () => {
  currentAuth = ADMIN_AUTH;
  const res = await app.request('/invites', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'x@y.com', orgId: 'org_1', orgName: 'Duplicate' }),
  });
  expect(res.status).toBe(400);
});

test('POST /invites — refuses when neither orgId nor orgName is given', async () => {
  currentAuth = ADMIN_AUTH;
  const res = await app.request('/invites', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'x@y.com' }),
  });
  expect(res.status).toBe(400);
});

test('POST /invites — invalid email is rejected', async () => {
  currentAuth = ADMIN_AUTH;
  const res = await app.request('/invites', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'notanemail', orgId: 'org_1' }),
  });
  expect(res.status).toBe(400);
});

// ── success paths ───────────────────────────────────────────────────────────
test('POST /invites — with orgId, existing org, unique email → creates invite', async () => {
  currentAuth = ADMIN_AUTH;
  // Sequence:
  //  1. select bauthOrganization by id (org exists) — .limit() returns [{id}]
  //  2. execute member-check — returns [] (not a member)
  //  3. select pending-invite dupe — returns [] (no dupe)
  //  4. execute pending-cap count — returns [{n:0}]
  //  (createInvite then inserts, then queries inviter + org for email; both stubbed)
  selectQueue = [
    [{ id: 'org_1' }],                                     // org exists check
    [],                                                    // dupe select
    [{ name: 'me', email: 'admin@example.com' }],          // inviter select
    [{ name: 'Test Org' }],                                // org select for email
  ];
  executeQueue = [
    [],                                                    // member check
    [{ n: 0 }],                                            // cap check
  ];
  const res = await app.request('/invites', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'invitee@example.com', role: 'member', orgId: 'org_1' }),
  });
  expect(res.status).toBe(200);
  const j = await res.json() as any;
  expect(j.email).toBe('invitee@example.com');
  expect(j.role).toBe('member');
  expect(j.orgId).toBe('org_1');
  expect(j.orgCreated).toBe(false);
  expect(j.id).toMatch(/^inv_/);
  expect(j.acceptUrl).toContain('/dashboard?invite=');
  // Should have inserted exactly one invitation row (no org insert on this path).
  const invInsert = inserts.find(i => i.table === 'bauth_invitation');
  expect(invInsert).toBeTruthy();
  expect(invInsert!.values.organizationId).toBe('org_1');
  expect(invInsert!.values.status).toBe('pending');
});

test('POST /invites — with orgName creates the org, seeds the inviter as owner, then invites', async () => {
  currentAuth = ADMIN_AUTH;
  selectQueue = [
    [],                                                    // dupe select (no existing pending)
    [{ name: 'me', email: 'admin@example.com' }],          // inviter
    [{ name: 'Acme Inc' }],                                // org
  ];
  executeQueue = [
    [],                                                    // member check
    [{ n: 0 }],                                            // cap
  ];
  const res = await app.request('/invites', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'invitee@example.com', orgName: 'Acme Inc' }),
  });
  expect(res.status).toBe(200);
  const j = await res.json() as any;
  expect(j.orgCreated).toBe(true);
  expect(j.orgId).toMatch(/^org_/);
  const orgInsert = inserts.find(i => i.table === 'bauth_organization');
  expect(orgInsert).toBeTruthy();
  expect(orgInsert!.values.name).toBe('Acme Inc');
  expect(orgInsert!.values.slug).toMatch(/^acme-inc-[a-z0-9]{6}$/);
  // The creator must be seeded as owner — without this, the org sits with
  // zero members until the invitee accepts, and if the invitee joins as
  // 'member' it ends up with no owner at all.
  const memInsert = inserts.find(i => i.table === 'bauth_member');
  expect(memInsert).toBeTruthy();
  expect(memInsert!.values.organizationId).toBe(j.orgId);
  expect(memInsert!.values.userId).toBe(ADMIN_AUTH.userId);
  expect(memInsert!.values.role).toBe('owner');
});

test('POST /invites — with orgId (existing org) does NOT seed a new member', async () => {
  currentAuth = ADMIN_AUTH;
  selectQueue = [
    [{ id: 'org_1' }],                                     // org exists
    [],                                                    // no pending dupe
    [{ name: 'me', email: 'admin@example.com' }],          // inviter
    [{ name: 'Existing Org' }],                            // org for email render
  ];
  executeQueue = [
    [],                                                    // member check
    [{ n: 0 }],                                            // cap
  ];
  const res = await app.request('/invites', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'invitee@example.com', orgId: 'org_1' }),
  });
  expect(res.status).toBe(200);
  // The bauth_member seed happens only on the org-CREATE path. An existing
  // org already has its members; we shouldn't be silently forcing the caller
  // into it.
  expect(inserts.find(i => i.table === 'bauth_member')).toBeUndefined();
});

test('POST /invites — target org not found returns 404', async () => {
  currentAuth = ADMIN_AUTH;
  selectQueue = [[]];                                      // org lookup returns nothing
  const res = await app.request('/invites', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'x@y.com', orgId: 'org_missing' }),
  });
  expect(res.status).toBe(404);
});

test('POST /invites — already-a-member returns 409', async () => {
  currentAuth = ADMIN_AUTH;
  selectQueue = [[{ id: 'org_1' }]];                       // org exists
  executeQueue = [[{ '?column?': 1 }]];                    // member-check hits
  const res = await app.request('/invites', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'member@example.com', orgId: 'org_1' }),
  });
  expect(res.status).toBe(409);
  const j = await res.json() as any;
  expect(j.code).toBe('already_member');
});

test('POST /invites — dedup: still-pending invite returns the existing row', async () => {
  currentAuth = ADMIN_AUTH;
  const dupeExpiry = new Date(Date.now() + 3 * 24 * 3600 * 1000);
  selectQueue = [
    [{ id: 'org_1' }],                                     // org exists
    [{ id: 'inv_ABC123', email: 'invitee@example.com', role: 'member', expiresAt: dupeExpiry, status: 'pending', organizationId: 'org_1' }],
  ];
  executeQueue = [
    [],                                                    // member check (not a member)
  ];
  const res = await app.request('/invites', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'invitee@example.com', orgId: 'org_1' }),
  });
  expect(res.status).toBe(200);
  const j = await res.json() as any;
  expect(j.id).toBe('inv_ABC123');
  expect(j.deduped).toBe(true);
  expect(j.emailed).toBe(false);
  // No new invitation row was inserted.
  expect(inserts.find(i => i.table === 'bauth_invitation')).toBeUndefined();
});

test('POST /invites — pending cap reached returns 429', async () => {
  currentAuth = ADMIN_AUTH;
  selectQueue = [
    [{ id: 'org_1' }],                                     // org exists
    [],                                                    // no dupe
  ];
  executeQueue = [
    [],                                                    // member check
    [{ n: 100 }],                                          // cap hit
  ];
  const res = await app.request('/invites', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'x@example.com', orgId: 'org_1' }),
  });
  expect(res.status).toBe(429);
  const j = await res.json() as any;
  expect(j.code).toBe('invite_cap_reached');
});

// ── list / revoke ───────────────────────────────────────────────────────────
test('GET /invites — non-admin refused', async () => {
  currentAuth = ORG_AUTH;
  const res = await app.request('/invites');
  expect(res.status).toBe(403);
});

test('DELETE /invites/:id — pending invite is soft-cancelled and re-revoke is idempotent', async () => {
  currentAuth = ADMIN_AUTH;
  selectQueue = [
    [{ id: 'inv_1', status: 'pending', organizationId: 'org_1', email: 'x@y.com' }],
    [{ id: 'inv_1', status: 'cancelled', organizationId: 'org_1', email: 'x@y.com' }],
  ];
  // The guarded move (inviteState.ts) is one UPDATE ... RETURNING through execute.
  executeQueue = [[{ id: 'inv_1' }]];
  const r1 = await app.request('/invites/inv_1', { method: 'DELETE' });
  expect(r1.status).toBe(200);
  const j1 = await r1.json() as any;
  expect(j1.ok).toBe(true);
  expect(j1.already).toBeUndefined();
  expect(executeQueue.length).toBe(0);           // the move ran
  // A cancelled row shouldn't be updated again.
  const r2 = await app.request('/invites/inv_1', { method: 'DELETE' });
  expect(r2.status).toBe(200);
  const j2 = await r2.json() as any;
  expect(j2.already).toBe('cancelled');
  expect(updates.length).toBe(0);                // never an unguarded UPDATE
});

test('DELETE /invites/:id — missing invite returns 404', async () => {
  currentAuth = ADMIN_AUTH;
  selectQueue = [[]];
  const res = await app.request('/invites/inv_missing', { method: 'DELETE' });
  expect(res.status).toBe(404);
});
