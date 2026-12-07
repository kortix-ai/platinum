// Email-verification email. Renders in the shared Refined frame (layout.ts);
// this file owns only the copy, the preview line and the plain-text body.

import { C, esc, para, renderFrame, strong } from './layout';

type VerifyEmailProps = {
  verifyUrl: string;
  recipientEmail: string;
  expiresInHours: number;
};

// "24 hours" / "1 hour". The lifetime is a config number, not a date, so the
// copy states a duration rather than a timestamp: a recipient reading this in
// another timezone can act on "24 hours" without doing arithmetic.
function fmtLifetime(hours: number): string {
  const h = Math.max(1, Math.round(hours));
  return h === 1 ? '1 hour' : `${h} hours`;
}

export function renderVerifyEmail(p: VerifyEmailProps): { subject: string; html: string; text: string } {
  const to = esc(p.recipientEmail);
  const lifetime = fmtLifetime(p.expiresInHours);

  const subject = 'Verify your email address for Platinum';

  const html = renderFrame({
    subject,
    preview: `Confirm ${p.recipientEmail} so we know this address reaches you. The link expires in ${lifetime}.`,
    heading: 'Verify your email',
    body: para(`Confirm ${strong(to)} so we know this address reaches you.`),
    cta: { label: 'Verify email', url: p.verifyUrl },
    footer: `Sent to <span style="color:${C.dim};">${to}</span> &middot; This link expires in ${esc(lifetime)}.<br />If you did not ask to verify this address, you can ignore this email.`,
  });

  const text = [
    `Verify your email address for Platinum.`,
    ``,
    `Confirm ${p.recipientEmail} so we know this address reaches you.`,
    ``,
    `Verify your email:`,
    p.verifyUrl,
    ``,
    `Sent to ${p.recipientEmail} · This link expires in ${lifetime}.`,
    `If you did not ask to verify this address, you can ignore this email.`,
  ].join('\n');

  return { subject, html, text };
}
