// Credit-balance emails — the same platinum design language as usageLimit.ts and
// invite.ts (near-black surface, platinum text, hairline borders, sharp edges, a
// single metallic CTA). Table-based + inline styles for mail-client
// compatibility; all dynamic values are HTML-escaped.
//
// Two kinds, both edge-triggered by billingNotify.ts (sent on CROSSING a
// threshold, never re-sent while the org sits in the same state):
//
//   balance_low        — balance fell below billing.low_balance_warn_usd but is
//                        still above zero. Nothing is blocked yet.
//   credits_exhausted  — balance is at or below zero. New sandboxes are refused
//                        now, and running ones are STOPPED (never deleted, disk
//                        kept) once the negative-grace window expires — so this
//                        mail carries the deadline.
//   promo_expiring     — promo credit ends within a day, sent once per claim by
//                        promotionExpiry.ts. Going from $100 to $0 at expiry
//                        never crosses the low-credit line, so without this
//                        the first thing a promo user hears is "out of credits".
//   topup_paused       — auto top-up stopped charging the saved card: a decline,
//                        a card that needs authentication, or the daily limit.
//                        Sent by autoTopup.ts when the pause is recorded, so an
//                        unattended workload hears about it before the balance
//                        runs out rather than after.
//
// The hero mirrors usageLimit.ts: a flat banner tinted by severity, carrying a
// square badge with a severity glyph, the balance and the level.

import { esc, note, para, renderFrame } from './layout';

// Values inside body copy are lifted to the primary text colour.
const C = { text: '#e8e8ec' };

export type BalanceEmailProps =
  | {
      kind: 'balance_low';
      balanceUsd: number;
      thresholdUsd: number;
      manageUrl: string;
      recipientEmail: string;
    }
  | {
      kind: 'credits_exhausted';
      balanceUsd: number;
      /** billing.negative_grace_minutes at send time. */
      graceMinutes: number;
      /** negative_since + graceMinutes, ISO. Null when the clock hasn't started. */
      graceDeadlineIso: string | null;
      manageUrl: string;
      recipientEmail: string;
    }
  | {
      kind: 'promo_expiring';
      /** What is left of the promo credit, not the whole balance. */
      balanceUsd: number;
      expiresIso: string;
      manageUrl: string;
      recipientEmail: string;
    }
  | {
      kind: 'topup_paused';
      balanceUsd: number;
      /** What happened, in the customer's terms. */
      cause: 'authentication' | 'card' | 'daily_cap' | 'other';
      /** Server reason text, shown verbatim as the detail line. */
      reason: string;
      /** daily_cap only: the limit, and roughly when charging resumes (ISO). */
      dailyCapUsd?: number;
      resumesAtIso?: string | null;
      manageUrl: string;
      recipientEmail: string;
    };

// Signed, so a negative balance reads "-$1.20" rather than "$-1.20".
const usd = (n: number) => (n < 0 ? `-$${Math.abs(n).toFixed(2)}` : `$${n.toFixed(2)}`);

// Human grace window: "60 minutes" / "2 hours" / "3 days". Kept coarse on
// purpose — the exact deadline is printed alongside it.
function humanMinutes(m: number): string {
  if (!Number.isFinite(m) || m <= 0) return 'immediately';
  if (m < 90) return `${Math.round(m)} minute${Math.round(m) === 1 ? '' : 's'}`;
  const h = m / 60;
  if (h < 48) return `${Math.round(h)} hour${Math.round(h) === 1 ? '' : 's'}`;
  return `${Math.round(h / 24)} day${Math.round(h / 24) === 1 ? '' : 's'}`;
}

// UTC, minute precision — an email has no timezone context, so say so.
function stampUtc(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

// Severity styling, same contract as usageLimit.ts: NON-emoji code points only
// (emoji-presentation glyphs ignore CSS color in Gmail and render a fixed
// yellow). ◔ = draining, ⊘ = blocked.
//
// `tint` is the severity colour pre-blended into the card at 16%, as a FLAT hex
// — see usageLimit.ts for the reasoning. Short version: Gmail's mobile app
// inverts solid colours and text but leaves `background-image` gradients alone,
// so text on a gradient loses its contrast. Flat pairs flip together.
type Sev = { color: string; tint: string; rgb: string; glyph: string; label: string };
const SEV = {
  amber: { color: '#fde08a', tint: '#343024', rgb: '245,158,11', glyph: '◔', label: 'Low credits' },
  block: { color: '#dc2626', tint: '#2f1214', rgb: '220,38,38',  glyph: '⊘', label: 'Credits exhausted' },
  paused: { color: '#fde08a', tint: '#343024', rgb: '245,158,11', glyph: '‖', label: 'Auto top-up paused' },
  promo: { color: '#fde08a', tint: '#343024', rgb: '245,158,11', glyph: '◔', label: 'Promo credit left' },
} satisfies Record<string, Sev>;

/** What each pause means and what, if anything, the customer has to do. */
function pausedCopy(p: Extract<BalanceEmailProps, { kind: 'topup_paused' }>): { subject: string; heading: string; body: string; preview: string; cta: string } {
  const bal = `<span style="color:${C.text};">${usd(p.balanceUsd)}</span>`;
  if (p.cause === 'daily_cap') {
    const cap = p.dailyCapUsd != null ? usd(p.dailyCapUsd) : 'its daily maximum';
    const when = p.resumesAtIso ? ` from about <span style="color:${C.text};">${esc(stampUtc(p.resumesAtIso))}</span>` : '';
    return {
      subject: 'Auto top-up reached its daily limit',
      heading: 'Auto top-up reached its daily limit',
      body: `Auto top-up has charged ${esc(cap)} in the last 24 hours, the most it will charge in one day. It resumes on its own${when}; there is nothing to turn back on. Your balance is ${bal}. If it runs out before then, add credits manually.`,
      preview: `Auto top-up charged its ${cap} daily maximum and resumes on its own. Balance ${usd(p.balanceUsd)}.`,
      cta: 'Review billing',
    };
  }
  const fix = p.cause === 'authentication'
    ? 'Your bank asked for the card to be authenticated, which an automatic charge cannot do. Add the card again under Payment methods (you authenticate it as you add it), then turn auto top-up back on.'
    : p.cause === 'card'
      ? 'The card was declined, so we stopped retrying it. Add a working card under Payment methods, then turn auto top-up back on.'
      : 'Check the saved card under Payment methods, then turn auto top-up back on.';
  return {
    subject: 'Auto top-up is paused — action needed',
    heading: 'Auto top-up is paused',
    body: `We could not charge your saved card (${esc(p.reason)}), so auto top-up has stopped and will not retry on its own. Your balance is ${bal}. ${fix}`,
    preview: `We could not charge your saved card and auto top-up has stopped. Balance ${usd(p.balanceUsd)}.`,
    cta: 'Fix payment method',
  };
}

export function renderBalanceEmail(p: BalanceEmailProps): { subject: string; html: string; text: string } {
  const exhausted = p.kind === 'credits_exhausted';
  const paused = p.kind === 'topup_paused' ? pausedCopy(p) : null;
  const promo = p.kind === 'promo_expiring' ? p : null;
  const s = exhausted ? SEV.block : paused ? SEV.paused : promo ? SEV.promo : SEV.amber;

  const subject = paused ? paused.subject : promo ? `Your promo credit ends ${stampUtc(promo.expiresIso)}` : exhausted
    ? 'Out of credits — new sandboxes are blocked'
    : `Low credits — ${usd(p.balanceUsd)} remaining`;

  const heading = paused ? paused.heading : promo ? 'Your promo credit is ending' : exhausted ? 'Your credit balance is exhausted' : 'Your credit balance is running low';

  const ctaLabel = paused ? paused.cta : 'Add credits';

  // What happens next, in plain terms. The stop/delete distinction is the single
  // most important sentence in this email: sandboxes are STOPPED, disk is kept,
  // and a top-up brings them back — nothing is ever deleted for non-payment.
  const graceLine = p.kind === 'credits_exhausted'
    ? (p.graceDeadlineIso
        ? `Running sandboxes keep going for another ${esc(humanMinutes(p.graceMinutes))} — until <span style="color:${C.text};">${esc(stampUtc(p.graceDeadlineIso))}</span> — and are then <span style="color:${C.text};">stopped</span>.`
        : `Running sandboxes are <span style="color:${C.text};">stopped</span> once the ${esc(humanMinutes(p.graceMinutes))} grace window from going negative expires.`)
    : '';

  const body = paused ? paused.body : promo
    ? `About <span style="color:${C.text};">${usd(promo.balanceUsd)}</span> of your promo credit is left. It ends on <span style="color:${C.text};">${esc(stampUtc(promo.expiresIso))}</span>, and whatever is left then is removed. Credit you paid for stays. Add credits before then to keep your sandboxes running.`
    : p.kind === 'credits_exhausted'
    ? `Your balance is <span style="color:${C.text};">${usd(p.balanceUsd)}</span>. New sandboxes, starts, resumes, clones and forks are refused until you add credits. ${graceLine}`
    : p.kind === 'balance_low' ? `Your balance is <span style="color:${C.text};">${usd(p.balanceUsd)}</span>, below the <span style="color:${C.text};">${usd(p.thresholdUsd)}</span> low-credit threshold. Nothing is blocked yet — at ${usd(0)} new sandboxes are refused and running ones are stopped after a grace window.` : '';

  // Reassurance block, exhausted only. Data loss is the fear this defuses.
  const reassure = exhausted
    ? note('Stopped sandboxes are never deleted for non-payment: the disk is kept. Once the balance is positive, start each one and it carries on from its disk. An auto-delete timer you set on a sandbox still applies.')
    : '';

  const bigFigure = usd(p.balanceUsd);

  // Preview line — the balance and what it means, since the subject already
  // carries the headline.
  const preview = paused ? paused.preview : promo
    ? `About ${usd(promo.balanceUsd)} of your promo credit is left. It ends ${stampUtc(promo.expiresIso)}.`
    : p.kind === 'credits_exhausted'
    ? `Balance ${usd(p.balanceUsd)}. Running sandboxes are stopped after the grace window, never deleted, and the disk is kept.`
    : p.kind === 'balance_low' ? `Balance ${usd(p.balanceUsd)}, below your ${usd(p.thresholdUsd)} low-credit threshold. Nothing is blocked yet; at ${usd(0)} new sandboxes are refused.` : '';

  const html = renderFrame({
    subject,
    preview,
    hero: { color: s.color, tint: s.tint, glyph: s.glyph, figure: bigFigure, label: s.label },
    heading,
    body: para(body) + reassure,
    cta: { label: ctaLabel, url: p.manageUrl },
    footer: `This notice was sent to ${esc(p.recipientEmail)} because you manage billing for this organization. Balance, ledger and auto top-up live under Billing.`,
  });

  const stripped = (h: string) => h.replace(/<[^>]+>/g, '');
  const text = exhausted
    ? [
        heading, '',
        stripped(body), '',
        'Stopped sandboxes are never deleted for non-payment: the disk is kept. Once the balance is positive, start each one and it carries on from its disk. An auto-delete timer you set on a sandbox still applies.', '',
        `Add credits: ${p.manageUrl}`,
      ].join('\n')
    : [heading, '', stripped(body), '', `${ctaLabel}: ${p.manageUrl}`].join('\n');

  return { subject, html, text };
}
