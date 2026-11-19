// Balance-notification POLICY (no DB). The whole point of this module is that an
// org gets told once per crossing — not never (today's behaviour: a dashboard
// banner nobody is looking at) and not every 60s (what a level-triggered check
// against the same table would do).
//
// The state machine under test:
//   notify credits_exhausted  when balance <= 0
//   notify balance_low        when 0 < balance < billing.low_balance_warn_usd
//   clear  credits_exhausted  when balance > 0        (re-arms it)
//   clear  balance_low        when balance >= warn    (re-arms it)
// with the deliberate asymmetry that low → exhausted does NOT clear low, because
// getting worse is not a recovery.
//
// Run: `bun test src/billingNotify.test.ts`
import { test, expect, describe } from 'bun:test';
import { decideBalanceActions, BALANCE_WEBHOOK_EVENT } from './billingNotify';
import { renderBalanceEmail } from './email/templates/balance';

const WARN = 5_000_000;          // billing.low_balance_warn_usd = $5
const usd = (n: number) => Math.round(n * 1_000_000);

const decide = (balanceUsd: number, opts: { low?: boolean; exhausted?: boolean; warnMicros?: number } = {}) =>
  decideBalanceActions({
    balanceMicros: usd(balanceUsd),
    warnMicros: opts.warnMicros ?? WARN,
    lowActive: opts.low ?? false,
    exhaustedActive: opts.exhausted ?? false,
  });

describe('crossing down', () => {
  test('a healthy balance notifies nothing', () => {
    expect(decide(20)).toEqual({ notify: null, clear: [] });
    expect(decide(5)).toEqual({ notify: null, clear: [] });   // exactly at the threshold is not below it
  });

  test('below the warn threshold notifies balance_low once', () => {
    expect(decide(4.99).notify).toBe('balance_low');
    expect(decide(0.000001).notify).toBe('balance_low');
  });

  test('at or below zero notifies credits_exhausted, never the softer low mail', () => {
    expect(decide(0).notify).toBe('credits_exhausted');
    expect(decide(-1).notify).toBe('credits_exhausted');
    expect(decide(-9999).notify).toBe('credits_exhausted');
  });
});

describe('dedup — no spam while the state persists', () => {
  test('still low with an active row: nothing re-sent', () => {
    expect(decide(3, { low: true })).toEqual({ notify: null, clear: [] });
    // ... and that holds cycle after cycle, at any balance inside the band.
    for (const b of [4.9, 3, 1, 0.01]) expect(decide(b, { low: true }).notify).toBeNull();
  });

  test('still exhausted with an active row: nothing re-sent', () => {
    for (const b of [0, -0.5, -100]) expect(decide(b, { exhausted: true }).notify).toBeNull();
  });

  test('a full sweep over an unchanged fleet produces zero notifications', () => {
    const fleet = [
      { bal: 100, low: false, exhausted: false },
      { bal: 3,   low: true,  exhausted: false },
      { bal: -2,  low: true,  exhausted: true },
    ];
    for (let cycle = 0; cycle < 10; cycle++) {
      for (const o of fleet) {
        const a = decide(o.bal, { low: o.low, exhausted: o.exhausted });
        expect(a.notify).toBeNull();
        expect(a.clear).toEqual([]);
      }
    }
  });
});

describe('re-arm — recovery, then a second crossing, mails again', () => {
  test('recovering above the threshold clears balance_low', () => {
    expect(decide(6, { low: true })).toEqual({ notify: null, clear: ['balance_low'] });
    expect(decide(5, { low: true }).clear).toEqual(['balance_low']);  // exactly at threshold = recovered
  });

  test('any positive balance clears credits_exhausted', () => {
    expect(decide(0.01, { exhausted: true }).clear).toContain('credits_exhausted');
    expect(decide(50, { exhausted: true }).clear).toContain('credits_exhausted');
    expect(decide(0, { exhausted: true }).clear).toEqual([]);   // zero is still exhausted
  });

  test('low → recover → low again DOES send a second mail', () => {
    // 1st crossing
    expect(decide(3).notify).toBe('balance_low');
    // still low, row active → silent
    expect(decide(3, { low: true }).notify).toBeNull();
    // recovery clears the row
    expect(decide(30, { low: true }).clear).toEqual(['balance_low']);
    // 2nd crossing, row cleared (so lowActive is false again) → mails again
    expect(decide(3).notify).toBe('balance_low');
  });

  test('exhausted → topped up → exhausted again DOES send a second mail', () => {
    expect(decide(-1).notify).toBe('credits_exhausted');
    expect(decide(-1, { exhausted: true }).notify).toBeNull();
    expect(decide(25, { exhausted: true }).clear).toContain('credits_exhausted');
    expect(decide(-1).notify).toBe('credits_exhausted');
  });
});

describe('the low → exhausted asymmetry', () => {
  test('sliding from low to exhausted notifies exhausted and does NOT clear low', () => {
    const a = decide(-1, { low: true });
    expect(a.notify).toBe('credits_exhausted');
    expect(a.clear).toEqual([]);        // getting worse is not a recovery
  });

  test('a partial top-up back into the low band does not re-mail low', () => {
    // -$1 → +$3 with both rows active: exhausted recovered, low never did.
    const a = decide(3, { low: true, exhausted: true });
    expect(a.clear).toEqual(['credits_exhausted']);
    expect(a.notify).toBeNull();        // low is still active → no second low mail
  });

  test('a real recovery from exhausted clears BOTH rows', () => {
    const a = decide(50, { low: true, exhausted: true });
    expect(a.clear.sort()).toEqual(['balance_low', 'credits_exhausted']);
    expect(a.notify).toBeNull();
  });
});

describe('warn threshold = 0 (config: "warn only once exhausted")', () => {
  test('no low mail at any positive balance', () => {
    for (const b of [0.01, 3, 100]) expect(decide(b, { warnMicros: 0 }).notify).toBeNull();
  });

  test('exhaustion still notifies', () => {
    expect(decide(0, { warnMicros: 0 }).notify).toBe('credits_exhausted');
  });

  test('an active low row from a previous non-zero threshold is re-armed, not left to suppress', () => {
    expect(decide(3, { warnMicros: 0, low: true }).clear).toEqual(['balance_low']);
  });

  test('a negative warn threshold is treated as 0, never as a live band', () => {
    expect(decide(3, { warnMicros: -1_000_000 }).notify).toBeNull();
    expect(decide(-1, { warnMicros: -1_000_000 }).notify).toBe('credits_exhausted');
  });
});

describe('webhook event names', () => {
  test('the two names are stable and namespaced under billing.', () => {
    expect(BALANCE_WEBHOOK_EVENT.balance_low).toBe('billing.credits_low');
    expect(BALANCE_WEBHOOK_EVENT.credits_exhausted).toBe('billing.credits_exhausted');
  });
});

describe('email template', () => {
  const base = { manageUrl: 'https://platinum.dev/dashboard#billing', recipientEmail: 'owner@example.com' };

  test('balance_low: names the balance and the threshold, promises nothing is blocked yet', () => {
    const m = renderBalanceEmail({ kind: 'balance_low', balanceUsd: 3.5, thresholdUsd: 5, ...base });
    expect(m.subject).toContain('$3.50');
    expect(m.html).toContain('$5.00');
    expect(m.text).toContain('Nothing is blocked yet');
    expect(m.html).toContain(base.manageUrl);
  });

  test('promo_expiring: names what is left and when it ends', () => {
    const m = renderBalanceEmail({
      kind: 'promo_expiring', balanceUsd: 61.5, expiresIso: '2026-11-14T10:00:00.000Z', ...base,
    });
    expect(m.subject).toContain('2026-11-14 10:00 UTC');
    expect(m.html).toContain('$61.50');
    expect(m.text).toContain('whatever is left then is removed');
    expect(m.text).toContain('Credit you paid for stays');
  });

  test('credits_exhausted: carries the grace deadline and says STOPPED, never deleted', () => {
    const m = renderBalanceEmail({
      kind: 'credits_exhausted', balanceUsd: -1.25, graceMinutes: 60,
      graceDeadlineIso: '2026-07-25T18:30:00.000Z', ...base,
    });
    expect(m.subject).toContain('blocked');
    expect(m.html).toContain('2026-07-25 18:30 UTC');
    expect(m.html).toContain('stopped');
    expect(m.html).toContain('never deleted');
    expect(m.text).toContain('never deleted');
    // A negative balance must read as -$1.25, not $-1.25.
    expect(m.html).toContain('-$1.25');
  });

  test('credits_exhausted without a negative_since still renders (no clock started yet)', () => {
    const m = renderBalanceEmail({
      kind: 'credits_exhausted', balanceUsd: 0, graceMinutes: 60, graceDeadlineIso: null, ...base,
    });
    expect(m.html).toContain('grace window');
    expect(m.html).not.toContain('undefined');
    expect(m.html).not.toContain('NaN');
  });

  test('grace windows are humanised (minutes / hours / days)', () => {
    const at = (mins: number) => renderBalanceEmail({
      kind: 'credits_exhausted', balanceUsd: -1, graceMinutes: mins, graceDeadlineIso: null, ...base }).html;
    expect(at(60)).toContain('60 minutes');
    expect(at(240)).toContain('4 hours');
    expect(at(4320)).toContain('3 days');
    expect(at(0)).toContain('immediately');
  });

  test('dynamic values are HTML-escaped (an org-supplied recipient cannot inject markup)', () => {
    const m = renderBalanceEmail({
      kind: 'balance_low', balanceUsd: 1, thresholdUsd: 5,
      manageUrl: 'https://x/?a=1&b="2"', recipientEmail: '<script>alert(1)</script>@e.com',
    });
    expect(m.html).not.toContain('<script>');
    expect(m.html).toContain('&lt;script&gt;');
    expect(m.html).toContain('&amp;b=&quot;2&quot;');
  });

  test('renders a complete document with a subject, html and text for both kinds', () => {
    for (const m of [
      renderBalanceEmail({ kind: 'balance_low', balanceUsd: 1, thresholdUsd: 5, ...base }),
      renderBalanceEmail({ kind: 'credits_exhausted', balanceUsd: -1, graceMinutes: 60, graceDeadlineIso: null, ...base }),
    ]) {
      expect(m.subject.length).toBeGreaterThan(10);
      expect(m.html.startsWith('<!DOCTYPE html>')).toBe(true);
      expect(m.html).toContain('</html>');
      expect(m.text.length).toBeGreaterThan(20);
      expect(m.text).not.toContain('<');        // text part carries no markup
      expect(m.html).not.toContain('undefined');
    }
  });
});
