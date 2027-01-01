// The printed-code claim, against a REAL Postgres (both migration lanes: the
// one-per-person uniques live in migrations/2026-11-05-promo-claim-indexes.sql).
//
//   - a person redeems: a verified mailbox, refused before the code is read
//   - one per person: per user, per org, per folded mailbox, and across a
//     claim group (the roll-up and flyer codes are one $100, not two)
//   - a public code may say why (already_claimed, ended); a private one stays
//     uniform (promotion_unavailable)
//   - the claim page's status read answers "claimed" exactly when redeem would
//     refuse, so a second visit never shows a button that can only fail
//   - the credit expires: the sweep takes back exactly what is unspent, never
//     the org's cash, and a replay moves nothing
//   - a promo org is still a free org: no cash on the ledger, no inference
//
// Every row this file makes is removed in afterAll, in FK order.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { ulid } from 'ulid';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';
import {
  redeemPromotion, publicPromotionPreview, promoGuardsReady, promotionClaimStatus,
  PromotionUnavailableError, PromotionRefusedError,
} from './promotions';
import { expireRedemption, expireDuePromotions, warnExpiringPromotions } from './promotionExpiry';
import { useCredits, applyCreditAdjustment } from './credits';
import { inferencePaidFor, _resetInferencePaidCache } from './inferencePaid';
import { K, setConfig, resetConfig } from './config';

let pg: ReturnType<typeof postgres> | null = null;
const ORGS: string[] = [];
const USERS: string[] = [];
const PROMOS: string[] = [];
const HOUR = 3_600_000;
const USD = 1_000_000;
const run = `${process.pid}${Date.now().toString(36)}`.toUpperCase();
let seq = 0;
const code = (l: string) => `PC${l}${run}${seq++}`;
const group = (l: string) => `test-${l}-${run}-${seq++}`.toLowerCase();

async function org(): Promise<string> { const id = await makeOrg(pg!); ORGS.push(id); return id; }
async function user(email: string, verified = true): Promise<string> {
  const id = `usr_test_${ulid()}`;
  USERS.push(id);
  await pg!`INSERT INTO bauth_user (id, email, email_verified, name, created_at, updated_at)
            VALUES (${id}, ${email}, ${verified}, 'claim test', now(), now())`;
  return id;
}
const mail = (local: string, domain = 'example.test') => `${local}.${run.toLowerCase()}${seq++}@${domain}`;

async function promo(o: { code: string; usd?: number; ttlS?: number | null; group?: string | null; isPublic?: boolean; endsAt?: Date }): Promise<string> {
  const id = `promo_test_${ulid()}`;
  PROMOS.push(id);
  await pg!`INSERT INTO billing_promotions
      (id, name, code_normalized, credit_micros, starts_at, ends_at, max_redemptions, redemption_count,
       enabled, created_at, updated_at, credit_ttl_seconds, claim_group, is_public)
    VALUES (${id}, 'claim test', ${o.code.toUpperCase()}, ${Math.round((o.usd ?? 100) * USD)},
            ${new Date(Date.now() - HOUR)}, ${o.endsAt ?? new Date(Date.now() + HOUR)}, 100, 0,
            true, now(), now(), ${o.ttlS ?? null}, ${o.group ?? null}, ${o.isPublic ?? false})`;
  return id;
}
const balance = async (orgId: string) =>
  Number((await pg!`SELECT balance_micros FROM credit_accounts WHERE org_id = ${orgId}`)[0]?.balance_micros ?? 0);
const refusal = async (p: Promise<unknown>) => {
  try { await p; return 'ok'; } catch (e: any) {
    if (e instanceof PromotionRefusedError) return e.code;
    if (e instanceof PromotionUnavailableError) return 'unavailable';
    throw e;
  }
};

beforeAll(async () => { if (DB_READY) pg = intPg(4); });
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM billing_promotion_redemptions WHERE promotion_id = ANY(${PROMOS})`;
  await pg`DELETE FROM billing_promotions WHERE id = ANY(${PROMOS})`;
  for (const o of ORGS) await cleanupOrg(pg, o);
  await pg`DELETE FROM bauth_user WHERE id = ANY(${USERS})`;
  await pg.end();
});

dbTest('the one-per-person unique indexes are in place (redeem refuses without them)', async () => {
  expect(await promoGuardsReady()).toBe(true);
});

dbTest('an unverified mailbox is refused before the code is even read, and nothing moves', async () => {
  const o = await org(); const u = await user(mail('unv'), false);
  const c = code('U'); await promo({ code: c, isPublic: true });
  expect(await refusal(redeemPromotion({ code: c, orgId: o, actorUserId: u }))).toBe('email_unverified');
  // Same answer for a code that does not exist: the refusal says nothing about codes.
  expect(await refusal(redeemPromotion({ code: code('NOPE'), orgId: o, actorUserId: u }))).toBe('email_unverified');
  expect(await balance(o)).toBe(0);
});

dbTest('a verified person claims a public code once: $100, expiring after its lifetime', async () => {
  const o = await org(); const u = await user(mail('ok'));
  const c = code('OK'); await promo({ code: c, ttlS: 7 * 86_400, isPublic: true });
  const t0 = Date.now();
  const r = await redeemPromotion({ code: c.toLowerCase(), orgId: o, actorUserId: u });
  expect(r.creditMicros).toBe(100 * USD);
  expect(await balance(o)).toBe(100 * USD);
  expect(r.expiresAt).not.toBeNull();
  const life = r.expiresAt!.getTime() - t0;
  expect(life).toBeGreaterThan(7 * 86_400_000 - 60_000);
  expect(life).toBeLessThan(7 * 86_400_000 + 60_000);
  // The same person again, same org: a public code may say why.
  expect(await refusal(redeemPromotion({ code: c, orgId: o, actorUserId: u }))).toBe('already_claimed');
  // The same person from a second org they own: still one.
  const o2 = await org();
  expect(await refusal(redeemPromotion({ code: c, orgId: o2, actorUserId: u }))).toBe('already_claimed');
  expect(await balance(o2)).toBe(0);
});

dbTest('a second account on the same inbox is the same person (Gmail dots and +tags fold)', async () => {
  const local = `pt${run.toLowerCase()}${seq++}`;
  const a = await user(`${local}@gmail.com`);
  const b = await user(`${local.slice(0, 2)}.${local.slice(2)}+promo@googlemail.com`);
  const c = code('MB'); await promo({ code: c, isPublic: true });
  const oa = await org(); const ob = await org();
  expect(await refusal(redeemPromotion({ code: c, orgId: oa, actorUserId: a }))).toBe('ok');
  expect(await refusal(redeemPromotion({ code: c, orgId: ob, actorUserId: b }))).toBe('already_claimed');
  expect(await balance(ob)).toBe(0);
});

dbTest('codes in one claim group are one offer: the roll-up code and the flyer code give one $100', async () => {
  const g = group('kit');
  const roll = code('RL'); const fly = code('FL');
  await promo({ code: roll, group: g, isPublic: true }); await promo({ code: fly, group: g, isPublic: true });
  const o = await org(); const u = await user(mail('grp'));
  expect(await refusal(redeemPromotion({ code: roll, orgId: o, actorUserId: u }))).toBe('ok');
  expect(await refusal(redeemPromotion({ code: fly, orgId: o, actorUserId: u }))).toBe('already_claimed');
  // A different person in a different org can take the other code.
  const o2 = await org(); const u2 = await user(mail('grp2'));
  expect(await refusal(redeemPromotion({ code: fly, orgId: o2, actorUserId: u2 }))).toBe('ok');
  // ...but a different person in the SAME org cannot: the org is one in the group.
  const u3 = await user(mail('grp3'));
  expect(await refusal(redeemPromotion({ code: roll, orgId: o, actorUserId: u3 }))).toBe('already_claimed');
  expect(await balance(o)).toBe(100 * USD);
});

dbTest('a private code keeps the uniform answer; an ended public code says it ended', async () => {
  const o = await org(); const u = await user(mail('priv'));
  const priv = code('PV'); await promo({ code: priv });
  await redeemPromotion({ code: priv, orgId: o, actorUserId: u });
  expect(await refusal(redeemPromotion({ code: priv, orgId: o, actorUserId: u }))).toBe('unavailable');
  const ended = code('END'); await promo({ code: ended, isPublic: true, endsAt: new Date(Date.now() - 60_000) });
  // ends_at before starts_at is fine for the fixture: status reads ends_at first.
  expect(await refusal(redeemPromotion({ code: ended, orgId: o, actorUserId: u }))).toBe('ended');
});

dbTest('the public preview answers only for a public code, and never names the campaign or its cap', async () => {
  const pub = code('PP'); await promo({ code: pub, usd: 100, ttlS: 7 * 86_400, isPublic: true });
  const priv = code('PQ'); await promo({ code: priv });
  const p = await publicPromotionPreview(pub.toLowerCase());
  expect(p).toEqual(expect.objectContaining({ code: pub, credit_usd: 100, credit_ttl_seconds: 604_800, status: 'active' }));
  expect(Object.keys(p!).sort()).toEqual(['code', 'credit_ttl_seconds', 'credit_usd', 'ends_at', 'starts_at', 'status']);
  expect(await publicPromotionPreview(priv)).toBeNull();
  expect(await publicPromotionPreview(code('NONE'))).toBeNull();
});

dbTest('claim status says "claimed" exactly when redeem would refuse: this link, the group, another workspace, the same inbox', async () => {
  const g = group('st');
  const roll = code('SR'); const fly = code('SF');
  await promo({ code: roll, group: g, ttlS: 7 * 86_400, isPublic: true }); await promo({ code: fly, group: g, isPublic: true });
  const local = `st${run.toLowerCase()}${seq++}`;
  const a = await user(`${local}@gmail.com`);
  const o = await org();
  const status = (c: string, orgId: string, userId: string | null) => promotionClaimStatus({ code: c, orgId, userId });

  // Nobody has claimed yet: the page may draw the button.
  expect(await status(roll, o, a)).toEqual({ claimed: false, on_this_org: false, expires_at: null, expired: false });
  const r = await redeemPromotion({ code: roll, orgId: o, actorUserId: a });
  // Back on the same link (lower case, as printed), same workspace: claimed here, with its expiry.
  expect(await status(roll.toLowerCase(), o, a))
    .toEqual({ claimed: true, on_this_org: true, expires_at: r.expiresAt!.toISOString(), expired: false });
  // The other printed link of the same offer.
  expect(await status(fly, o, a)).toMatchObject({ claimed: true, on_this_org: true });
  // The same person in a second workspace: claimed, but not on this one.
  const o2 = await org();
  expect(await status(fly, o2, a)).toMatchObject({ claimed: true, on_this_org: false });
  expect(await refusal(redeemPromotion({ code: fly, orgId: o2, actorUserId: a }))).toBe('already_claimed');
  // A second account on the same inbox (Gmail dots and +tags fold), in its own workspace.
  const b = await user(`${local.slice(0, 2)}.${local.slice(2)}+promo@googlemail.com`);
  const o3 = await org();
  expect(await status(roll, o3, b)).toMatchObject({ claimed: true, on_this_org: false });
  expect(await refusal(redeemPromotion({ code: roll, orgId: o3, actorUserId: b }))).toBe('already_claimed');
  // Another person in the workspace that claimed: the workspace is one in the group.
  const c2 = await user(mail('st2'));
  expect(await status(roll, o, c2)).toMatchObject({ claimed: true, on_this_org: true });
  // An org key with no person behind it: the workspace alone decides.
  expect((await status(roll, o, null))?.claimed).toBe(true);
  // A different person in a fresh workspace has not claimed, and redeem agrees.
  const o4 = await org();
  expect(await status(fly, o4, c2)).toEqual({ claimed: false, on_this_org: false, expires_at: null, expired: false });
  expect((await status(fly, o4, null))?.claimed).toBe(false);
  expect(await refusal(redeemPromotion({ code: fly, orgId: o4, actorUserId: c2 }))).toBe('ok');
  // Expired credit still counts: the uniques ignore expiry, so a second claim is still refused.
  await pg!`UPDATE billing_promotion_redemptions SET expired_at = now() WHERE org_id = ${o} AND claim_group = ${g}`;
  expect(await status(roll, o, a)).toMatchObject({ claimed: true, on_this_org: true, expired: true });
});

dbTest('claim status for a public code with no claim group: only that code counts, never another ungrouped one', async () => {
  const one = code('SN1'); const two = code('SN2');
  await promo({ code: one, isPublic: true }); await promo({ code: two, isPublic: true });
  const o = await org(); const u = await user(mail('stn'));
  await redeemPromotion({ code: one, orgId: o, actorUserId: u });
  expect(await promotionClaimStatus({ code: one, orgId: o, userId: u })).toMatchObject({ claimed: true, on_this_org: true });
  // A NULL claim_group must not join every other ungrouped redemption.
  expect(await promotionClaimStatus({ code: two, orgId: o, userId: u }))
    .toEqual({ claimed: false, on_this_org: false, expires_at: null, expired: false });
  expect(await refusal(redeemPromotion({ code: two, orgId: o, actorUserId: u }))).toBe('ok');
});

dbTest('claim status is null for a private or unknown code (the route 404s, as the preview does)', async () => {
  const o = await org(); const u = await user(mail('stp'));
  const priv = code('SP'); await promo({ code: priv });
  await redeemPromotion({ code: priv, orgId: o, actorUserId: u });
  expect(await promotionClaimStatus({ code: priv, orgId: o, userId: u })).toBeNull();
  expect(await promotionClaimStatus({ code: code('SNONE'), orgId: o, userId: u })).toBeNull();
  expect(await promotionClaimStatus({ code: 'a', orgId: o, userId: u })).toBeNull();
});

dbTest('the day-before mail goes out once, and only for long-lived credit with money left', async () => {
  const c = code('WN'); await promo({ code: c, ttlS: 7 * 86_400, isPublic: true });
  const claim = async (label: string) => {
    const o = await org(); await redeemPromotion({ code: c, orgId: o, actorUserId: await user(mail(label)) });
    return o;
  };
  const warnedAt = async (o: string) =>
    (await pg!`SELECT expiry_warned_at FROM billing_promotion_redemptions WHERE org_id = ${o}`)[0]?.expiry_warned_at ?? null;
  const set = (o: string, redeemedDaysAgo: number, endsInHours: number) => pg!`
    UPDATE billing_promotion_redemptions
       SET redeemed_at = now() - ${redeemedDaysAgo} * interval '1 day', expires_at = now() + ${endsInHours} * interval '1 hour'
     WHERE org_id = ${o}`;

  const due = await claim('wdue');       await set(due, 6, 12);
  const spent = await claim('wspent');   await set(spent, 6, 12);
  await useCredits({ orgId: spent, amountMicros: 100 * USD, idempotencyKey: `test-usage:${spent}:1` });
  const notYet = await claim('wlater');  await set(notYet, 3, 72);
  const short = await claim('wshort');   await set(short, 1, 12);
  const over = await claim('wover');     await set(over, 7, -1);

  const first = await warnExpiringPromotions({ limit: 200 });
  expect(first.warned).toBe(1);
  expect(await warnedAt(due)).not.toBeNull();
  expect(await warnedAt(spent)).not.toBeNull();   // claimed, so it is never looked at again, and no mail: nothing is left
  expect(await warnedAt(notYet)).toBeNull();
  expect(await warnedAt(short)).toBeNull();
  expect(await warnedAt(over)).toBeNull();

  expect((await warnExpiringPromotions({ limit: 200 })).warned).toBe(0);
  await pg!`UPDATE billing_promotion_redemptions SET expires_at = now() + interval '1 hour' WHERE org_id = ${notYet}`;
  expect((await warnExpiringPromotions({ limit: 200 })).warned).toBe(1);
});

dbTest('expiry takes back exactly the unspent promo, never cash, and only once', async () => {
  // Org A: promo only, spends $12.34 of it.
  const a = await org(); const ua = await user(mail('expa'));
  const c = code('EX'); await promo({ code: c, ttlS: 60, isPublic: true });
  const ra = await redeemPromotion({ code: c, orgId: a, actorUserId: ua });
  await useCredits({ orgId: a, amountMicros: 12_340_000, idempotencyKey: `test-usage:${a}:1` });
  // Org B: paid $20 cash, then the promo, spends $5: the take-back is $95, the $20 stays.
  const b = await org(); const ub = await user(mail('expb'));
  await applyCreditAdjustment({ orgId: b, amountMicros: 20 * USD, type: 'purchase', idempotencyKey: `test-cash:${b}`, cashDeltaCents: 2000 });
  await redeemPromotion({ code: c, orgId: b, actorUserId: ub });
  await useCredits({ orgId: b, amountMicros: 5 * USD, idempotencyKey: `test-usage:${b}:1` });
  // Org C: spent more than the promo: nothing is left to take.
  const cc = await org(); const uc = await user(mail('expc'));
  await applyCreditAdjustment({ orgId: cc, amountMicros: 50 * USD, type: 'purchase', idempotencyKey: `test-cash:${cc}`, cashDeltaCents: 5000 });
  await redeemPromotion({ code: c, orgId: cc, actorUserId: uc });
  await useCredits({ orgId: cc, amountMicros: 130 * USD, idempotencyKey: `test-usage:${cc}:1` });

  // Not yet due: nothing happens.
  const [rowA] = await pg!`SELECT id FROM billing_promotion_redemptions WHERE org_id = ${a}`;
  expect(await expireRedemption(rowA.id)).toBeNull();
  expect(ra.expiresAt).not.toBeNull();

  await pg!`UPDATE billing_promotion_redemptions SET expires_at = now() - interval '1 hour'
             WHERE promotion_id = (SELECT id FROM billing_promotions WHERE code_normalized = ${c})`;
  const pass = await expireDuePromotions({ graceMs: 0, limit: 50 });
  expect(pass.expired).toBeGreaterThanOrEqual(3);

  expect(await balance(a)).toBe(0);                    // 100 - 12.34 spent - 87.66 taken
  expect(await balance(b)).toBe(20 * USD);             // the cash survives
  expect(await balance(cc)).toBe(20 * USD);            // 50 cash + 100 promo - 130 spent; the promo is gone, nothing taken
  const took = async (o: string) => Number((await pg!`SELECT expired_micros FROM billing_promotion_redemptions WHERE org_id = ${o}`)[0].expired_micros);
  expect(await took(a)).toBe(87_660_000);
  expect(await took(b)).toBe(95 * USD);
  expect(await took(cc)).toBe(0);

  // A replay: nothing more moves.
  const again = await expireDuePromotions({ graceMs: 0, limit: 50 });
  expect(again.tookBackMicros).toBe(0);
  expect(await balance(a)).toBe(0);
  expect(await balance(b)).toBe(20 * USD);
}, 30_000);

dbTest('a promo org is still a free org: no cash on the ledger, so no inference', async () => {
  _resetInferencePaidCache();
  const o = await org(); const u = await user(mail('free'));
  const c = code('FR'); await promo({ code: c, isPublic: true });
  await redeemPromotion({ code: c, orgId: o, actorUserId: u });
  const [cash] = await pg!`SELECT COALESCE(SUM(cash_delta_cents), 0)::int AS c,
                                  bool_and(cash_delta_cents IS NULL) FILTER (WHERE type = 'promotion') AS promo_null
                             FROM credit_ledger WHERE org_id = ${o}`;
  expect(cash.c).toBe(0);
  expect(cash.promo_null).toBe(true);
  expect(await inferencePaidFor(o)).toBe(false);

  // Paying any real money makes it a paid org.
  _resetInferencePaidCache();
  const paid = await org();
  await applyCreditAdjustment({ orgId: paid, amountMicros: 5 * USD, type: 'purchase', idempotencyKey: `test-cash:${paid}`, cashDeltaCents: 500 });
  expect(await inferencePaidFor(paid)).toBe(true);
  // Internal orgs pass without paying.
  const internal = await makeOrg(pg!, { internal: true }); ORGS.push(internal);
  expect(await inferencePaidFor(internal)).toBe(true);
});

dbTest('a verified throwaway inbox is refused before the code is read, and nothing moves', async () => {
  const o = await org(); const u = await user(mail('dsp', 'yopmail.com'));
  const c = code('DS'); await promo({ code: c, isPublic: true });
  expect(await refusal(redeemPromotion({ code: c, orgId: o, actorUserId: u }))).toBe('email_not_eligible');
  expect(await refusal(redeemPromotion({ code: code('DSNONE'), orgId: o, actorUserId: u }))).toBe('email_not_eligible');
  expect(await balance(o)).toBe(0);
});

dbTest('the velocity breaker stops a group past its hourly limit, across its codes; a private code stays uniform', async () => {
  await setConfig(K.PROMO_MAX_CLAIMS_PER_HOUR, 2, 'promo.claim');
  try {
    const g = group('fast'); const a = code('VA'); const b = code('VB');
    await promo({ code: a, group: g, isPublic: true }); await promo({ code: b, group: g, isPublic: true });
    const claim = async (c: string) => refusal(redeemPromotion({ code: c, orgId: await org(), actorUserId: await user(mail('vel')) }));
    expect(await claim(a)).toBe('ok');
    expect(await claim(b)).toBe('ok');
    expect(await claim(a)).toBe('busy');
    expect(await claim(b)).toBe('busy');
    // An hour later the window has moved on.
    await pg!`UPDATE billing_promotion_redemptions SET redeemed_at = now() - interval '61 minutes' WHERE claim_group = ${g}`;
    expect(await claim(a)).toBe('ok');

    const priv = code('VP'); await promo({ code: priv });
    expect(await refusal(redeemPromotion({ code: priv, orgId: await org(), actorUserId: await user(mail('vp')) }))).toBe('ok');
    expect(await refusal(redeemPromotion({ code: priv, orgId: await org(), actorUserId: await user(mail('vq')) }))).toBe('ok');
    expect(await refusal(redeemPromotion({ code: priv, orgId: await org(), actorUserId: await user(mail('vr')) }))).toBe('unavailable');
  } finally {
    await resetConfig(K.PROMO_MAX_CLAIMS_PER_HOUR, 'promo.claim').catch(() => {});
  }
}, 30_000);
