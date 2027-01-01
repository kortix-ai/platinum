// POST /api/auth/verify-password is not served over HTTP.
//
// It answers "is this the session user's password" with nothing limiting it,
// which makes a stolen session or bearer token an unthrottled password oracle.
// Nothing calls it (apps/web, packages/*, verify/*), so better-auth's router
// answers 404 for it (auth/index.ts disabledPaths), driven here through the REAL
// auth.handler with the database stubbed. The routes the dashboard does use
// next to it (change-password, delete-user) are untouched and rate limited in
// verifyEmailGate.ts instead.

import { describe, expect, mock, test } from 'bun:test';

mock.module('./db/client', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
    update: () => ({ set: () => ({ where: async () => [] }) }),
    insert: () => { throw new Error('insert (stub)'); },
    execute: async () => [],
  },
  sql: {},
  url: '',
}));

const { auth, AUTH_DISABLED_PATHS } = await import('./auth/index');

const post = (path: string, body: unknown = { password: 'guess-1' }) => auth.handler(new Request(`http://localhost:3000${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', authorization: 'Bearer not-a-real-token' },
  body: JSON.stringify(body),
}));

describe('verify-password', () => {
  test('is disabled', () => {
    expect(AUTH_DISABLED_PATHS).toEqual(['/verify-password']);
  });

  test('answers 404 over HTTP in every form the router would otherwise match', async () => {
    for (const p of ['/api/auth/verify-password', '/api/auth/verify-password?x=1', '/api/auth/./verify-password', '/api/auth/verify-password/']) {
      expect((await post(p)).status, p).toBe(404);
    }
  });

  test('the in-process API is still there for server code', () => {
    expect(typeof (auth.api as any).verifyPassword).toBe('function');
  });

  test('change-password and delete-user still reach better-auth (a session refusal, not a 404)', async () => {
    const change = await post('/api/auth/change-password', { currentPassword: 'a-password-1', newPassword: 'b-password-1' });
    expect(change.status).toBe(401);
    const del = await post('/api/auth/delete-user', { password: 'a-password-1' });
    expect(del.status).toBe(401);
  });
});
