// Layout invariants shared by every transactional email.
//
// These guard one specific class of regression: a mail that renders fine on a
// desktop preview but blows past the viewport on a phone. The templates used to
// wrap their content in a rigid `width="520"` table with `max-width:100%`, which
// does nothing when the table sits in a shrink-to-fit `<td align="center">` —
// the cell sizes to its content, so the percentage resolves against the very
// width it was meant to constrain. The mail stayed 520px wide inside a 360px
// viewport, and mobile clients squeezed the columns to compensate, which is
// what knocked the hero badge off-centre.
//
// The fix is the standard fluid-with-a-cap shell (`width:100%` + `max-width`),
// plus a hero grid that is symmetric by construction. Both are asserted here so
// the next edit can't quietly reintroduce a fixed-width frame.
//
// Run: `bun test src/email/templates/layout.test.ts`
import { test, expect, describe } from 'bun:test';
import { renderUsageEmail, type UsageEmailProps } from './usageLimit';
import { renderBalanceEmail, type BalanceEmailProps } from './balance';
import { renderInviteEmail } from './invite';
import { renderVerifyEmail } from './verify';
import { renderResetPasswordEmail } from './reset';
import { renderReferralPayoutEmail } from './referralPayout';
import { renderAppAlertEmail, type AppAlertEmailProps } from './appAlert';

const manageUrl = 'https://platinum.dev/dashboard?tab=billing';
const recipientEmail = 'friend@example.com';

// Every severity branch of the two hero-bearing templates, so a per-level
// regression can't hide behind a single sampled case.
const HERO: Array<[string, string]> = ([
  ['usage 50% (green)', { kind: 'limit', pct: 50, spendUsd: 50, limitUsd: 100 }],
  ['usage 85% (amber)', { kind: 'limit', pct: 85, spendUsd: 85, limitUsd: 100 }],
  ['usage 95% (red)', { kind: 'limit', pct: 95, spendUsd: 95, limitUsd: 100 }],
  ['usage 100% (blocked)', { kind: 'limit', pct: 100, spendUsd: 100, limitUsd: 100 }],
  ['usage alert (info)', { kind: 'alert', spendUsd: 250.5, alertUsd: 200 }],
  ['volume storage 70%', { kind: 'stored', pct: 70, usedGiB: 35840, limitGiB: 51200 }],
  ['volume storage 90%', { kind: 'stored', pct: 90, usedGiB: 46080, limitGiB: 51200 }],
] as Array<[string, any]>)
  .map(([n, p]) => [n, renderUsageEmail({ ...p, manageUrl, recipientEmail } as UsageEmailProps).html] as [string, string])
  .concat(([
    ['balance low', { kind: 'balance_low', balanceUsd: 3.5, thresholdUsd: 5 }],
    ['balance exhausted', { kind: 'credits_exhausted', balanceUsd: -1.2, graceMinutes: 60, graceDeadlineIso: '2026-07-28T12:00:00.000Z' }],
  ] as Array<[string, any]>)
    .map(([n, p]) => [n, renderBalanceEmail({ ...p, manageUrl, recipientEmail } as BalanceEmailProps).html] as [string, string]))
  .concat(([
    ['app down', { kind: 'app_down', step: 'fired', detail: '/ answered <500>', untold: 2 }],
    ['app up again', { kind: 'app_down', step: 'resolved', detail: null, untold: 0 }],
    ['deploy failed', { kind: 'deploy_failed', step: 'fired', detail: 'the build failed', untold: 0 }],
    ['cpu high', { kind: 'cpu', step: 'fired', detail: null, value: 97.4, limit: 90, untold: 0 }],
    ['cpu high at least', { kind: 'cpu', step: 'fired', detail: '1 of its 2 VMs said nothing, so it may be more', value: 50, limit: 40, untold: 0 }],
    ['memory high', { kind: 'memory', step: 'fired', detail: null, value: 95, limit: 90, untold: 0 }],
    ['disk fine again', { kind: 'disk', step: 'resolved', detail: null, value: 88, limit: 80, untold: 0 }],
  ] as Array<[string, any]>)
    .map(([n, p]) => [n, renderAppAlertEmail({
      ...p, app: 'web', serves: true, firedAt: new Date('2026-12-26T10:05:00Z'), resolvedAt: new Date('2026-12-26T10:12:00Z'), url: manageUrl, recipientEmail,
    } as AppAlertEmailProps).html] as [string, string]));

const ALL: Array<[string, string]> = [
  ...HERO,
  ['invite', renderInviteEmail({
    orgName: 'Kortix', inviterName: 'Allen', role: 'admin',
    acceptUrl: 'https://platinum.dev/dashboard?invite=inv_1',
    recipientEmail, expiresAt: new Date('2026-08-04T00:00:00.000Z'),
  }).html],
  ['verify', renderVerifyEmail({ verifyUrl: 'https://platinum.dev/verify?token=t', recipientEmail, expiresInHours: 24 }).html],
  ['reset', renderResetPasswordEmail({ resetUrl: 'https://platinum.dev/reset?token=t', recipientEmail, expiresInHours: 1 }).html],
  ['referral payout', renderReferralPayoutEmail({
    amount: '$30.00', method: 'paypal', methodLabel: 'PayPal', payoutEmail: recipientEmail,
    requestId: 'rpo_1', dashboardUrl: 'https://platinum.dev/dashboard#referrals', recipientEmail,
  }).html],
];

describe('the frame is fluid, not fixed-width', () => {
  for (const [name, html] of ALL) {
    test(`${name}: the card is width:100% capped by max-width`, () => {
      expect(html).toContain('width:100%;max-width:520px');
      // A literal 520px width would pin the card open on narrow viewports.
      // The lookbehind is what distinguishes it from the max-width above.
      expect(html).not.toMatch(/(?<!max-)width:520px/);
      // The one remaining hard 520 is the Outlook-only ghost table.
      const hard520 = [...html.matchAll(/width="520"/g)];
      expect(hard520.length).toBe(1);
      expect(html.slice(0, hard520[0].index)).toContain('<!--[if mso]>');
    });

    test(`${name}: Outlook gets a ghost table, opened and closed`, () => {
      // Word-engine Outlook ignores max-width, so the cap comes from a
      // conditional table instead. Both halves are themselves mso comments, so
      // a balanced wrapper is two of each marker; anything else leaks raw
      // markup into non-Outlook clients.
      expect(html.match(/<!--\[if mso\]>/g)?.length).toBe(2);
      expect(html.match(/<!\[endif\]-->/g)?.length).toBe(2);
      // ...and the pair must actually straddle the card.
      const card = html.indexOf('max-width:520px');
      expect(html.indexOf('<!--[if mso]>')).toBeLessThan(card);
      expect(html.lastIndexOf('<![endif]-->')).toBeGreaterThan(card);
    });

    test(`${name}: declares itself dark and ships the narrow-viewport rules`, () => {
      expect(html).toContain('<meta name="color-scheme" content="dark" />');
      expect(html).toContain('<meta name="supported-color-schemes" content="dark" />');
      expect(html).toContain('@media only screen and (max-width: 480px)');
      // No light palette anywhere: the mail is dark in every client that lets
      // us decide. Clients that force-invert are outside our control.
      expect(html).not.toContain('prefers-color-scheme: light');
    });

    test(`${name}: every padded cell the media query targets actually carries the class`, () => {
      for (const cls of ['pt-shell', 'pt-pad']) {
        expect(html).toContain(`.${cls} {`);
        expect(html).toContain(`class="${cls}"`);
      }
    });
  }
});

describe('the hero badge is centred by construction', () => {
  for (const [name, html] of HERO) {
    test(`${name}: the banner is one centred cell, not a column grid`, () => {
      // Centring now comes from align="center" on a single full-width cell,
      // which every client gets right. The old banner leaned on a 7-column
      // percentage grid, and any client falling back to auto layout sized
      // those columns to their content and shifted the badge sideways.
      expect(html).toContain('class="pt-hero" align="center"');
      expect(html).not.toMatch(/colspan=/);
      expect(html).not.toMatch(/rowspan=/);        // Word engine mis-measures these
      expect(html).not.toContain('table-layout:fixed');
    });

    test(`${name}: the badge glyph is the only glyph in the banner`, () => {
      const hero = html.slice(html.indexOf('class="pt-hero"'), html.indexOf('<!-- body -->'));
      const glyph = hero.match(/font-size:30px;line-height:64px[^>]*>(.)</)?.[1];
      expect(glyph).toBeTruthy();
      // The decorative scatter that used to sit behind the badge is gone, along
      // with the spacer cells that padded its grid.
      expect(hero.split(glyph!).length - 1).toBe(1);
      expect(hero).not.toContain('&nbsp;');
    });
  }
});

describe('the inbox snippet is real copy, not stray glyphs', () => {
  for (const [name, html] of ALL) {
    test(`${name}: a hidden preheader leads the body`, () => {
      const body = html.slice(html.indexOf('<body'));
      const pre = body.match(/<div style="display:none;[^"]*">([\s\S]*?)<\/div>/);
      expect(pre).toBeTruthy();
      // It has to precede anything else a client could snippet.
      expect(body.indexOf(pre![0])).toBeLessThan(body.indexOf('<table'));
      expect(pre![0]).toContain('mso-hide:all');
      // Real words, plus enough zero-width padding to fill the snippet window
      // so later copy cannot leak in behind it.
      expect(pre![1].replace(/&#\d+;|&zwnj;|&nbsp;/g, '').trim().length).toBeGreaterThan(20);
      expect((pre![1].match(/&#8203;/g) ?? []).length).toBeGreaterThanOrEqual(20);
    });

    test(`${name}: no decorative symbol can reach the snippet`, () => {
      const pre = html.match(/<div style="display:none;[^"]*">([\s\S]*?)<\/div>/)![1];
      expect(pre.replace(/&#\d+;|&zwnj;|&nbsp;/g, ' ')).not.toMatch(/[◑◕▲⊘ⓘ◔]/);
    });
  }
});

describe('the brand lockup matches the shared component', () => {
  for (const [name, html] of ALL) {
    test(`${name}: square + wordmark, one colour, no image`, () => {
      // apps/web/components/pt-logo.tsx draws a 12px square and the wordmark in
      // currentColor. Ported here as a background-coloured cell so the pair
      // inverts together; an <img> would be blocked by default in many clients
      // and, since Gmail does not invert images, would vanish on the flipped
      // light card.
      expect(html).not.toMatch(/<img/);
      expect(html).toContain('width="12" height="12" bgcolor="#e8e8ec"');
      expect(html).toContain('letter-spacing:0.22em');
      expect(html).toContain('>PLATINUM</td>');
      // Square and wordmark must be the SAME colour, as in the component.
      const lockup = html.slice(html.indexOf('brand bar'), html.indexOf('<!-- '  , html.indexOf('brand bar') + 20));
      expect((lockup.match(/#e8e8ec/g) ?? []).length).toBeGreaterThanOrEqual(3);
    });
  }
});

describe('every email renders in the one Refined frame', () => {
  for (const [name, html] of ALL) {
    test(`${name}: the lockup sits above the card, not inside it`, () => {
      const lockup = html.indexOf('>PLATINUM</td>');
      const card = html.indexOf('<!-- card -->');
      expect(card).toBeGreaterThan(-1);
      expect(lockup).toBeGreaterThan(-1);
      expect(lockup).toBeLessThan(card);
    });

    test(`${name}: sentences are set in Inter, headings in mono`, () => {
      expect(html).toMatch(/<h1 class="pt-title" style="font-family:'Obel Mono'/);
      expect(html).toMatch(/<p style="font-family:Inter,/);
    });

    test(`${name}: no uppercase eyebrow over the heading; a quiet link fallback and the Platinum line close it`, () => {
      const body = html.slice(html.indexOf('<!-- body -->'), html.indexOf('<h1'));
      expect(body).not.toContain('text-transform:uppercase');
      expect(html).toContain('Button not working? Paste this link into your browser:');
      expect(html).toContain('Platinum &middot; <a href="https://platinum.dev"');
    });
  }
});

test('usage with a VM that said nothing is told as the least it can be', () => {
  const p = { kind: 'cpu', step: 'fired', app: 'web', value: 50, limit: 40, firedAt: new Date(), resolvedAt: null, untold: 0, serves: true, url: '', recipientEmail: 'a@example.test' } as const;
  const some = renderAppAlertEmail({ ...p, detail: '1 of its 2 VMs said nothing, so it may be more' }), all = renderAppAlertEmail({ ...p, detail: null });
  expect([some.subject, all.subject]).toEqual(['web uses at least 50% of its CPU', 'web uses 50% of its CPU']);
  expect(some.text).toContain('web uses at least 50% of its CPU, on average over its VMs, and its limit is 40%.');
  expect(some.html).toContain('≥ 50%');
  expect(all.text + all.html).not.toContain('at least');
});
