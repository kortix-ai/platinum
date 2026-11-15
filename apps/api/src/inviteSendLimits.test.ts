// Invitation EMAIL budgets (invites.ts INVITE_SEND_LIMITS). The pending cap
// bounds what is outstanding; a revoke deletes the row, so invite -> revoke ->
// re-invite used to mail any address without limit.
import { test, expect, describe, beforeEach } from 'bun:test';
import { takeInviteSend, INVITE_SEND_LIMITS } from './invites';
import { __resetBucketsForTest } from './rateLimit';

beforeEach(() => __resetBucketsForTest());

const T0 = 1_900_000_000_000;
const DAY = 86_400_000;

describe('per recipient mailbox', () => {
  test('one org mails one person 3 times a day, then waits', () => {
    for (let i = 0; i < INVITE_SEND_LIMITS.orgMailbox.burst; i++) {
      expect(takeInviteSend('org_a', 'usr_a', 'victim@example.com', T0).ok).toBe(true);
    }
    const r = takeInviteSend('org_a', 'usr_a', 'victim@example.com', T0);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.retryAfterS).toBeGreaterThan(60 * 60);
    // one token back after a third of a day
    expect(takeInviteSend('org_a', 'usr_a', 'victim@example.com', T0 + DAY / 3 + 1000).ok).toBe(true);
  });

  test('the whole platform mails one person 10 times a day, however many orgs ask', () => {
    for (let i = 0; i < INVITE_SEND_LIMITS.mailbox.burst; i++) {
      expect(takeInviteSend(`org_${i}`, `usr_${i}`, 'bombed@example.com', T0).ok).toBe(true);
    }
    expect(takeInviteSend('org_x', 'usr_x', 'bombed@example.com', T0).ok).toBe(false);
  });

  test('a +tag or a gmail dot is the same mailbox', () => {
    for (const e of ['ab@gmail.com', 'a.b@gmail.com', 'ab+1@gmail.com']) {
      expect(takeInviteSend('org_g', 'usr_g', e, T0).ok).toBe(true);
    }
    expect(takeInviteSend('org_g', 'usr_g', 'a.b+2@googlemail.com', T0).ok).toBe(false);
  });

  test('another person is untouched', () => {
    for (let i = 0; i < 3; i++) takeInviteSend('org_b', 'usr_b', 'one@example.com', T0);
    expect(takeInviteSend('org_b', 'usr_b', 'two@example.com', T0).ok).toBe(true);
  });
});

describe('per org and per inviter', () => {
  test('an onboarding wave of 100 distinct people goes through at once', () => {
    for (let i = 0; i < INVITE_SEND_LIMITS.org.burst; i++) {
      expect(takeInviteSend('org_wave', 'usr_wave', `p${i}@example.com`, T0).ok).toBe(true);
    }
    expect(takeInviteSend('org_wave', 'usr_wave', 'p100@example.com', T0).ok).toBe(false);
  });

  test('re-creating orgs does not reset the inviter', () => {
    let sent = 0;
    for (let org = 0; org < 4; org++) {
      for (let i = 0; i < INVITE_SEND_LIMITS.org.burst; i++) {
        if (takeInviteSend(`org_r${org}`, 'usr_recycler', `r${org}_${i}@example.com`, T0).ok) sent++;
      }
    }
    expect(sent).toBe(INVITE_SEND_LIMITS.inviter.burst);
  });
});

test('createInvite takes the budget inside the locked transaction, after dedup and before the insert; only the admin path skips it', async () => {
  const src = await Bun.file(new URL('./invites.ts', import.meta.url)).text();
  const tx = src.slice(src.indexOf('dbGlobal.transaction('));
  const dedup = tx.indexOf("kind: 'dupe'");
  const take = tx.indexOf('takeInviteSend(');
  const insert = tx.indexOf('tx.insert(bauthInvitation)');
  expect(dedup).toBeGreaterThan(0);
  expect(take).toBeGreaterThan(dedup);
  expect(insert).toBeGreaterThan(take);
  const admin = await Bun.file(new URL('./api/admin.ts', import.meta.url)).text();
  const auth = await Bun.file(new URL('./api/auth.ts', import.meta.url)).text();
  expect(admin).toContain('bypassSendLimits: true');
  expect(auth).not.toContain('bypassSendLimits');
});
