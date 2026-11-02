// Password-reset email. Same hand-rolled HTML as verify.ts (no React deps):
// table-based layout, inline styles, monospace fallback stack, every
// user-supplied value HTML-escaped.
//
// The palette and type constants are duplicated from verify.ts on purpose.
// Each template stays a self-contained file; there is no shared-partial layer
// to keep in step, and a divergence here can only ever affect this one email.
//
// Visual language mirrors the dashboard: near-black surface, platinum text,
// hairline borders, sharp edges (border-radius:0), a single metallic CTA.

export type ResetPasswordEmailProps = {
  resetUrl: string;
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
  faint: '#8a8a91',
  metalA: '#fafafb',
  metalB: '#d8d8de',
};
const MONO = "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

// Inbox preview text — the snippet a mail client shows under the subject. Left
// to itself it grabs the first body copy, which just repeats the subject; this
// says something new. The trailing zero-width run fills the snippet window.
function preheader(text: string): string {
  const spacer = '&#847;&zwnj;&nbsp;&#8203;'.repeat(30);
  return `<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;color:${C.bg};">${esc(text)}${spacer}</div>`;
}

export function renderResetPasswordEmail(p: ResetPasswordEmailProps): { subject: string; html: string; text: string } {
  const to = esc(p.recipientEmail);
  const url = esc(p.resetUrl);
  const lifetime = fmtLifetime(p.expiresInHours);

  const subject = 'Reset your Platinum password';

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="dark" />
<meta name="supported-color-schemes" content="dark" />
<title>${esc(subject)}</title>
<style>
  :root { color-scheme: dark; supported-color-schemes: dark; }
  @media only screen and (max-width: 480px) {
    .pt-shell { padding: 20px 10px !important; }
    .pt-pad { padding-left: 20px !important; padding-right: 20px !important; }
    .pt-title { font-size: 19px !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background:${C.bg};">
${preheader(`Choose a new password for ${p.recipientEmail}. The link expires in ${lifetime}.`)}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.bg};">
  <tr><td align="center" class="pt-shell" style="padding:32px 16px;">
    <!--[if mso]><table role="presentation" width="520" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td><![endif]-->
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:520px;margin:0 auto;background:${C.card};border:1px solid ${C.hair};border-radius:0;">
      <!-- brand bar: the shared Platinum lockup, a 12px solid square and the
           wordmark in the SAME colour, exactly as apps/web/components/pt-logo.tsx
           draws it in currentColor.
           Deliberately NOT an image. Mail clients block remote images by
           default, so the mark would often render as nothing; and since Gmail
           does not invert images, a light mark would survive onto the inverted
           light card and disappear. A background-coloured table cell inverts
           together with its text, so the lockup stays correct in both modes. -->
      <tr><td class="pt-pad" style="padding:20px 28px;border-bottom:1px solid ${C.hair};">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
          <td width="12" height="12" bgcolor="${C.text}" style="width:12px;height:12px;background:${C.text};background-color:${C.text};font-size:12px;line-height:12px;">&nbsp;</td>
          <td width="12" style="width:12px;font-size:12px;line-height:12px;">&nbsp;</td>
          <td valign="middle" style="font-family:${MONO};font-size:12px;font-weight:400;letter-spacing:0.22em;line-height:12px;color:${C.text};white-space:nowrap;">PLATINUM</td>
        </tr></table>
      </td></tr>
      <!-- body -->
      <tr><td class="pt-pad" style="padding:32px 28px 8px;">
        <div style="font-family:${MONO};font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:${C.faint};margin:0 0 8px;">Password reset</div>
        <h1 class="pt-title" style="font-family:${MONO};font-size:22px;line-height:1.3;font-weight:500;color:${C.metalA};margin:0 0 18px;">Reset your password</h1>
        <p style="font-family:${MONO};font-size:14px;line-height:1.6;color:${C.dim};margin:0 0 24px;">
          Someone asked to reset the password for <span style="color:${C.text};">${to}</span>. Choose a new one with the button below.
        </p>
        <!-- CTA -->
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px;">
          <tr><td bgcolor="${C.metalA}" style="background:${C.metalA};background-color:${C.metalA};border-radius:0;">
            <a href="${url}" target="_blank" style="display:inline-block;padding:12px 22px;font-family:${MONO};font-size:12px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:#0a0a0c;text-decoration:none;">Reset password</a>
          </td></tr>
        </table>
        <p style="font-family:${MONO};font-size:12px;line-height:1.6;color:${C.faint};margin:0 0 4px;">Or paste this link into your browser:</p>
        <a href="${url}" target="_blank" style="font-family:${MONO};font-size:12px;color:${C.dim};word-break:break-all;">${url}</a>
      </td></tr>
      <!-- footer -->
      <tr><td class="pt-pad" style="padding:24px 28px;border-top:1px solid ${C.hair};">
        <p style="font-family:${MONO};font-size:11px;line-height:1.6;color:${C.faint};margin:0;">
          Sent to <span style="color:${C.dim};">${to}</span> &middot; This link expires in ${esc(lifetime)}.
          <br />If you did not ask for a reset, ignore this email. Your password stays the same.
        </p>
      </td></tr>
    </table>
    <!--[if mso]></td></tr></table><![endif]-->
  </td></tr>
</table>
</body>
</html>`;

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
