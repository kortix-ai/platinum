// The referral program's pure parts: codes, the cookie, mailbox folding,
// masking, the money math (rate, window, cap, refunds, rounding), the state
// machines and the payout refusals. No database. The integration suite
// (referrals.int.test.ts) drives the same functions through real rows.
//
// Run: `bun test src/referrals.test.ts`
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CODE_ALPHABET, CODE_LENGTH, CODE_RE, EARNING_MOVES, PAYOUT_MOVES,
  adjustmentMicros, canMoveEarning, canMovePayout, capHeadroomMicros, cappedCommission, commissionMicros,
  generateReferralCode, inWindow, maskEmail, normalizeReferralCode, payoutRefusal, rateBp, referredStatus,
  refFromCookieHeader, reviewHash, sameMailbox, usdToMicros, windowEndsAt,
} from './referrals';
import { K, REGISTRY } from './config';

describe('codes', () => {
  test('a code is 8 characters from the unambiguous alphabet (no 0, 1, i, l, o)', () => {
    expect(CODE_ALPHABET).toHaveLength(31);
    for (const ch of '01ilo') expect(CODE_ALPHABET.includes(ch)).toBe(false);
    for (let i = 0; i < 500; i++) {
      const c = generateReferralCode();
      expect(c).toHaveLength(CODE_LENGTH);
      expect(c).toMatch(/^[23456789abcdefghjkmnpqrstuvwxyz]{8}$/);
      expect(CODE_RE.test(c)).toBe(true);
    }
  });

  test('draws are uniform: bytes at or over 248 are discarded, not folded onto the first characters', () => {
    // 248..255 would map to 0..7 under a plain modulo and make '2'-'9' likelier.
    const seq = [248, 249, 250, 255, 0, 30, 31, 247, 62, 93, 124, 155];
    let i = 0;
    const fake = (n: number) => Uint8Array.from({ length: n }, () => seq[i++ % seq.length]);
    expect(generateReferralCode(fake)).toBe(
      [0, 30, 31, 247, 62, 93, 124, 155].map((b) => CODE_ALPHABET[b % 31]).join(''));
  });

  test('8 characters of 31 is about 8.5e11 codes: enumeration is not a way to find referred users', () => {
    expect(31 ** CODE_LENGTH).toBeGreaterThan(8e11);
    // 20,000 draws from 31^8 expect n^2/2N ~ 0.00024 duplicates (the birthday bound), so
    // demanding zero failed about 1 run in 4,250: PR #3723's api-unit, 2026-11-23, got 19,999.
    // A sound generator passes 'at most 2' except about once in 10^12 runs; a generator with
    // even 30 bits of entropy (10^9 codes) expects ~200 duplicates here and still fails.
    const seen = new Set(Array.from({ length: 20_000 }, () => generateReferralCode()));
    expect(20_000 - seen.size).toBeLessThanOrEqual(2);
  });

  test('normalization: case-insensitive, trimmed, 6-16 of [a-z0-9]; anything else is not a code', () => {
    expect(normalizeReferralCode('AbCd2345')).toBe('abcd2345');
    expect(normalizeReferralCode('  abcd2345 ')).toBe('abcd2345');
    expect(normalizeReferralCode('abc234')).toBe('abc234');
    expect(normalizeReferralCode('a'.repeat(16))).toBe('a'.repeat(16));
    for (const bad of ['abc23', 'a'.repeat(17), 'abcd-234', 'abcd 234', 'abçd2345', '', null, undefined, 12345678, {}]) {
      expect(normalizeReferralCode(bad as any)).toBeNull();
    }
  });

  test('the cookie: pt_ref among other cookies, url-decoded, shape-checked; a lookalike name is not it', () => {
    expect(refFromCookieHeader('a=1; pt_ref=ABCD2345; b=2')).toBe('abcd2345');
    expect(refFromCookieHeader('pt_ref=abcd%32345')).toBe('abcd2345');
    expect(refFromCookieHeader('pt_ref_hit=abcd2345; xpt_ref=abcd2345')).toBeNull();
    expect(refFromCookieHeader('pt_ref=<script>')).toBeNull();
    expect(refFromCookieHeader('pt_ref=%E0%A4%A')).toBeNull();
    expect(refFromCookieHeader('')).toBeNull();
    expect(refFromCookieHeader(null)).toBeNull();
  });

  test('two pt_ref cookies that disagree name nobody: a preview cannot outrank the real one with a narrower Path', () => {
    // pt_ref is Domain=.platinum.dev, so any *.sbx.platinum.dev preview can set
    // its own pt_ref for platinum.dev (Path=/api/auth sorts first). The browser
    // then sends both, and the first one used to win.
    expect(refFromCookieHeader('pt_ref=aaaaaaaa; pt_ref=bbbbbbbb')).toBeNull();
    expect(refFromCookieHeader('pt_ref=attacker1; theme=dark; pt_ref=abcd2345')).toBeNull();
    // A malformed copy beside a good one is a disagreement too.
    expect(refFromCookieHeader('pt_ref=<script>; pt_ref=abcd2345')).toBeNull();
    expect(refFromCookieHeader('pt_ref=abcd2345; pt_ref=')).toBeNull();
    // Copies that name the same code are that code (case and encoding aside).
    expect(refFromCookieHeader('pt_ref=abcd2345; pt_ref=ABCD2345')).toBe('abcd2345');
    expect(refFromCookieHeader('pt_ref=abcd2345; pt_ref=abcd%32345')).toBe('abcd2345');
  });
});

describe('self-referral by mailbox', () => {
  test('Gmail dots, +tags and googlemail.com are one mailbox; other domains keep their dots', () => {
    expect(sameMailbox('Jane.Doe@gmail.com', 'janedoe+ref@googlemail.com')).toBe(true);
    expect(sameMailbox('jane+a@example.com', 'jane+b@example.com')).toBe(true);
    expect(sameMailbox('jane.doe@example.com', 'janedoe@example.com')).toBe(false);
    expect(sameMailbox('jane@example.com', 'jane@example.org')).toBe(false);
    expect(sameMailbox('jane@example.com', null)).toBe(false);
    expect(sameMailbox('not-an-address', 'not-an-address')).toBe(false);
  });
});

describe('masking', () => {
  test('a referrer sees the first letter, the domain initial and the top-level domain only', () => {
    expect(maskEmail('alice@gmail.com')).toBe('a•••@g•••.com');
    expect(maskEmail('Bob.Smith@Mail.Example.co.uk')).toBe('b•••@m•••.uk');
    expect(maskEmail('x@localhost')).toBe('x•••@l•••');
    for (const bad of ['', 'nobody', '@gmail.com', 'alice@', null, undefined]) expect(maskEmail(bad as any)).toBe('•••');
    // nothing of the local part past its first letter survives
    expect(maskEmail('secretname@corp.io')).not.toContain('ecret');
  });
});

describe('commission math', () => {
  test('10% is 1000 bp, and a commission is cents × bp micro-dollars exactly', () => {
    expect(rateBp(10)).toBe(1000);
    expect(rateBp(12.5)).toBe(1250);
    expect(rateBp(-1)).toBe(0);
    expect(rateBp(1000)).toBe(10_000);
    expect(rateBp(NaN)).toBe(0);
    expect(commissionMicros(10_000, 1000)).toBe(10_000_000);   // $100 at 10% = $10
    expect(commissionMicros(1, 1000)).toBe(1000);              // 1 cent at 10% = $0.001: no rounding
    expect(commissionMicros(999, 1250)).toBe(1_248_750);       // $9.99 at 12.5% = $1.24875
    expect(commissionMicros(-500, 1000)).toBe(0);
    expect(() => commissionMicros(10.5, 1000)).toThrow();
  });

  test('the cap is per referred account, net of what was already earned', () => {
    const cap = usdToMicros(500);
    expect(cap).toBe(500_000_000);
    expect(capHeadroomMicros(cap, 495_000_000)).toBe(5_000_000);
    expect(cappedCommission(10_000_000, cap, 495_000_000)).toEqual({ amount: 5_000_000, capped: true });
    expect(cappedCommission(10_000_000, cap, 500_000_000)).toEqual({ amount: 0, capped: true });
    expect(cappedCommission(10_000_000, cap, 0)).toEqual({ amount: 10_000_000, capped: false });
    // a refund that took the net back down frees headroom again
    expect(cappedCommission(10_000_000, cap, 492_000_000)).toEqual({ amount: 8_000_000, capped: true });
  });

  test('the window is calendar months in UTC, the end exclusive, the day clamped to the month', () => {
    const signup = new Date('2026-01-31T10:00:00Z');
    expect(windowEndsAt(signup, 1).toISOString()).toBe('2026-02-28T10:00:00.000Z');
    expect(windowEndsAt(new Date('2027-01-31T10:00:00Z'), 13).toISOString()).toBe('2028-02-29T10:00:00.000Z');
    expect(windowEndsAt(signup, 12).toISOString()).toBe('2027-01-31T10:00:00.000Z');
    expect(inWindow(new Date('2027-01-31T09:59:59Z'), signup, 12)).toBe(true);
    expect(inWindow(new Date('2027-01-31T10:00:00Z'), signup, 12)).toBe(false);
    expect(inWindow(new Date('2026-01-31T09:00:00Z'), signup, 12)).toBe(false);   // before signup
    expect(inWindow(new Date('2026-03-01T00:00:00Z'), signup, 0)).toBe(false);    // 0 months: nothing earns
  });

  test('a full refund reverses exactly the commission; any split of it does too, never a µ$ more', () => {
    const p = 10_000, c = 1_000_000;   // $100 paid, $1 earned
    expect(adjustmentMicros({ paymentCents: p, commissionMicros: c, cumBeforeCents: 0, deltaCents: -10_000 })).toBe(-1_000_000);
    // three uneven partial refunds
    let cum = 0, total = 0;
    for (const d of [-3333, -3333, -3334]) {
      total += adjustmentMicros({ paymentCents: p, commissionMicros: c, cumBeforeCents: cum, deltaCents: d });
      cum += d;
    }
    expect(total).toBe(-1_000_000);
    // an awkward commission (capped to 333_333 µ$) on 7 equal refunds
    cum = 0; total = 0;
    for (let i = 0; i < 7; i++) {
      total += adjustmentMicros({ paymentCents: 7000, commissionMicros: 333_333, cumBeforeCents: cum, deltaCents: -1000 });
      cum -= 1000;
    }
    expect(total).toBe(-333_333);
  });

  test('a refund is clamped to the payment, a won dispute puts the reversal back, nothing reverses a zero commission', () => {
    const base = { paymentCents: 10_000, commissionMicros: 1_000_000 };
    expect(adjustmentMicros({ ...base, cumBeforeCents: 0, deltaCents: -50_000 })).toBe(-1_000_000);   // over-refund
    expect(adjustmentMicros({ ...base, cumBeforeCents: -10_000, deltaCents: -100 })).toBe(0);          // already fully refunded
    expect(adjustmentMicros({ ...base, cumBeforeCents: -10_000, deltaCents: 10_000 })).toBe(1_000_000); // chargeback reversed
    expect(adjustmentMicros({ ...base, cumBeforeCents: -5_000, deltaCents: 5_000 })).toBe(500_000);    // half-refund failed
    expect(adjustmentMicros({ ...base, cumBeforeCents: 0, deltaCents: 100 })).toBe(0);                 // nothing to put back
    expect(adjustmentMicros({ paymentCents: 10_000, commissionMicros: 0, cumBeforeCents: 0, deltaCents: -10_000 })).toBe(0);
    // a large payment does not lose precision (cents × µ$ passes 2^53)
    expect(adjustmentMicros({ paymentCents: 900_000_000, commissionMicros: 500_000_000, cumBeforeCents: 0, deltaCents: -450_000_000 })).toBe(-250_000_000);
  });
});

describe('state machines', () => {
  test('earnings move pending → available → in_payout → paid, or back to available on a rejection; terminal states stay', () => {
    expect(canMoveEarning('pending', 'available')).toBe(true);
    expect(canMoveEarning('available', 'in_payout')).toBe(true);
    expect(canMoveEarning('available', 'paid')).toBe(true);     // credits
    expect(canMoveEarning('in_payout', 'paid')).toBe(true);
    expect(canMoveEarning('in_payout', 'available')).toBe(true);
    expect(canMoveEarning('pending', 'paid')).toBe(false);      // a hold cannot be paid
    expect(canMoveEarning('pending', 'in_payout')).toBe(false);
    for (const t of ['paid', 'rejected_self', 'void'] as const) expect(EARNING_MOVES[t]).toEqual([]);
  });

  test('a payout is decided once: requested → paid | rejected', () => {
    expect(canMovePayout('requested', 'paid')).toBe(true);
    expect(canMovePayout('requested', 'rejected')).toBe(true);
    expect(canMovePayout('paid', 'rejected')).toBe(false);
    expect(canMovePayout('rejected', 'paid')).toBe(false);
    expect(PAYOUT_MOVES.paid).toEqual([]);
  });

  test('referred status: capped, then window ended, then paying, else signed up', () => {
    const now = new Date('2026-06-01T00:00:00Z');
    const live = new Date('2027-01-01T00:00:00Z');
    const over = new Date('2026-05-01T00:00:00Z');
    const cap = 500_000_000;
    expect(referredStatus({ paid: false, netMicros: 0, capMicros: cap, windowEnd: live, now })).toBe('signed_up');
    expect(referredStatus({ paid: true, netMicros: 1, capMicros: cap, windowEnd: live, now })).toBe('paying');
    expect(referredStatus({ paid: true, netMicros: cap, capMicros: cap, windowEnd: live, now })).toBe('capped');
    expect(referredStatus({ paid: true, netMicros: 1, capMicros: cap, windowEnd: over, now })).toBe('window_ended');
    expect(referredStatus({ paid: true, netMicros: cap, capMicros: cap, windowEnd: over, now })).toBe('capped');
  });

  test('payout refusals: an open request, nothing available, under the minimum', () => {
    const min = 25_000_000;
    expect(payoutRefusal({ availableMicros: 30_000_000, minMicros: min, openRequest: false, method: 'paypal' })).toBeNull();
    expect(payoutRefusal({ availableMicros: 25_000_000, minMicros: min, openRequest: false, method: 'bank' })).toBeNull();
    expect(payoutRefusal({ availableMicros: 24_999_999, minMicros: min, openRequest: false, method: 'credits' })?.code).toBe('below_minimum');
    expect(payoutRefusal({ availableMicros: 0, minMicros: min, openRequest: false, method: 'paypal' })?.code).toBe('nothing_available');
    expect(payoutRefusal({ availableMicros: -5, minMicros: 0, openRequest: false, method: 'paypal' })?.code).toBe('nothing_available');
    expect(payoutRefusal({ availableMicros: 90_000_000, minMicros: min, openRequest: true, method: 'paypal' })?.code).toBe('payout_open');
    expect(payoutRefusal({ availableMicros: 90_000_000, minMicros: min, openRequest: true, method: 'credits' })?.code).toBe('payout_open');
  });
});

describe('fraud-review hashes', () => {
  test('keyed: not the plain sha256 of the address, stable, and distinct per kind', () => {
    const h = reviewHash('ip', '203.0.113.7')!;
    expect(h).toMatch(/^[0-9a-f]{32}$/);
    expect(h).toBe(reviewHash('ip', '203.0.113.7')!);
    expect(h).not.toBe(reviewHash('ua', '203.0.113.7')!);
    const plain = new Bun.CryptoHasher('sha256').update('203.0.113.7').digest('hex');
    expect(plain.startsWith(h)).toBe(false);
    expect(reviewHash('ip', '')).toBeNull();
    expect(reviewHash('ua', null)).toBeNull();
  });
});

describe('config: every number is a key, with the decided defaults', () => {
  test('defaults: 10% for 12 months, $500 cap, 30-day hold, $25 minimum, on', () => {
    const d = (k: string) => REGISTRY[k]?.default;
    expect(d(K.REFERRAL_COMMISSION_PCT)).toBe(10);
    expect(d(K.REFERRAL_WINDOW_MONTHS)).toBe(12);
    expect(d(K.REFERRAL_CAP_USD)).toBe(500);
    expect(d(K.REFERRAL_HOLD_DAYS)).toBe(30);
    expect(d(K.REFERRAL_MIN_PAYOUT_USD)).toBe(25);
    expect(d(K.REFERRALS_ENABLED)).toBe(true);
    expect(d(K.REFERRAL_PAYOUT_NOTIFY_EMAIL)).toBe('');
    expect(REGISTRY[K.REFERRAL_PAYOUT_NOTIFY_EMAIL].validate!('ops@platinum.dev')).toBeNull();
    expect(REGISTRY[K.REFERRAL_PAYOUT_NOTIFY_EMAIL].validate!('')).toBeNull();
    expect(REGISTRY[K.REFERRAL_PAYOUT_NOTIFY_EMAIL].validate!('not an email')).not.toBeNull();
  });

  test('docs/referrals.md quotes the same numbers the code defaults to', () => {
    const md = readFileSync(join(import.meta.dir, '..', '..', '..', 'docs', 'referrals.md'), 'utf8').replace(/\s+/g, ' ');
    const d = (k: string) => String(REGISTRY[k].default);
    expect(md).toContain(`${d(K.REFERRAL_COMMISSION_PCT)}%`);
    expect(md).toContain(`${d(K.REFERRAL_WINDOW_MONTHS)} months`);
    expect(md).toContain(`$${d(K.REFERRAL_CAP_USD)}`);
    expect(md).toContain(`${d(K.REFERRAL_HOLD_DAYS)} days`);
    expect(md).toContain(`$${d(K.REFERRAL_MIN_PAYOUT_USD)}`);
    expect(md).toContain('90 days');   // the cookie lifetime, apps/web/lib/referral.ts REF_COOKIE_MAX_AGE_S
  });
});
