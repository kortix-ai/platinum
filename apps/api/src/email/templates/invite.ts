// Org-invite email — hand-rolled HTML in the platinum design language (no React
// deps). Table-based layout + inline styles for email-client compatibility; all
// user-supplied values are HTML-escaped. Real fonts don't load in most mail
// clients, so we ride a monospace fallback stack to keep the technical feel.
//
// Visual language mirrors the dashboard: near-black surface, platinum text,
// hairline borders, sharp edges (border-radius:0), a single metallic CTA.

export type InviteEmailProps = {
  orgName: string;
  inviterName: string;
  role: 'admin' | 'member';
  acceptUrl: string;
  recipientEmail: string;
  expiresAt: Date;
};

// "Jul 22" — short, unambiguous across most locales, no time-of-day noise (a
// 7-day TTL is a coarse enough signal). en-US locale is stable & readable in
// the email footer regardless of the recipient's browser locale.
function fmtExpiry(d: Date): string {
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function esc(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const ROLE_BLURB: Record<InviteEmailProps['role'], string> = {
  admin: 'Admin — can manage members, invites, and resources.',
  member: 'Member — can use the org and view the team.',
};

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

// The inviter's name and the org's name are text a tenant chooses, and both
// land in the SUBJECT of a mail from our domain. An org name is capped at 80
// on write (ORG_FIELD_CAPS in auth/index.ts) but older rows and user names are
// not, so both are clipped here, at render, for subject and body alike.
export const INVITE_NAME_MAX = 80;
export function clipName(s: string, max: number = INVITE_NAME_MAX): string {
  // Whole code points; no line break in a subject, and no other control or
  // invisible format character (a U+202E override reverses how the rest of a
  // subject from our domain reads). The zero-width joiner stays: emoji use it.
  const chars = [...String(s).replace(/[\r\n\t]+/g, ' ').replace(/\p{Cc}/gu, '').replace(/(?!\u200d)\p{Cf}/gu, '')];
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('')}…`;
}

export function renderInviteEmail(input: InviteEmailProps): { subject: string; html: string; text: string } {
  const p = { ...input, orgName: clipName(input.orgName), inviterName: clipName(input.inviterName) };
  const role: InviteEmailProps['role'] = p.role === 'admin' ? 'admin' : 'member';
  const org = esc(p.orgName);
  const inviter = esc(p.inviterName);
  const to = esc(p.recipientEmail);
  const url = esc(p.acceptUrl);
  const blurb = esc(ROLE_BLURB[role]);
  const expiry = esc(fmtExpiry(p.expiresAt));

  const subject = `${p.inviterName} invited you to join ${p.orgName} on Platinum`;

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
${preheader(`${ROLE_BLURB[role]} This invitation expires ${fmtExpiry(p.expiresAt)}.`)}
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
        <div style="font-family:${MONO};font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:${C.faint};margin:0 0 8px;">Organization invite</div>
        <h1 class="pt-title" style="font-family:${MONO};font-size:22px;line-height:1.3;font-weight:500;color:${C.metalA};margin:0 0 18px;">Join ${org}</h1>
        <p style="font-family:${MONO};font-size:14px;line-height:1.6;color:${C.dim};margin:0 0 16px;">
          <span style="color:${C.text};">${inviter}</span> invited you to collaborate in <span style="color:${C.text};">${org}</span> on Platinum.
        </p>
        <!-- role -->
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px;border:1px solid ${C.hair};border-radius:0;">
          <tr><td style="padding:12px 14px;font-family:${MONO};font-size:12px;color:${C.dim};">
            <span style="color:${C.faint};text-transform:uppercase;letter-spacing:0.12em;font-size:10px;">Your role&nbsp;&nbsp;</span>${blurb}
          </td></tr>
        </table>
        <!-- CTA -->
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px;">
          <tr><td bgcolor="${C.metalA}" style="background:${C.metalA};background-color:${C.metalA};border-radius:0;">
            <a href="${url}" target="_blank" style="display:inline-block;padding:12px 22px;font-family:${MONO};font-size:12px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:#0a0a0c;text-decoration:none;">Accept invitation</a>
          </td></tr>
        </table>
        <p style="font-family:${MONO};font-size:12px;line-height:1.6;color:${C.faint};margin:0 0 4px;">Or paste this link into your browser:</p>
        <a href="${url}" target="_blank" style="font-family:${MONO};font-size:12px;color:${C.dim};word-break:break-all;">${url}</a>
      </td></tr>
      <!-- footer -->
      <tr><td class="pt-pad" style="padding:24px 28px;border-top:1px solid ${C.hair};">
        <p style="font-family:${MONO};font-size:11px;line-height:1.6;color:${C.faint};margin:0;">
          Sent to <span style="color:${C.dim};">${to}</span> &middot; Expires ${expiry}.
        </p>
      </td></tr>
    </table>
    <!--[if mso]></td></tr></table><![endif]-->
  </td></tr>
</table>
</body>
</html>`;

  const text = [
    `${p.inviterName} invited you to join ${p.orgName} on Platinum.`,
    ``,
    `Role: ${ROLE_BLURB[role]}`,
    ``,
    `Accept the invitation:`,
    p.acceptUrl,
    ``,
    `Sent to ${p.recipientEmail} · Expires ${fmtExpiry(p.expiresAt)}.`,
  ].join('\n');

  return { subject, html, text };
}
