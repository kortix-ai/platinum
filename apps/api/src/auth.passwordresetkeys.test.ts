// A password reset on an account whose email was never verified revokes that
// user's API keys; a verified account's keys are left alone.
//
// The attack: register victim@co.com (no verification needed) and mint a
// pt_live_ key. The address's real owner resets the password, verifies and
// adds a card; revokeSessionsOnPasswordReset ended the squatter's sessions,
// but its key kept working on the account the owner now pays for.
//
// Driven through a REAL better-auth reset (memory store: request the link,
// then POST /reset-password with its token) wired with Platinum's own
// onPasswordReset from auth/index.ts. The api_keys rows, auth_invalidations
// and audit rows it writes go to a drizzle `db` faked in memory.

import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { apiKeys, auditEvents, authInvalidations } from './db/schema';

type Key = { id: string; orgId: string; userId: string; prefix: string; revokedAt: Date | null };
let keys: Key[] = [];
let invalidations: string[] = [];
let audits: any[] = [];
let transactions = 0;

const flat = (x: any, out: any[] = []): any[] => {
  if (x && Array.isArray(x.queryChunks)) { for (const c of x.queryChunks) flat(c, out); return out; }
  out.push(x);
  return out;
};
const tx = {
  update: (table: unknown) => ({ set: (values: any) => ({ where: (cond: any) => ({
    returning: async () => {
      if (table !== apiKeys) return [];
      // and(eq(apiKeys.userId, <id>), isNull(apiKeys.revokedAt)): the one Param is the user id.
      const userId = flat(cond).find((c) => c?.constructor?.name === 'Param')?.value;
      const text = flat(cond).filter((c) => c?.constructor?.name === 'StringChunk').map((c) => c.value.join('')).join('');
      expect(text).toContain('is null');
      const hit = keys.filter((k) => k.userId === userId && k.revokedAt === null);
      for (const k of hit) Object.assign(k, values);
      return hit.map((k) => ({ id: k.id, orgId: k.orgId, prefix: k.prefix }));
    },
  }) }) }),
  insert: (table: unknown) => ({ values: (v: any) => {
    const p: any = Promise.resolve().then(() => {
      if (table === authInvalidations) invalidations.push(...v.map((r: any) => r.cacheKey));
      if (table === auditEvents) audits.push(v);
    });
    p.onConflictDoNothing = () => p;
    return p;
  } }),
};
mock.module('./db/client', () => ({
  db: {
    ...tx,
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
    execute: async () => [],
    transaction: async (fn: any) => { transactions++; return fn(tx); },
  },
  sql: {},
  url: '',
}));

const { auth: platinum, revokeKeysAfterUnverifiedReset } = await import('./auth/index');
const onPasswordReset = (platinum.options as any).emailAndPassword.onPasswordReset;

const SECRET = 'not-a-credential-'.repeat(3).padEnd(48, '0');
const BASE = 'http://localhost:3164';
const OLD = 'correct-horse-battery-staple';
const NEW = 'a-different-horse-entirely';

/** A real better-auth with Platinum's reset settings; returns a reset driver. */
function rig() {
  const store: Record<string, any[]> = { user: [], session: [], account: [], verification: [] };
  let token = '';
  const a = betterAuth({
    secret: SECRET,
    baseURL: BASE,
    trustedOrigins: [BASE],
    database: memoryAdapter(store as never),
    emailAndPassword: {
      enabled: true,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ token: t }) => { token = t; },
      onPasswordReset,
    },
  });
  return {
    store,
    signUp: async (email: string) => (await a.api.signUpEmail({ body: { email, password: OLD, name: email } })).user.id,
    reset: async (email: string) => {
      await a.api.requestPasswordReset({ body: { email, redirectTo: '/dashboard?reset=1' } });
      expect(token).not.toBe('');
      const res = await a.handler(new Request(`${BASE}/api/auth/reset-password`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: BASE, 'x-forwarded-for': '203.0.113.9' },
        body: JSON.stringify({ token, newPassword: NEW }),
      }));
      return res.status;
    },
  };
}
const key = (id: string, userId: string, orgId = 'org_a', revokedAt: Date | null = null): Key =>
  ({ id, orgId, userId, prefix: `pt_live_${id}`, revokedAt });

beforeEach(() => { keys = []; invalidations = []; audits = []; transactions = 0; });

describe('POST /reset-password, through better-auth', () => {
  test('an unverified account: every live key of the user is revoked, nobody else\'s', async () => {
    const r = rig();
    const victim = await r.signUp('victim@co.com');
    const bystander = await r.signUp('someone@else.com');
    expect(r.store.user.find((u) => u.id === victim)?.emailVerified).toBe(false);
    const earlier = new Date('2026-01-01T00:00:00Z');
    keys = [key('k1', victim, 'org_a'), key('k2', victim, 'org_b'), key('k0', victim, 'org_a', earlier), key('k9', bystander)];
    expect(await r.reset('victim@co.com')).toBe(200);
    expect(keys.find((k) => k.id === 'k1')!.revokedAt).toBeInstanceOf(Date);
    expect(keys.find((k) => k.id === 'k2')!.revokedAt).toBeInstanceOf(Date);
    expect(keys.find((k) => k.id === 'k0')!.revokedAt).toBe(earlier);      // already revoked: untouched
    expect(keys.find((k) => k.id === 'k9')!.revokedAt).toBeNull();          // another user
    expect(invalidations.sort()).toEqual(['apikey:pt_live_k1', 'apikey:pt_live_k2']);
  });

  test('a verified account: its keys are left alone', async () => {
    const r = rig();
    const owner = await r.signUp('owner@co.com');
    r.store.user.find((u) => u.id === owner)!.emailVerified = true;
    keys = [key('k1', owner)];
    expect(await r.reset('owner@co.com')).toBe(200);
    expect(keys[0].revokedAt).toBeNull();
    expect(transactions).toBe(0);
    expect(invalidations).toEqual([]);
    expect(audits).toEqual([]);
  });
});

describe('the revocation', () => {
  test('each revoked key is audited against its own org, with the reason and the caller\'s IP', async () => {
    keys = [key('k1', 'usr_1', 'org_a'), key('k2', 'usr_1', 'org_b')];
    const n = await revokeKeysAfterUnverifiedReset({ id: 'usr_1', emailVerified: false },
      new Request('http://x/', { headers: { 'x-forwarded-for': '203.0.113.9' } }));
    expect(n).toBe(2);
    expect(audits.map((a) => [a.orgId, a.action, a.resourceType, a.resourceId, a.actorUserId, a.status, a.ip, a.metadata?.reason]).sort())
      .toEqual([
        ['org_a', 'apikey.revoked', 'apikey', 'k1', 'usr_1', 'ok', '203.0.113.9', 'password_reset_unverified_email'],
        ['org_b', 'apikey.revoked', 'apikey', 'k2', 'usr_1', 'ok', '203.0.113.9', 'password_reset_unverified_email'],
      ]);
  });

  test('an unverified account with no live key writes nothing but the empty update', async () => {
    expect(await revokeKeysAfterUnverifiedReset({ id: 'usr_none', emailVerified: false })).toBe(0);
    expect(transactions).toBe(1);
    expect(invalidations).toEqual([]);
    expect(audits).toEqual([]);
  });
});

describe('the library contract the hook relies on', () => {
  const src = readFileSync(new URL('../node_modules/better-auth/dist/api/routes/password.mjs', import.meta.url), 'utf8');
  const route = src.slice(src.indexOf('const resetPassword = createAuthEndpoint("/reset-password"'));

  test('the user is read before the reset and handed to onPasswordReset after it', () => {
    const readAt = route.indexOf('const user = await ctx.context.internalAdapter.findUserById(userId)');
    const resetAt = route.indexOf('await resetCredentialPassword(');
    const hookAt = route.indexOf('emailAndPassword.onPasswordReset({ user }, ctx.request)');
    expect(readAt).toBeGreaterThan(-1);
    expect(resetAt).toBeGreaterThan(readAt);
    expect(hookAt).toBeGreaterThan(resetAt);
  });

  test('auth/index.ts keeps revoking sessions on reset and wires the key revocation', () => {
    const opts = (platinum.options as any).emailAndPassword;
    expect(opts.revokeSessionsOnPasswordReset).toBe(true);
    expect(typeof opts.onPasswordReset).toBe('function');
  });
});
