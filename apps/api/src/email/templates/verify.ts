// Email-verification email. Same hand-rolled HTML as invite.ts (no React
// deps): table-based layout, inline styles, monospace fallback stack, every
// user-supplied value HTML-escaped.
//
// The palette and type constants are duplicated from invite.ts on purpose.
// Each template stays a self-contained file; there is no shared-partial layer
// to keep in step, and a divergence here can only ever affect this one email.
//
// Visual language mirrors the dashboard: near-black surface, platinum text,
// hairline borders, sharp edges (border-radius:0), a single metallic CTA.

export type VerifyEmailProps = {
  verifyUrl: string;
  recipientEmail: string;
  expiresInHours: number;
};

function esc(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// "24 hours" / "1 hour". The lifetime is a config number, not a date, so the
// copy states a duration rather than a timestamp: a recipient reading this in
// another timezone can act on "24 hours" without doing arithmetic.
function fmtLifetime(hours: number): string {
  const h = Math.max(1, Math.round(hours));
  return h === 1 ? '1 hour' : `${h} hours`;
}

// Platinum palette (subset of the dashboard's --pt-* tokens).
const C = {
  bg: '#0a0a0c',
  card: '#0e0e11',
  hair: '#1e1e22',
  machined: '#36363c',
  text: '#e8e8ec',
  dim: '#a8a8af',
  faint: '#5e5e64',
  metalA: '#fafafb',
  metalB: '#d8d8de',
};
const MONO = "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

export function renderVerifyEmail(p: VerifyEmailProps): { subject: string; html: string; text: string } {
  const to = esc(p.recipientEmail);
  const url = esc(p.verifyUrl);
  const lifetime = fmtLifetime(p.expiresInHours);

  const subject = 'Verify your email address for Platinum';

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="dark" />
<title>${esc(subject)}</title>
</head>
<body style="margin:0;padding:0;background:${C.bg};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.bg};">
  <tr><td align="center" style="padding:32px 16px;">
    <table role="presentation" width="520" cellpadding="0" cellspacing="0" border="0" style="width:520px;max-width:100%;background:${C.card};border:1px solid ${C.hair};border-radius:0;">
      <!-- brand bar -->
      <tr><td style="padding:20px 28px;border-bottom:1px solid ${C.hair};">
        <span style="font-family:${MONO};font-size:11px;letter-spacing:0.22em;text-transform:uppercase;color:${C.dim};">Platinum</span>
      </td></tr>
      <!-- body -->
      <tr><td style="padding:32px 28px 8px;">
        <div style="font-family:${MONO};font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:${C.faint};margin:0 0 8px;">Email verification</div>
        <h1 style="font-family:${MONO};font-size:22px;line-height:1.3;font-weight:500;color:${C.metalA};margin:0 0 18px;">Verify your email</h1>
        <p style="font-family:${MONO};font-size:14px;line-height:1.6;color:${C.dim};margin:0 0 24px;">
          Confirm <span style="color:${C.text};">${to}</span> so we know this address reaches you.
        </p>
        <!-- CTA -->
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px;">
          <tr><td bgcolor="${C.metalA}" style="background:${C.metalA};background-image:linear-gradient(180deg, ${C.metalA} 0%, ${C.metalB} 100%);border:1px solid ${C.machined};border-radius:0;">
            <a href="${url}" target="_blank" style="display:inline-block;padding:12px 22px;font-family:${MONO};font-size:12px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:#0a0a0c;text-decoration:none;">Verify email</a>
          </td></tr>
        </table>
        <p style="font-family:${MONO};font-size:12px;line-height:1.6;color:${C.faint};margin:0 0 4px;">Or paste this link into your browser:</p>
        <a href="${url}" target="_blank" style="font-family:${MONO};font-size:12px;color:${C.dim};word-break:break-all;">${url}</a>
      </td></tr>
      <!-- footer -->
      <tr><td style="padding:24px 28px;border-top:1px solid ${C.hair};">
        <p style="font-family:${MONO};font-size:11px;line-height:1.6;color:${C.faint};margin:0;">
          Sent to <span style="color:${C.dim};">${to}</span> &middot; This link expires in ${esc(lifetime)}.
          <br />If you did not ask to verify this address, you can ignore this email.
        </p>
      </td></tr>
    </table>
  </td></tr>
</table>
</body>
</html>`;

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
