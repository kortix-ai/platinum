// better-auth's social sign-in keeps callbackURL, errorCallbackURL and
// newUserCallbackURL in a verification row (the OAuth state), and nothing
// bounded them below the 1 MiB /api/auth body cap: one anonymous POST stored a
// megabyte. auth/index.ts hooks.before now refuses any callback field over
// AUTH_CALLBACK_MAX_CHARS with a 400, on every route.

import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { getTableName, type Table } from 'drizzle-orm';

process.env.GOOGLE_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
const verifications: any[] = [];
mock.module('./db/client', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
    update: () => ({ set: () => ({ where: async () => [] }) }),
    insert: (t: Table) => ({
      values: (v: any) => {
        if (getTableName(t) === 'bauth_verification') verifications.push(v);
        return Object.assign(Promise.resolve([v]), { returning: async () => [v], onConflictDoNothing: async () => [] });
      },
    }),
    execute: async () => [],
  },
  sql: {},
  url: '',
}));

const { auth } = await import('./auth/index');
const { AUTH_CALLBACK_MAX_CHARS, oversizeCallbackField } = await import('./auth/sandboxOrigins');
beforeEach(() => { verifications.length = 0; });

const social = (extra: Record<string, string>) => auth.handler(new Request('http://localhost:3000/api/auth/sign-in/social', {
  method: 'POST',
  headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', 'x-pt-peer-ip': '203.0.113.31' },
  body: JSON.stringify({ provider: 'google', ...extra }),
}));
const url = (n: number) => 'http://localhost:3000/dashboard?x=' + 'a'.repeat(n - 'http://localhost:3000/dashboard?x='.length);

describe('a social sign-in', () => {
  test('with ordinary callbacks still starts, and its state row holds them', async () => {
    const res = await social({ callbackURL: url(AUTH_CALLBACK_MAX_CHARS), errorCallbackURL: 'http://localhost:3000/dashboard#login' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).url).toContain('accounts.google.com');
    expect(verifications.length).toBe(1);
  });

  for (const field of ['callbackURL', 'errorCallbackURL', 'newUserCallbackURL']) {
    test(`with a ${field} over the cap is a 400, and nothing is stored`, async () => {
      const res = await social({ [field]: url(AUTH_CALLBACK_MAX_CHARS + 1) });
      expect(res.status).toBe(400);
      const j: any = await res.json();
      expect(j.code).toBe('CALLBACK_URL_TOO_LONG');
      expect(j.message).toContain(field);
      expect(verifications.length).toBe(0);
    });
  }
});

test('oversizeCallbackField reads body and query, strings only', () => {
  const long = 'x'.repeat(AUTH_CALLBACK_MAX_CHARS + 1);
  expect(oversizeCallbackField({ callbackURL: '/ok' }, { redirectTo: long })).toBe('redirectTo');
  expect(oversizeCallbackField({ newUserCallbackURL: long }, null)).toBe('newUserCallbackURL');
  expect(oversizeCallbackField({ callbackURL: 'x'.repeat(AUTH_CALLBACK_MAX_CHARS) }, {})).toBeNull();
  expect(oversizeCallbackField({ callbackURL: { a: long } }, undefined)).toBeNull();
});
