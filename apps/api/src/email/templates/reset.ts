// Password-reset email. Renders in the shared Refined frame (layout.ts); this
// file owns only the copy, the preview line and the plain-text body.

import { C, esc, para, renderFrame, strong } from './layout';

type ResetPasswordEmailProps = {
  resetUrl: string;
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

export function renderResetPasswordEmail(p: ResetPasswordEmailProps): { subject: string; html: string; text: string } {
  const to = esc(p.recipientEmail);
  const lifetime = fmtLifetime(p.expiresInHours);

  const subject = 'Reset your Platinum password';

  const html = renderFrame({
    subject,
    preview: `Choose a new password for ${p.recipientEmail}. The link expires in ${lifetime}.`,
    heading: 'Reset your password',
    body: para(`Someone asked to reset the password for ${strong(to)}. Choose a new one with the button below.`),
    cta: { label: 'Reset password', url: p.resetUrl },
    footer: `Sent to <span style="color:${C.dim};">${to}</span> &middot; This link expires in ${esc(lifetime)}.<br />If you did not ask for a reset, ignore this email. Your password stays the same.`,
  });

  const text = [
    `Reset your Platinum password.`,
    ``,
    `Someone asked to reset the password for ${p.recipientEmail}.`,
    ``,
    `Choose a new password:`,
    p.resetUrl,
    ``,
    `Sent to ${p.recipientEmail} · This link expires in ${lifetime}.`,
    `If you did not ask for a reset, ignore this email. Your password stays the same.`,
  ].join('\n');

  return { subject, html, text };
}
