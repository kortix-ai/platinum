// Removing an org member must revoke their user-attributed API keys in the
// same transaction. authenticate() also fail-closes on missing membership;
// this route-level regression test pins the eager revocation and audit trail.

import { beforeEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { apiKeys } from '../db/schema';
import { bauthMember } from '../auth/schema';

let memberRow: any;
let transactionCount = 0;
let txUpdates: Array<{ table: any; values: any }> = [];
let txDeletes: any[] = [];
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
                ? [{ id: 'key_1' }, { id: 'key_2' }]
                : [],
            };
          },
        };
      },
    };
  },
  delete(table: any) {
    txDeletes.push(table);
    return { where: async () => undefined };
  },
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
  transactionCount = 0;
  txUpdates = [];
  txDeletes = [];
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
  expect(txDeletes).toEqual([bauthMember]);

  expect(auditCalls).toHaveLength(1);
  expect(auditCalls[0]).toMatchObject({
    event: 'org.member_removed',
    options: {
      resourceType: 'user',
      resourceId: 'usr_removed',
      sync: true,
      metadata: { removed_role: 'member', revoked_api_keys: 2 },
    },
  });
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
