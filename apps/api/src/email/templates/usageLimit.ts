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
//
// The frame around the banner and the copy is the shared Refined layout
// (layout.ts).

import { esc, para, renderFrame } from './layout';

export type UsageEmailProps =
  | { kind: 'limit'; pct: number; spendUsd: number; limitUsd: number; manageUrl: string; recipientEmail: string }
  | { kind: 'alert'; spendUsd: number; alertUsd: number; manageUrl: string; recipientEmail: string }
  | { kind: 'stored'; pct: number; usedGiB: number; limitGiB: number; manageUrl: string; recipientEmail: string };

type SpendProps = Exclude<UsageEmailProps, { kind: 'stored' }>;

const usd = (n: number) => `$${n.toFixed(2)}`;
// Values inside body copy are lifted to the primary text colour.
const C = { text: '#e8e8ec' };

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

  return { subject, heading, body, bigFigure, preview, text, cta: 'Manage limits',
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
  return { subject, heading, body, bigFigure: `${p.pct}%`, preview, text, cta: 'Open dashboard',
    why: `because you're an owner or admin of this organization.` };
}

export function renderUsageEmail(p: UsageEmailProps): { subject: string; html: string; text: string } {
  const s = sevFor(p);
  const { subject, heading, body, bigFigure, preview, text, cta, why } = p.kind === 'stored' ? storedCopy(p) : spendCopy(p);

  const html = renderFrame({
    subject,
    preview,
    hero: { color: s.color, tint: s.tint, glyph: s.glyph, figure: bigFigure, label: s.label },
    heading,
    body: para(body),
    cta: { label: cta, url: p.manageUrl },
    footer: `This alert was sent to ${esc(p.recipientEmail)} ${why}`,
  });

  return { subject, html, text };
}
