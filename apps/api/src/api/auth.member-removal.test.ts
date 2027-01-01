// Removing an org member must revoke their user-attributed API keys AND kill
// their cookie sessions in the same transaction. authenticate() also fail-closes
// on missing membership; this route-level regression test pins the eager
// revocation of both credential types and the audit trail.
//
// Sessions matter separately from keys: better-auth serves a signed session
// payload from its cookie cache for up to 30 s without reading the DB, and the
// session still names the org the user was just evicted from. Leaving the row
// behind left a removed member with a working browser session.

import { beforeEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { apiKeys, authInvalidations } from '../db/schema';
import { bauthMember, bauthSession } from '../auth/schema';

let memberRow: any;
// How many owner rows lockOwnersAndCount() sees inside the transaction. 2 =
// removal proceeds; 1 = the last-owner guard blocks it.
let ownerCount = 2;
let transactionCount = 0;
let txUpdates: Array<{ table: any; values: any }> = [];
let txDeletes: any[] = [];
let txInserts: Array<{ table: any; values: any }> = [];
let auditCalls: Array<{ event: string; options: any }> = [];

const tx = {
  update(table: any) {
    return {
      set(values: any) {
        txUpdates.push({ table, values });
        return {
          where() {
            return {
              returning: async () => table === apiKeys
                ? [{ id: 'key_1', prefix: 'pt_live_key1' }, { id: 'key_2', prefix: 'pt_live_key2' }]
                : [],
            };
          },
        };
      },
    };
  },
  // recordAuthInvalidations() — the rows other control-plane processes poll.
  insert(table: any) {
    return { values: async (values: any) => { txInserts.push({ table, values }); } };
  },
  delete(table: any) {
    txDeletes.push(table);
    const result: any = Promise.resolve(undefined);
    result.returning = async () => table === bauthSession ? [{ id: 'ses_1' }] : [];
    return { where: () => result };
  },
  // lockOwnersAndCount() — SELECT … FOR UPDATE over the org's owner rows.
  execute: async () => Array.from({ length: ownerCount }, (_, i) => ({ id: `mem_owner_${i}` })),
};

mock.module('../db/client', () => {
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => memberRow ? [memberRow] : [],
        }),
      }),
    }),
    execute: async () => [],
    transaction: async (fn: any) => {
      transactionCount++;
      return fn(tx);
    },
    // These operations must not be used for the removal mutation: both writes
    // belong on the transaction handle above.
    update: () => { throw new Error('member removal updated outside transaction'); },
    delete: () => { throw new Error('member removal deleted outside transaction'); },
  };
  return { db, sql: {}, url: '' };
});

mock.module('../audit', () => ({
  deleteAuditTail: () => ({ token: 'delete-audit-test', query: {} as any, finish: async () => {} }),
  audit: async (_c: any, event: string, options: any) => {
    auditCalls.push({ event, options });
  },
  auditRaw: async () => {},
  ctxActor: () => ({}),
}));

const { authRoute } = await import('./auth');

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', {
    userId: 'usr_owner',
    orgId: 'org_1',
    role: 'user',
    orgRole: 'owner',
  });
  await next();
});
app.onError((err: any, c: any) =>
  c.json({ error: String(err?.message ?? err), code: 'internal' }, 500));
app.route('/', authRoute);

beforeEach(() => {
  memberRow = { id: 'mem_1', userId: 'usr_removed', role: 'member' };
  ownerCount = 2;
  transactionCount = 0;
  txUpdates = [];
  txDeletes = [];
  txInserts = [];
  auditCalls = [];
});

test('member removal revokes active org keys and deletes membership atomically', async () => {
  const res = await app.request('/orgs/members/usr_removed', { method: 'DELETE' });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });

  expect(transactionCount).toBe(1);
  expect(txUpdates).toHaveLength(1);
  expect(txUpdates[0].table).toBe(apiKeys);
  expect(txUpdates[0].values.revokedAt).toBeInstanceOf(Date);
  expect(txDeletes).toEqual([bauthMember, bauthSession]);
  // Every other control-plane process (the other blue-green colour, the other
  // region) learns of all three credential kinds from rows written in this
  // same transaction — not only this process's evict() (authInvalidation.ts).
  expect(txInserts).toHaveLength(1);
  expect(txInserts[0].table).toBe(authInvalidations);
  expect(txInserts[0].values.map((v: any) => v.cacheKey).sort()).toEqual([
    'apikey:pt_live_key1', 'apikey:pt_live_key2', 'member:org_1:usr_removed', 'session:ses_1',
  ]);

  expect(auditCalls).toHaveLength(1);
  expect(auditCalls[0]).toMatchObject({
    event: 'org.member_removed',
    options: {
      resourceType: 'user',
      resourceId: 'usr_removed',
      sync: true,
      metadata: { removed_role: 'member', revoked_api_keys: 2, killed_sessions: 1 },
    },
  });
});

test("the removed member's cookie sessions die in the SAME transaction as the membership", async () => {
  // The regression this pins: revoking API keys alone left the browser session
  // alive, and the cookie-cached payload kept naming the org they were evicted
  // from. Both deletes must be on the transaction handle — the db-level
  // delete() in the stub throws if anything reaches for it.
  await app.request('/orgs/members/usr_removed', { method: 'DELETE' });
  expect(txDeletes).toContain(bauthSession);
  // Ordering is load-bearing for readers of this code, not for correctness:
  // membership first, then sessions, both before commit.
  expect(txDeletes.indexOf(bauthMember)).toBeLessThan(txDeletes.indexOf(bauthSession));
  expect(transactionCount).toBe(1);
});

test('a blocked last-owner removal kills no sessions', async () => {
  // The last-owner guard returns before either delete. A 409 must leave the
  // owner's session (and keys) exactly as they were.
  memberRow = { id: 'mem_1', userId: 'usr_owner_2', role: 'owner' };
  ownerCount = 1;
  const res = await app.request('/orgs/members/usr_owner_2', { method: 'DELETE' });
  expect(res.status).toBe(409);
  expect(txDeletes).toHaveLength(0);
  expect(txUpdates).toHaveLength(0);
  expect(txInserts).toHaveLength(0);
  expect(auditCalls).toHaveLength(0);
});

test('a nonexistent member does not open a write transaction', async () => {
  memberRow = null;
  const res = await app.request('/orgs/members/usr_missing', { method: 'DELETE' });
  expect(res.status).toBe(404);
  expect(transactionCount).toBe(0);
  expect(txUpdates).toHaveLength(0);
  expect(txDeletes).toHaveLength(0);
  expect(auditCalls).toHaveLength(0);
});
