// Usage limit / usage alert emails — same platinum design language as the
// org-invite template (near-black surface, platinum text, hairline borders,
// sharp edges, a single metallic CTA). Table-based + inline styles for mail-
// client compatibility; all dynamic values are HTML-escaped.
//
// The hero is a flat banner tinted by the threshold's severity colour, carrying
// a square badge with a severity-distinct glyph, the percentage and the level.
// Severity ramps green → amber → red → red(blocked); the soft usage-alert is an
// informational blue. The two calm levels sit at the pale end of their hue and
// the two alarming ones at full saturation, so the ramp escalates in intensity
// as well as in hue — and every colour survives a client's forced inversion
// (see the note on Sev below).

export type UsageEmailProps =
  | { kind: 'limit'; pct: number; spendUsd: number; limitUsd: number; manageUrl: string; recipientEmail: string }
  | { kind: 'alert'; spendUsd: number; alertUsd: number; manageUrl: string; recipientEmail: string }
  | { kind: 'stored'; pct: number; usedGiB: number; limitGiB: number; manageUrl: string; recipientEmail: string };

type SpendProps = Exclude<UsageEmailProps, { kind: 'stored' }>;

function esc(s: string): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
const usd = (n: number) => `$${n.toFixed(2)}`;

// Platinum palette (mirrors invite.ts so the two emails are visibly a set).
const C = {
  bg: '#0a0a0c', card: '#0e0e11', hair: '#1e1e22', machined: '#36363c',
  text: '#e8e8ec', dim: '#a8a8af', faint: '#8a8a91', metalA: '#fafafb', metalB: '#d8d8de',
};
const MONO = "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

// Inbox preview text ("preheader"). Mail clients snippet the first readable text
// in the document, and here that used to be the hero's decorative glyph scatter
// — so the message list showed a row of ◑ ◑ ◑ under the subject. This hidden
// block supplies real preview copy instead, and the trailing run of zero-width
// characters fills out the snippet window so nothing behind it leaks in.
//
// Say something the subject line doesn't already say; it is the second line of
// copy the recipient reads, before they ever open the mail.
function preheader(text: string): string {
  const spacer = '&#847;&zwnj;&nbsp;&#8203;'.repeat(30);
  return `<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;color:${C.bg};">${esc(text)}${spacer}</div>`;
}

// Severity styling. glyph differs per level (◑ filling → ◕ nearly full → ▲
// danger → ⊘ blocked; ⓘ info for the soft alert). All are NON-emoji code points
// on purpose: emoji-presentation glyphs (e.g. ⚠) ignore CSS color and render as
// a fixed yellow in Gmail — these take the severity colour.
//
// `tint` is the banner's background: the severity colour pre-blended into the
// card at 16%, as a FLAT hex rather than a gradient. That is deliberate, and it
// is the single most important rule in these templates:
//
//   Gmail's mobile app force-inverts an email's colours, and there is no way to
//   opt out. It inverts solid backgrounds and text, but it does NOT invert
//   `background-image` gradients. So any text sitting on a gradient loses its
//   contrast the moment the app flips the text colour and leaves the gradient
//   alone — which is exactly how the CTA ended up as white-on-white.
//
// Flat colours flip together with their text, so the pair stays legible whether
// the client shows the mail as authored or inverts the whole thing.
type Sev = { color: string; tint: string; rgb: string; glyph: string; label: string };
const SEV = {
  green: { color: '#86efac', tint: '#21322a', rgb: '34,197,94',  glyph: '◑', label: 'Heads up' },
  amber: { color: '#fde08a', tint: '#343024', rgb: '245,158,11', glyph: '◕', label: 'Warning' },
  red:   { color: '#ef4444', tint: '#321719', rgb: '239,68,68',  glyph: '▲', label: 'Critical' },
  block: { color: '#dc2626', tint: '#2f1214', rgb: '220,38,38',  glyph: '⊘', label: 'Limit reached' },
  info:  { color: '#3b82f6', tint: '#152136', rgb: '59,130,246', glyph: 'ⓘ', label: 'Usage alert' },
} satisfies Record<string, Sev>;

function sevFor(p: UsageEmailProps): Sev {
  if (p.kind === 'stored') return p.pct >= 90 ? SEV.red : SEV.amber;
  if (p.kind === 'alert') return SEV.info;
  if (p.pct >= 100) return SEV.block;
  if (p.pct >= 90) return SEV.red;
  if (p.pct >= 80) return SEV.amber;
  return SEV.green;
}

function spendCopy(p: SpendProps) {
  const blocked = p.kind === 'limit' && p.pct >= 100;

  const subject = p.kind === 'alert'
    ? `Usage alert — ${usd(p.spendUsd)} spent this month`
    : (blocked ? `Usage limit reached — new sandboxes are blocked` : `You've used ${p.pct}% of your usage limit`);

  const heading = p.kind === 'alert'
    ? `Usage alert`
    : (blocked ? `Usage limit reached` : `You've used ${p.pct}% of your limit`);

  const body = p.kind === 'alert'
    ? `Your team's usage has crossed the <span style="color:${C.text};">${usd(p.alertUsd)}</span> alert threshold you set — currently <span style="color:${C.text};">${usd(p.spendUsd)}</span> this month. This is informational only; nothing is blocked.`
    : (blocked
        ? `Your team has reached its usage limit of <span style="color:${C.text};">${usd(p.limitUsd)}</span> this month. New sandbox creation and other spend-increasing requests are now blocked until the limit is raised or the billing period resets.`
        : `Your team has used <span style="color:${C.text};">${usd(p.spendUsd)}</span> of its <span style="color:${C.text};">${usd(p.limitUsd)}</span> monthly usage limit (${p.pct}%). At 100% new spend-increasing requests are blocked.`);

  // Big figure shown in the banner: the percentage for limit mails, the spend
  // for the soft alert (which has no single "percent of limit").
  const bigFigure = p.kind === 'alert' ? usd(p.spendUsd) : `${p.pct}%`;

  // Preview line — the numbers and the consequence, since the subject already
  // carries the headline.
  const preview = p.kind === 'alert'
    ? `${usd(p.spendUsd)} spent this month, past your ${usd(p.alertUsd)} alert threshold. Nothing is blocked.`
    : (blocked
        ? `${usd(p.spendUsd)} of ${usd(p.limitUsd)} used. New sandboxes stay blocked until the limit is raised or the period resets.`
        : `${usd(p.spendUsd)} of ${usd(p.limitUsd)} used this month. At 100% new spend-increasing requests are blocked.`);

  const text = p.kind === 'alert'
    ? [`Usage alert`, ``, `Your team's usage crossed the ${usd(p.alertUsd)} alert threshold (currently ${usd(p.spendUsd)} this month). Informational only — nothing is blocked.`, ``, `Manage limits: ${p.manageUrl}`].join('\n')
    : [heading, ``, body.replace(/<[^>]+>/g, ''), ``, `Manage limits: ${p.manageUrl}`].join('\n');

  return { subject, heading, body, bigFigure, preview, text, eyebrow: p.kind === 'alert' ? 'Usage alert' : 'Usage limit', cta: 'Manage limits',
    why: `because you're a member of this organization. Manage thresholds anytime under Billing &rarr; Limits.` };
}

const gib = (n: number) => `${Math.round(n).toLocaleString('en-US')} GiB`;

// What the budget refuses is vol/service.ts assertStoredBudget: writes and
// uploads, org-wide. A save from a mounted volume is never refused.
function storedCopy(p: Extract<UsageEmailProps, { kind: 'stored' }>) {
  const subject = `You've used ${p.pct}% of your volume storage budget`;
  const heading = `You've used ${p.pct}% of your volume storage`;
  const used = `<span style="color:${C.text};">${gib(p.usedGiB)}</span>`;
  const limit = `<span style="color:${C.text};">${gib(p.limitGiB)}</span>`;
  const body = `Your organization stores ${used} of its ${limit} volume storage budget (${p.pct}%). `
    + `At 100%, file writes and uploads through the API are refused for the whole organization. Saves from mounted volumes keep working. `
    + `To stay under it, delete volumes or tags you no longer need, or contact us to raise the budget.`;
  const preview = `${gib(p.usedGiB)} of ${gib(p.limitGiB)} used. At 100%, file writes and uploads are refused.`;
  const text = [heading, ``, body.replace(/<[^>]+>/g, ''), ``, `Dashboard: ${p.manageUrl}`].join('\n');
  return { subject, heading, body, bigFigure: `${p.pct}%`, preview, text, eyebrow: 'Volume storage', cta: 'Open dashboard',
    why: `because you're an owner or admin of this organization.` };
}

export function renderUsageEmail(p: UsageEmailProps): { subject: string; html: string; text: string } {
  const s = sevFor(p);
  const { subject, heading, body, bigFigure, preview, text, eyebrow, cta, why } = p.kind === 'stored' ? storedCopy(p) : spendCopy(p);

  const url = esc(p.manageUrl);
  const to = esc(p.recipientEmail);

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
    .pt-hero { padding-left: 12px !important; padding-right: 12px !important; }
    .pt-title { font-size: 19px !important; }
    .pt-figure { font-size: 26px !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background:${C.bg};">
${preheader(preview)}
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
      <!-- hero banner: a severity-tinted gradient carrying the badge, the big
           figure and the level. One centred cell, nothing else — the banner
           used to scatter faint copies of the glyph behind the badge, which
           made the column grid load-bearing for the centring AND leaked into
           the inbox snippet as a row of stray symbols. -->
      <tr><td bgcolor="${s.tint}" class="pt-hero" align="center" style="padding:34px 22px 30px;border-bottom:1px solid ${s.color};background:${s.tint};background-color:${s.tint};">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto;"><tr>
          <td bgcolor="${s.color}" width="64" height="64" align="center" valign="middle" style="background:${s.color};background-color:${s.color};width:64px;height:64px;border-radius:0;">
            <span style="font-family:${MONO};font-size:30px;line-height:64px;color:${s.tint};font-weight:700;">${s.glyph}</span>
          </td>
        </tr></table>
        <div class="pt-figure" style="font-family:${MONO};font-size:32px;font-weight:600;color:${s.color};margin:16px 0 2px;">${bigFigure}</div>
        <div style="font-family:${MONO};font-size:10px;letter-spacing:0.2em;text-transform:uppercase;color:${C.dim};">${s.label}</div>
      </td></tr>
      <!-- body -->
      <tr><td class="pt-pad" style="padding:30px 28px 8px;">
        <div style="font-family:${MONO};font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:${C.faint};margin:0 0 8px;">${eyebrow}</div>
        <h1 class="pt-title" style="font-family:${MONO};font-size:22px;line-height:1.3;font-weight:500;color:${C.metalA};margin:0 0 18px;">${esc(heading)}</h1>
        <p style="font-family:${MONO};font-size:14px;line-height:1.6;color:${C.dim};margin:0 0 24px;">${body}</p>
        <!-- CTA -->
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px;">
          <tr><td bgcolor="${C.metalA}" style="background:${C.metalA};background-color:${C.metalA};border-radius:0;">
            <a href="${url}" target="_blank" style="display:inline-block;padding:12px 22px;font-family:${MONO};font-size:12px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:#0a0a0c;text-decoration:none;">${cta}</a>
          </td></tr>
        </table>
        <p style="font-family:${MONO};font-size:12px;line-height:1.6;color:${C.faint};margin:0 0 4px;">Or paste this link into your browser:</p>
        <a href="${url}" target="_blank" style="font-family:${MONO};font-size:12px;color:${C.dim};word-break:break-all;">${url}</a>
      </td></tr>
      <!-- footer -->
      <tr><td class="pt-pad" style="padding:24px 28px;border-top:1px solid ${C.hair};">
        <p style="font-family:${MONO};font-size:11px;line-height:1.6;color:${C.faint};margin:0;">
          This alert was sent to ${to} ${why}
        </p>
      </td></tr>
    </table>
    <!--[if mso]></td></tr></table><![endif]-->
  </td></tr>
</table>
</body>
</html>`;

  return { subject, html, text };
}
