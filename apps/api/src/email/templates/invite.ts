// Org-invite email. Renders in the shared Refined frame (layout.ts); this file
// owns the copy, the name clipping, the preview line and the plain-text body.

import { C, MONO, SANS, esc, para, renderFrame, strong } from './layout';

type InviteEmailProps = {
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

const ROLE_BLURB: Record<InviteEmailProps['role'], string> = {
  admin: 'Admin — can manage members, invites, and resources.',
  member: 'Member — can use the org and view the team.',
};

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
  const blurb = esc(ROLE_BLURB[role]);
  const expiry = esc(fmtExpiry(p.expiresAt));

  const subject = `${p.inviterName} invited you to join ${p.orgName} on Platinum`;

  const html = renderFrame({
    subject,
    preview: `${ROLE_BLURB[role]} This invitation expires ${fmtExpiry(p.expiresAt)}.`,
    heading: `Join ${p.orgName}`,
    body: para(`${strong(inviter)} invited you to collaborate in ${strong(org)} on Platinum.`, 20)
      + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 8px;border-top:1px solid ${C.hair};border-bottom:1px solid ${C.hair};">
          <tr><td style="padding:12px 0;font-family:${SANS};font-size:14px;line-height:1.5;color:${C.dim};">
            <span style="font-family:${MONO};font-size:10px;letter-spacing:0.14em;text-transform:uppercase;color:${C.faint};">Your role&nbsp;&nbsp;</span>${blurb}
          </td></tr>
        </table>`,
    cta: { label: 'Accept invitation', url: p.acceptUrl },
    footer: `Sent to <span style="color:${C.dim};">${to}</span> &middot; Expires ${expiry}.<br />If you were not expecting this invitation, you can ignore this email.`,
  });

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
