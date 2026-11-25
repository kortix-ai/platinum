'use client';
// REFERRALS — the user's own referral page (/dashboard#referrals), reached from
// the account footer of the sidebar, not from the main nav. Everything on it is
// the user's own (GET /v1/referrals answers a session only): the link, the
// program's live terms, stats, the accounts they referred (masked), the payout
// form and its history. Built from the dashboard's own primitives, passed in via
// `ui` from page.tsx like the other tab files, so nothing here invents a style.
// The program: apps/api/src/referrals.ts; the doc: docs/referrals.md.
import React, { useCallback, useEffect, useState } from 'react';
import { REF_COOKIE_MAX_AGE_S } from '@/lib/referral';
import { Button } from '@/components/ui/button';
import { Frame } from '@/components/ui/data';
import { Input, NativeSelect } from '@/components/ui/field';
const h = React.createElement as any;

export type ReferralStatus = 'signed_up' | 'paying' | 'capped' | 'window_ended';
export type PayoutMethod = 'paypal' | 'bank' | 'credits';
export type PayoutState = 'requested' | 'paid' | 'rejected';

export interface ReferralData {
  enabled: boolean;
  code: string | null;
  links: { query: string; short: string } | null;
  terms: { commission_pct: number; window_months: number; cap_per_referral_usd: number; hold_days: number; min_payout_usd: number };
  stats: {
    landings_30d: number; signups: number; paying: number;
    earned_micros: number; pending_micros: number; available_micros: number; in_payout_micros: number; paid_micros: number;
  };
  referred: { id: string; email: string; joined_at: string; window_ends_at: string; status: ReferralStatus; earned_micros: number }[];
  payouts: {
    id: string; amount_micros: number; method: PayoutMethod; state: PayoutState; payout_email: string | null;
    target_org_id: string | null; reference: string | null; reject_reason: string | null; requested_at: string | null; decided_at: string | null;
  }[];
  open_payout_id: string | null;
  can_request: boolean;
}

/** Whole cents, from integer micro-dollars. */
export function fmtUsd(micros: number | null | undefined): string {
  const n = Number(micros ?? 0) / 1_000_000;
  const s = Math.abs(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (n < 0 ? '−$' : '$') + s;
}

/** A dollar figure from config: no cents when it is whole. */
const usdPlain = (usd: number) => (Number.isInteger(usd) ? `$${usd.toLocaleString('en-US')}` : `$${usd.toFixed(2)}`);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const STATUS_LABEL: Record<ReferralStatus, string> = {
  signed_up: 'signed up', paying: 'paying', capped: 'capped', window_ended: 'window ended',
};
export const STATUS_TONE: Record<ReferralStatus, string> = {
  signed_up: 'neutral', paying: 'green', capped: 'blue', window_ended: 'neutral',
};
export const METHOD_LABEL: Record<PayoutMethod, string> = { paypal: 'PayPal', bank: 'Bank transfer', credits: 'Platinum credits' };
export const PAYOUT_LABEL: Record<PayoutState, string> = { requested: 'requested', paid: 'paid', rejected: 'rejected' };
export const PAYOUT_TONE: Record<PayoutState, string> = { requested: 'amber', paid: 'green', rejected: 'red' };

/** The line under the offer: the cap and how long a link counts, with the program's live numbers. */
export function offerLine(t: ReferralData['terms'], cookieDays = Math.round(REF_COOKIE_MAX_AGE_S / 86400)): string {
  return `Up to ${usdPlain(t.cap_per_referral_usd)} per account. Anyone who signs up within ${plural(cookieDays, 'day')} of opening your link counts.`;
}

/** The payout card's line: when earnings clear, and what a payout takes. */
export function payoutLine(d: ReferralData): string {
  return `Earnings clear ${plural(d.terms.hold_days, 'day')} after each payment. A payout takes your whole available balance, from ${usdPlain(d.terms.min_payout_usd)}.`;
}

/** The four stat tiles, the funnel then the money. The secondary numbers (landings, on hold, requested, paid out)
 *  ride as hints under the tile they belong to, so the row stays one line of four. */
export function statTiles(s: ReferralData['stats']): { label: string; value: string; hint?: string; accent?: boolean }[] {
  return [
    { label: 'Signups', value: s.signups.toLocaleString('en-US'), hint: `${plural(s.landings_30d, 'visit')} in 30 days` },
    { label: 'Paying accounts', value: s.paying.toLocaleString('en-US') },
    { label: 'Earned', value: fmtUsd(s.earned_micros), hint: s.pending_micros > 0 ? `${fmtUsd(s.pending_micros)} on hold` : 'Net of refunds' },
    { label: 'Available', value: fmtUsd(s.available_micros), accent: true,
      hint: s.in_payout_micros > 0 ? `${fmtUsd(s.in_payout_micros)} requested`
        : s.paid_micros > 0 ? `${fmtUsd(s.paid_micros)} paid out` : undefined },
  ];
}

const STAT_LABELS = ['Signups', 'Paying accounts', 'Earned', 'Available'];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface PayoutForm { method: PayoutMethod; email: string; orgId: string }

/** Whether the form may be sent, and if not, the one sentence that says why. */
export function payoutFormState(d: ReferralData, f: PayoutForm): { canSubmit: boolean; reason: string | null } {
  const open = d.payouts.find((p) => p.id === d.open_payout_id);
  if (open) return { canSubmit: false, reason: `Your ${fmtUsd(open.amount_micros)} ${METHOD_LABEL[open.method]} request is being processed. You can request again once it is paid or rejected.` };
  const avail = d.stats.available_micros;
  const min = Math.round(d.terms.min_payout_usd * 1_000_000);
  if (avail <= 0) return { canSubmit: false, reason: `Nothing is available yet. Payouts start at ${usdPlain(d.terms.min_payout_usd)}.` };
  if (avail < min) return { canSubmit: false, reason: `Payouts start at ${usdPlain(d.terms.min_payout_usd)}. You have ${fmtUsd(avail)} available.` };
  if (f.method === 'credits') return f.orgId ? { canSubmit: true, reason: null } : { canSubmit: false, reason: 'Choose the organization to credit.' };
  if (!EMAIL_RE.test(f.email.trim())) return { canSubmit: false, reason: f.method === 'paypal' ? 'Enter your PayPal email.' : 'Enter an email we can reach you at.' };
  return { canSubmit: true, reason: null };
}

const fmtDay = (iso: string | null) => {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—';
};

/** Fallbacks so the tab renders on its own (tests); page.tsx passes the real primitives. */
const DEFAULT_UI = {
  Stat: ({ label, value, hint, tone, className = '' }: any) => h('div', { className: 'bg-zinc-950/40 px-4 py-3.5 min-w-0 ' + className },
    h('div', { className: 'text-[11px] uppercase tracking-wider text-zinc-500 truncate' }, label),
    value == null ? h('span', { className: 'skeleton', style: { display: 'block', width: '84px', height: '1.5rem', marginTop: '0.35rem' } })
      : h('div', { className: 'text-2xl mt-1 tabular-nums truncate ' + (tone || 'text-zinc-100') }, value),
    hint && h('div', { className: 'text-[11px] text-zinc-600 mt-1 truncate' }, hint)),
  Badge: ({ children }: any) => h('span', { className: 'inline-flex items-center px-1.5 py-0.5 text-[10px] tracking-wide border' }, children),
  CopyButton: ({ value, label = 'copy' }: any) => h(Button, { variant: 'ghost', size: 'sm', 'data-copy': value }, label),
  EmptyState: ({ title, hint }: any) => h('div', { className: 'ea flex flex-col items-center' }, h('div', { className: 'text-[14px] text-zinc-400 mt-3' }, title), hint && h('div', { className: 'text-[12px] text-zinc-600 mt-1' }, hint)),
  EaArt: {} as Record<string, () => any>,
  InlineError: ({ msg }: any) => (msg ? h(Frame, { role: 'alert', className: 'border-red-900/60 bg-red-950/20 text-red-300 text-[13px] px-3 py-2' }, msg) : null),
};

interface Props {
  api: { get: (p: string, o?: any) => Promise<any>; post: (p: string, b?: any, o?: any) => Promise<any> };
  me?: { orgId?: string; activeOrgId?: string; orgs?: { id: string; name: string; personal?: boolean; role?: string }[] } | null;
  toast?: { success: (m: string) => void; error: (m: string) => void };
  ui?: Partial<typeof DEFAULT_UI>;
  /** Server data to start from (tests render each state from it). */
  initialData?: ReferralData | null;
  initialError?: string;
}

export function ReferralsTab({ api, me, toast, ui: given, initialData = null, initialError = '' }: Props) {
  const ui = { ...DEFAULT_UI, ...(given || {}) };
  const { Stat, Badge, CopyButton, EmptyState, EaArt, InlineError } = ui;
  // A headed section, not a framed card: the table or the empty state below carries the one frame.
  const Card = ({ title, desc, children }: any) => h('section', { className: 'space-y-3 min-w-0' },
    h('div', null,
      h('h2', { className: 'text-[15px] leading-6 font-medium text-zinc-100' }, title),
      desc && h('p', { className: 'text-[13px] leading-5 text-zinc-500 mt-0.5' }, desc)),
    children);
  const emptyBox = (node: any) => h(Frame, { className: 'py-10' }, node);
  const [data, setData] = useState<ReferralData | null>(initialData);
  const [err, setErr] = useState(initialError);
  const [busy, setBusy] = useState(false);
  const [formErr, setFormErr] = useState('');
  const orgs = me?.orgs ?? [];
  const [form, setForm] = useState<PayoutForm>({ method: 'paypal', email: '', orgId: me?.activeOrgId || me?.orgId || orgs[0]?.id || '' });

  const load = useCallback(async () => {
    try { setData(await api.get('/v1/referrals', { quiet: true })); setErr(''); }
    catch (e: any) { if (e?.message !== 'auth') setErr(e?.body?.error || e?.message || 'Could not load your referrals.'); }
  }, [api]);
  useEffect(() => { if (!initialData) void load(); }, [load, initialData]);

  const submit = async (e: any) => {
    e?.preventDefault?.();
    if (!data) return;
    const st = payoutFormState(data, form);
    if (!st.canSubmit) { setFormErr(st.reason || ''); return; }
    setBusy(true); setFormErr('');
    try {
      const body = form.method === 'credits'
        ? { method: 'credits', org_id: form.orgId, idempotency_key: `rp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}` }
        : { method: form.method, email: form.email.trim() };
      const r = await api.post('/v1/referrals/payouts', body, { quiet: true });
      toast?.success(form.method === 'credits'
        ? `${fmtUsd(r?.payout?.amount_micros)} of Platinum credits added`
        : `Payout of ${fmtUsd(r?.payout?.amount_micros)} requested. We emailed you a confirmation.`);
      await load();
    } catch (e: any) {
      setFormErr(e?.body?.error || e?.message || 'The request failed.');
    } finally { setBusy(false); }
  };

  if (err && !data) return h('div', { className: 'max-w-5xl' }, h(InlineError, { msg: err }));
  const d = data;
  const terms = d?.terms;
  const stats = d ? statTiles(d.stats) : null;
  const fstate = d ? payoutFormState(d, form) : { canSubmit: false, reason: null };
  const paused = d && !d.enabled;

  const skel = (w: string, hgt = '0.9rem') => h('span', { className: 'skeleton', style: { display: 'inline-block', width: w, height: hgt } });
  return h('div', { className: 'max-w-5xl space-y-10', 'aria-busy': d ? undefined : 'true' },
    // ── the offer and the link ──
    h('section', { 'aria-labelledby': 'ref-offer', className: 'space-y-5' },
      h('div', null,
        h('h2', { id: 'ref-offer', className: 'text-[24px] leading-8 font-medium tracking-[-0.01em] text-zinc-100' },
          terms ? `Earn ${terms.commission_pct}% of what they pay for ${plural(terms.window_months, 'month')}` : skel('22rem', '1.4rem')),
        h('p', { className: 'text-[14px] leading-6 text-zinc-400 mt-1 max-w-[60ch]' },
          paused ? 'The referral program is paused. Links do not count new signups right now, and earnings you already have can still be paid out.'
            : terms ? offerLine(terms) : skel('16rem'))),
      h('div', { className: 'ui-field' },
        h('span', { className: 'ui-label' }, 'Your referral link'),
        !d ? h('span', { className: 'skeleton', style: { display: 'block', height: '2.5rem' } })
          : d.links
            ? h('div', { className: 'space-y-2' },
              h('div', { className: 'dx-ref-link' },
                h('code', { className: 'font-mono text-[13px] text-zinc-100 break-all min-w-0 flex-1' }, d.links.short),
                h(CopyButton, { value: d.links.short, label: 'Copy link', primary: true })),
              h('div', { className: 'flex flex-wrap items-center gap-x-2 text-[12px] text-zinc-500 min-w-0' },
                h('span', null, 'Or link to any page:'),
                h('code', { className: 'font-mono text-zinc-400 break-all' }, d.links.query),
                h(CopyButton, { value: d.links.query, label: 'Copy' })))
            : h('div', { className: 'text-[13px] text-zinc-500' }, 'No link while the program is paused.'))),

    // ── stats: the funnel, then the money ──
    h('section', { 'aria-labelledby': 'ref-stats' },
      h('h2', { id: 'ref-stats', className: 'sr-only' }, 'Your numbers'),
      h(Frame, { className: 'grid grid-cols-2 sm:grid-cols-4 gap-px bg-zinc-900' },
        (stats ?? STAT_LABELS.map((label) => ({ label, value: null }) as any)).map((t: any) =>
          h(Stat, { key: t.label, label: t.label, value: t.value, hint: t.hint, tone: t.accent ? 'text-brand-400' : undefined })))),

    // ── referred accounts ──
    h(Card, { title: 'Referred accounts' },
      !d ? h('span', { className: 'skeleton', style: { display: 'block', height: '4rem' } })
        : d.referred.length === 0
          ? emptyBox(h(EmptyState, { art: EaArt.radar?.(), title: 'No signups yet', hint: 'People who sign up through your link show up here.' }))
          : h('div', { className: 'frame overflow-x-auto -mx-px', role: 'region', 'aria-label': 'Accounts you referred', tabIndex: 0 },
            h('table', { className: 'data-table w-full text-[12px]' },
              h('caption', { className: 'sr-only' }, 'Accounts you referred'),
              h('thead', null, h('tr', null,
                h('th', { scope: 'col' }, 'Account'),
                h('th', { scope: 'col', className: 'hidden sm:table-cell' }, 'Joined'),
                h('th', { scope: 'col' }, 'Status'),
                h('th', { scope: 'col', className: 'text-right' }, 'Earned'))),
              h('tbody', null, d.referred.map((r) => h('tr', { key: r.id },
                h('td', { className: 'text-zinc-200' },
                  h('span', { className: 'font-mono' }, r.email),
                  h('div', { className: 'sm:hidden text-[11px] text-zinc-500' }, `Joined ${fmtDay(r.joined_at)}`)),
                h('td', { className: 'hidden sm:table-cell text-zinc-400 tabular-nums' }, fmtDay(r.joined_at)),
                h('td', null, h(Badge, { tone: STATUS_TONE[r.status] }, STATUS_LABEL[r.status] ?? r.status)),
                h('td', { className: 'text-right tabular-nums text-zinc-200' }, fmtUsd(r.earned_micros)))))))),

    // ── payout ──
    h(Card, {
      title: 'Request a payout',
      desc: d ? payoutLine(d) : null,
    },
      d && h('form', { onSubmit: submit, className: 'space-y-4', 'aria-describedby': 'ref-payout-why', noValidate: true },
        h('fieldset', { className: 'min-w-0' },
          h('legend', { className: 'ui-label mb-2' }, 'Method'),
          h('div', { className: 'grid grid-cols-1 sm:grid-cols-3 gap-2' },
            // The option cards of the create dialogs: a native radio (visually hidden, so keys and screen readers work
            // as usual), a square dot, the label and one line.
            (['paypal', 'bank', 'credits'] as PayoutMethod[]).map((m) => h('label', {
              key: m, className: 'dx-choice', 'data-on': form.method === m ? '' : undefined,
            },
              h('input', {
                type: 'radio', name: 'ref-method', value: m, checked: form.method === m,
                onChange: () => { setForm((f) => ({ ...f, method: m })); setFormErr(''); },
                className: 'sr-only',
              }),
              h('span', { className: 'dx-choice-dot', 'aria-hidden': true }),
              h('span', { className: 'dx-choice-text' },
                h('span', { className: 'dx-choice-title' }, METHOD_LABEL[m]),
                h('span', { className: 'dx-choice-line' },
                  m === 'paypal' ? 'Sent to your PayPal email.' : m === 'bank' ? 'We email you to arrange the transfer.' : 'Added to an organization at once.')))))),
        form.method === 'credits'
          ? h('label', { className: 'block' },
            h('span', { className: 'ui-label block mb-1.5' }, 'Organization to credit'),
            orgs.length
              ? h(NativeSelect, { className: 'w-full sm:w-80', value: form.orgId, onChange: (e: any) => setForm((f) => ({ ...f, orgId: e.target.value })) },
                orgs.map((o) => h('option', { key: o.id, value: o.id }, o.name + (o.personal ? ' (personal)' : ''))))
              : h('div', { className: 'text-[12px] text-zinc-500' }, 'You have no organization to credit.'))
          : h('label', { className: 'block' },
            h('span', { className: 'ui-label block mb-1.5' }, form.method === 'paypal' ? 'PayPal email' : 'Email for the bank transfer'),
            h(Input, {
              type: 'email', autoComplete: 'email', className: 'w-full sm:w-80', value: form.email, required: true,
              placeholder: 'you@example.com',
              onChange: (e: any) => { const v = e.target.value; setForm((f) => ({ ...f, email: v })); setFormErr(''); },
            })),
        h('div', { className: 'flex flex-wrap items-center gap-3' },
          h('button', {
            type: 'submit', className: 'btn-primary', disabled: busy || !fstate.canSubmit,
            'aria-disabled': busy || !fstate.canSubmit || undefined,
          }, busy ? 'Requesting…' : `Request ${fmtUsd(d.stats.available_micros > 0 ? d.stats.available_micros : 0)}`),
          h('p', { id: 'ref-payout-why', className: 'text-[12px] text-zinc-500 min-w-0', 'aria-live': 'polite' }, fstate.reason || '')),
        h(InlineError, { msg: formErr }))),

    // ── payout history ──
    h(Card, { title: 'Payout history' },
      !d ? h('span', { className: 'skeleton', style: { display: 'block', height: '3rem' } })
        : d.payouts.length === 0
          ? emptyBox(h(EmptyState, { art: EaArt.receipt?.(), title: 'No payouts yet', hint: 'Your payout requests and their status show up here.' }))
          : h(Frame, { className: 'overflow-x-auto -mx-px', role: 'region', 'aria-label': 'Your payout requests', tabIndex: 0 },
            h('table', { className: 'data-table w-full text-[12px]' },
              h('caption', { className: 'sr-only' }, 'Your payout requests'),
              h('thead', null, h('tr', null,
                h('th', { scope: 'col' }, 'Requested'),
                h('th', { scope: 'col', className: 'text-right' }, 'Amount'),
                h('th', { scope: 'col', className: 'hidden sm:table-cell' }, 'Method'),
                h('th', { scope: 'col' }, 'Status'))),
              h('tbody', null, d.payouts.map((p) => h('tr', { key: p.id },
                h('td', { className: 'text-zinc-400 tabular-nums' }, fmtDay(p.requested_at),
                  h('div', { className: 'sm:hidden text-[11px] text-zinc-500' }, METHOD_LABEL[p.method])),
                h('td', { className: 'text-right tabular-nums text-zinc-200' }, fmtUsd(p.amount_micros)),
                h('td', { className: 'hidden sm:table-cell text-zinc-400' }, METHOD_LABEL[p.method], p.payout_email ? h('span', { className: 'text-zinc-600' }, ` · ${p.payout_email}`) : null),
                h('td', null, h(Badge, { tone: PAYOUT_TONE[p.state] }, PAYOUT_LABEL[p.state]),
                  p.state === 'rejected' && p.reject_reason ? h('div', { className: 'text-[11px] text-zinc-500 mt-0.5' }, p.reject_reason) : null,
                  p.state === 'paid' && p.reference && p.method !== 'credits' ? h('div', { className: 'text-[11px] text-zinc-500 mt-0.5' }, `ref ${p.reference}`) : null))))))),

    // ── terms ──
    // Collapsed: the rules matter once, not on every visit.
    h('details', { className: 'dx-ref-terms text-[12px] text-zinc-500 leading-relaxed' },
      h('summary', { className: 'text-[13px] text-zinc-400 cursor-pointer select-none' }, 'Terms'),
      h('ul', { className: 'list-disc pl-5 space-y-1 mt-2' },
        h('li', null, 'Only new accounts count, and the first link a person opens wins. A referral cannot be moved later.'),
        h('li', null, 'Earnings come from real payments only: credit purchases and automatic top-ups. Trial, promotional and granted credits earn nothing.'),
        h('li', null, 'Refunds and chargebacks take back the matching earnings. Referring yourself, by another account, address or card, earns nothing.'),
        h('li', null, 'You are responsible for any tax on what you earn. We may change or end the program; earnings already available stay payable.'),
        h('li', null, 'Full terms: ', h('a', { href: '/docs/referrals', className: 'underline hover:text-zinc-300', target: '_blank', rel: 'noopener' }, 'Referral program'), '.'))),
  );
}
