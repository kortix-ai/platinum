// The audit row of a failed password sign-in (auth/index.ts hooks.after,
// 'auth.sign_in_failed'): org-less, kept forever, and its metadata.email is
// whatever the caller sent. It stored up to the 16 KiB audit metadata cap of
// an attacker's string per failed attempt; now an address (at most 320
// characters) or its length.

import { beforeEach, expect, mock, test } from 'bun:test';
import { getTableName, type Table } from 'drizzle-orm';

const rows: any[] = [];
mock.module('./db/client', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
    update: () => ({ set: () => ({ where: async () => [] }) }),
    insert: (t: Table) => ({
      values: (v: any) => {
        if (getTableName(t) === 'audit_events') rows.push(v);
        return { onConflictDoNothing: async () => [], then: (r: any) => r([]) };
      },
    }),
    execute: async () => [],
  },
  sql: {},
  url: '',
}));
process.env.PT_SHED_DELAY_MS = '0';

const { auth, signInFailedEmailMeta, AUDIT_SIGN_IN_EMAIL_MAX } = await import('./auth/index');
beforeEach(() => { rows.length = 0; });

const signIn = (email: unknown) => auth.handler(new Request('http://localhost:3000/api/auth/sign-in/email', {
  method: 'POST',
  headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', 'x-pt-peer-ip': '203.0.113.77' },
  body: JSON.stringify({ email, password: 'not-the-password' }),
}));

test('a 5,000-character address is recorded as its length, not its text', async () => {
  const email = 'a'.repeat(5000) + '@example.com';
  const res = await signIn(email);
  expect(res.status).toBeGreaterThanOrEqual(400);
  const row = rows.find((r) => r.action === 'auth.sign_in_failed');
  expect(row?.metadata).toEqual({ email_len: email.length });
});

test('a real address is still recorded as it was sent', async () => {
  await signIn('someone@example.com');
  expect(rows.find((r) => r.action === 'auth.sign_in_failed')?.metadata).toEqual({ email: 'someone@example.com' });
});

test('the cut is at 320 characters, and a non-string is not stored', () => {
  const at = 'x'.repeat(AUDIT_SIGN_IN_EMAIL_MAX - 12) + '@example.com';
  expect(signInFailedEmailMeta(at)).toEqual({ email: at });
  expect(signInFailedEmailMeta(at + 'm')).toEqual({ email_len: AUDIT_SIGN_IN_EMAIL_MAX + 1 });
  expect(signInFailedEmailMeta({ nested: 'x'.repeat(10_000) })).toEqual({ email: null });
  expect(signInFailedEmailMeta(undefined)).toEqual({ email: null });
});
