// The GitHub App connect state (apps.ts signState/verifyState) and the check on
// the browser that finishes the install (checkConnectCaller).
//
// The callback is public. The state used to be orgId + HMAC(orgId): one value
// per org, forever, naming no person. An attacker could fetch their own org's
// install link and send it to a victim; the victim installing the App came back
// with the attacker's state, passed the installer check (the code was the
// victim's own), and their installation — private repos — was bound to the
// attacker's org. Now the state names the starting user, expires, and the
// callback requires that user's own signed-in browser with that org active.
import { expect, mock, test } from 'bun:test';

mock.module('../db/client', () => ({ db: {}, sql: {}, url: '' }));
const { signState, verifyState, checkConnectCaller, CONNECT_STATE_TTL_S } = await import('./apps');

const now = 1_800_000_000;

test('a state round-trips its org and user until it expires', () => {
  const s = signState('org_A', 'usr_alice', now);
  expect(verifyState(s, now)).toEqual({ orgId: 'org_A', userId: 'usr_alice' });
  expect(verifyState(s, now + CONNECT_STATE_TTL_S)).toEqual({ orgId: 'org_A', userId: 'usr_alice' });
  expect(verifyState(s, now + CONNECT_STATE_TTL_S + 1)).toBeNull();
});

test('a state cannot be re-pointed at another org, user or expiry', () => {
  const s = signState('org_A', 'usr_alice', now);
  const [v, org, user, exp, sig] = s.split('.');
  expect(verifyState([v, 'org_B', user, exp, sig].join('.'), now)).toBeNull();
  expect(verifyState([v, org, 'usr_mallory', exp, sig].join('.'), now)).toBeNull();
  expect(verifyState([v, org, user, String(Number(exp) + 86400), sig].join('.'), now)).toBeNull();
  expect(verifyState([v, org, user, exp, sig.replace(/^./, (c) => (c === '0' ? '1' : '0'))].join('.'), now)).toBeNull();
});

test('the old per-org state and junk are refused', () => {
  for (const s of ['org_A.0123456789abcdef01234567', '', 'v2', 'v2.org_A..1800000900.x', 'v2.org_A.usr.notanumber.x', 'v1.a.b.1.c']) {
    expect(verifyState(s, now)).toBeNull();
  }
});

test("only the starting user's own browser, in that org, may finish the install", () => {
  const st = { orgId: 'org_A', userId: 'usr_alice' };
  expect(checkConnectCaller(st, { userId: 'usr_alice', orgId: 'org_A' })).toBeNull();
  // The phished victim: not signed in to Platinum at all, or signed in as themselves.
  expect(checkConnectCaller(st, null)).toContain('Sign in');
  expect(checkConnectCaller(st, { userId: 'usr_victim', orgId: 'org_V' })).toContain('different Platinum user');
  // The right person with another org active.
  expect(checkConnectCaller(st, { userId: 'usr_alice', orgId: 'org_B' })).toContain('Switch back');
  // An API key with no user never matches.
  expect(checkConnectCaller(st, { userId: undefined, orgId: 'org_A' })).toContain('Sign in');
});
