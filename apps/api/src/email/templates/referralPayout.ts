// The user's confirmation of a referral payout request (PayPal or bank).
// Sent by notifyPayoutRequested in referrals.ts; renders in the shared Refined
// frame (layout.ts). The team's copy of the request stays a plain <pre> there.

import { C, esc, note, para, renderFrame, strong } from './layout';

export type ReferralPayoutEmailProps = {
  /** Formatted amount, e.g. "$30.00". */
  amount: string;
  method: 'paypal' | 'bank';
  /** How the method reads in a sentence, e.g. "PayPal", "bank transfer". */
  methodLabel: string;
  payoutEmail: string | null;
  requestId: string;
  dashboardUrl: string;
  recipientEmail: string;
};

export function renderReferralPayoutEmail(p: ReferralPayoutEmailProps): { subject: string; html: string; text: string } {
  const subject = `Your Platinum referral payout request (${p.amount})`;
  const where = p.method === 'paypal'
    ? `We will send it to the PayPal account ${p.payoutEmail}.`
    : `We will email ${p.payoutEmail} to arrange the bank transfer.`;
  const lines = [
    `We received your referral payout request for ${p.amount} by ${p.methodLabel}.`,
    where,
    'Requests are usually handled within a few business days. You can follow it on the Referrals page of your dashboard.',
    '',
    `Request: ${p.requestId}`,
  ];

  const html = renderFrame({
    subject,
    preview: `${p.amount} by ${p.methodLabel}. Requests are usually handled within a few business days.`,
    heading: 'Payout request received',
    body: para(`We received your referral payout request for ${strong(esc(p.amount))} by ${esc(p.methodLabel)}. ${esc(where)}`)
      + note(`Requests are usually handled within a few business days. You can follow it on the Referrals page of your dashboard.`)
      + note(`Request <span style="font-family:ui-monospace,Menlo,monospace;color:${C.dim};">${esc(p.requestId)}</span>`, 8),
    cta: { label: 'Open referrals', url: p.dashboardUrl },
    footer: `Sent to <span style="color:${C.dim};">${esc(p.recipientEmail)}</span> because you requested a referral payout.`,
  });

  return { subject, html, text: lines.join('\n') };
}
