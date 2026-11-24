'use client';

// orgs → referral payouts: the PayPal and bank requests users made from their
// Referrals page, and the credits payouts that were granted at once
// (API: apps/api/src/api/referralsAdmin.ts; program: apps/api/src/referrals.ts).
//
// Read:  GET  /internal/admin/referral-payouts?state=requested|paid|rejected|all
//        GET  /internal/admin/referral-payouts/:id          (the earnings it pays)
// Write: POST /internal/admin/referral-payouts/:id/paid     { reference }  behind a confirm
//        POST /internal/admin/referral-payouts/:id/reject   { reason }     behind a confirm
//        POST /internal/admin/referral-payouts/reconcile                   (run the sweep now)
// Every write is audited server-side before it answers.
//
// Typed JSX like admin-card-links.tsx.

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { CaretRight as ChevronRight, ArrowClockwise as RefreshCw } from '@phosphor-icons/react';
import { InlineError } from '@/components/inline-error';

type ApiFetch = (path: string, token: string, opts?: RequestInit) => Promise<Response>;
type Confirm = (props: { title: string; subtitle?: string; body: string; confirmLabel?: string; tone?: string }) => Promise<boolean>;

export type PayoutState = 'requested' | 'paid' | 'rejected';
export interface PayoutRow {
  id: string; user_id: string; user_email: string | null; amount_micros: number; method: 'paypal' | 'bank' | 'credits';
  state: PayoutState; payout_email: string | null; target_org_id: string | null; reference: string | null; reject_reason: string | null;
  requested_at: string | null; decided_at: string | null; decided_by: string | null; earnings: number;
}
export interface PayoutTotal { state: PayoutState; method: string; count: number; amount_micros: number }
export interface PayoutList {
  state: PayoutState | 'all';
  payouts: PayoutRow[];
  totals: PayoutTotal[];
  earnings: { pending_micros: number; available_micros: number; in_payout_micros: number; paid_micros: number; rejected_self: number };
}

export const FILTERS: { id: PayoutState | 'all'; label: string }[] = [
  { id: 'requested', label: 'open' }, { id: 'paid', label: 'paid' }, { id: 'rejected', label: 'rejected' }, { id: 'all', label: 'all' },
];
export const METHOD: Record<string, string> = { paypal: 'PayPal', bank: 'bank transfer', credits: 'credits' };

export const usd = (micros: number | null | undefined) => {
  const n = Number(micros ?? 0) / 1_000_000;
  return `${n < 0 ? '−' : ''}$${Math.abs(n).toFixed(2)}`;
};

/** Count and sum per state across methods, and the open queue on its own. */
export function summarize(totals: PayoutTotal[]): Record<PayoutState, { count: number; amount_micros: number }> {
  const out: Record<PayoutState, { count: number; amount_micros: number }> = {
    requested: { count: 0, amount_micros: 0 }, paid: { count: 0, amount_micros: 0 }, rejected: { count: 0, amount_micros: 0 },
  };
  for (const t of totals || []) {
    const s = out[t.state];
    if (!s) continue;
    s.count += Number(t.count) || 0;
    s.amount_micros += Number(t.amount_micros) || 0;
  }
  return out;
}

const when = (v: string | null) => {
  if (!v) return '—';
  const d = new Date(v);
  return Number.isFinite(d.getTime()) ? d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
};

async function readJson(r: Response): Promise<any> { return r.json().catch(() => ({})); }

function Earnings({ id, token, apiFetch }: { id: string; token: string; apiFetch: ApiFetch }) {
  const [rows, setRows] = useState<any[] | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    let live = true;
    void apiFetch(`/internal/admin/referral-payouts/${encodeURIComponent(id)}`, token).then(async (r) => {
      const j = await readJson(r);
      if (!live) return;
      if (!r.ok) setErr(j?.error || `${r.status}`);
      else setRows(Array.isArray(j?.earnings) ? j.earnings : []);
    }, (e: unknown) => { if (live) setErr(String(e)); });
    return () => { live = false; };
  }, [id, token, apiFetch]);
  if (err) return <div className="px-3 py-3 text-[11px] text-red-400">{err}</div>;
  if (!rows) return <div className="px-3 py-3 text-[11px] text-zinc-400">loading earnings…</div>;
  if (rows.length === 0) return <div className="px-3 py-3 text-[11px] text-zinc-400">no earnings attached.</div>;
  return (
    <div className="px-3 pb-3 table-scroll">
      <table className="w-full text-[11px] data-table">
        <caption className="sr-only">earnings this payout pays</caption>
        <thead className="bg-zinc-950 text-zinc-400"><tr className="text-left"><th>cash at</th><th>kind</th><th>referred</th><th className="text-right">cash</th><th className="text-right">rate</th><th className="text-right">earned</th><th>note</th></tr></thead>
        <tbody className="divide-y divide-zinc-900">
          {rows.map((e) => (
            <tr key={e.id}>
              <td className="whitespace-nowrap tabular-nums text-zinc-300">{when(e.source_at)}</td>
              <td className="text-zinc-400">{e.kind}</td>
              <td className="text-zinc-400">{e.referred_email ?? e.referred_user_id}<div className="font-mono text-[10px] text-zinc-400">{e.referred_org_id}</div></td>
              <td className="text-right tabular-nums text-zinc-400">{usd(e.cash_cents * 10_000)}</td>
              <td className="text-right tabular-nums text-zinc-400">{(e.rate_bp / 100).toFixed(2)}%</td>
              <td className="text-right tabular-nums text-zinc-200">{usd(e.amount_micros)}</td>
              <td className="text-zinc-400">{e.note ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Decide({ row, kind, token, apiFetch, uiConfirm, onDone }: {
  row: PayoutRow; kind: 'paid' | 'reject'; token: string; apiFetch: ApiFetch; uiConfirm: Confirm; onDone: (msg: string) => void;
}) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const field = kind === 'paid' ? 'reference' : 'reason';
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!note.trim()) { setErr(kind === 'paid' ? 'write the payment reference (PayPal transaction id, bank reference)' : 'write the reason the user will see'); return; }
    const ok = await uiConfirm(kind === 'paid'
      ? { title: `Mark ${usd(row.amount_micros)} paid?`, subtitle: `${row.user_email ?? row.user_id} · ${METHOD[row.method]}`, body: `Its earnings move to paid. Reference: ${note.trim()}`, confirmLabel: 'Mark paid' }
      : { title: `Reject ${usd(row.amount_micros)}?`, subtitle: `${row.user_email ?? row.user_id} · ${METHOD[row.method]}`, body: `Its earnings return to the user's available balance. Reason: ${note.trim()}`, confirmLabel: 'Reject', tone: 'danger' });
    if (!ok) return;
    setBusy(true); setErr('');
    try {
      const r = await apiFetch(`/internal/admin/referral-payouts/${encodeURIComponent(row.id)}/${kind}`, token, { method: 'POST', body: JSON.stringify({ [field]: note.trim() }) });
      const j = await readJson(r);
      if (!r.ok) { setErr(j?.error || `${r.status}`); return; }
      onDone(kind === 'paid' ? `marked ${usd(row.amount_micros)} paid (${j.earnings} earning(s)).` : `rejected ${usd(row.amount_micros)}; ${j.earnings} earning(s) back to available.`);
    } catch (e2) { setErr(String(e2)); } finally { setBusy(false); }
  };
  return (
    <form onSubmit={submit} className="flex flex-wrap items-end gap-2 px-3 py-2 text-xs" aria-label={kind === 'paid' ? `mark ${row.id} paid` : `reject ${row.id}`}>
      <label className="min-w-0 flex-1"><span className="label">{kind === 'paid' ? 'payment reference' : 'reason (shown to the user)'}</span>
        <input className="input w-full" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} autoFocus
          placeholder={kind === 'paid' ? 'PayPal 5TY12345AB6789012' : 'PayPal account not found'} /></label>
      <button type="submit" className={kind === 'paid' ? 'btn-primary' : 'btn-secondary'} disabled={busy}>{busy ? 'saving…' : kind === 'paid' ? 'mark paid' : 'reject'}</button>
      <InlineError msg={err} busy={busy} className="w-full text-[11px] text-red-400" />
    </form>
  );
}

export default function ReferralPayoutsView({ token, apiFetch, uiConfirm }: { token: string; apiFetch: ApiFetch; uiConfirm: Confirm }) {
  const [filter, setFilter] = useState<PayoutState | 'all'>('requested');
  const [data, setData] = useState<PayoutList | null>(null);
  const [err, setErr] = useState('');
  const [rev, setRev] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const [deciding, setDeciding] = useState<{ id: string; kind: 'paid' | 'reject' } | null>(null);
  const [notice, setNotice] = useState('');
  const reload = useCallback(() => setRev((n) => n + 1), []);

  useEffect(() => {
    let live = true;
    void apiFetch(`/internal/admin/referral-payouts?state=${filter}`, token).then(async (r) => {
      const j = await readJson(r);
      if (!live) return;
      if (!r.ok) { setErr(j?.error || `${r.status}`); return; }
      setErr(''); setData(j);
    }, (e: unknown) => { if (live) setErr(String(e)); });
    return () => { live = false; };
  }, [apiFetch, token, filter, rev]);

  useEffect(() => {
    window.addEventListener('pt:admin-refresh', reload);
    return () => window.removeEventListener('pt:admin-refresh', reload);
  }, [reload]);

  const reconcile = async () => {
    const r = await apiFetch('/internal/admin/referral-payouts/reconcile', token, { method: 'POST' });
    const j = await readJson(r);
    setNotice(r.ok ? `sweep: released ${j.released}, accrued ${j.written} row(s) for ${j.orgs} org(s).` : `sweep failed: ${j?.error || r.status}`);
    reload();
  };

  const sum = data ? summarize(data.totals) : null;
  const rows = data?.payouts ?? null;

  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-3 border-b border-zinc-800 p-3">
        <div role="group" aria-label="filter by state" className="flex flex-wrap gap-1">
          {FILTERS.map((f) => (
            <button key={f.id} type="button" aria-pressed={filter === f.id}
              className={filter === f.id ? 'btn-primary' : 'btn-secondary'} onClick={() => { setFilter(f.id); setOpen(null); setDeciding(null); }}>
              {f.label}{f.id !== 'all' && sum ? ` · ${sum[f.id as PayoutState].count}` : ''}
            </button>
          ))}
        </div>
        <div className="ml-auto flex gap-2">
          <button type="button" className="btn-secondary" onClick={() => void reconcile()}>run sweep</button>
          <button type="button" className="btn-secondary" onClick={reload}><RefreshCw className="h-3 w-3" strokeWidth={1.5} /> refresh</button>
        </div>
      </div>

      {sum && data && (
        <dl className="grid grid-cols-2 gap-px border-b border-zinc-800 bg-zinc-900 text-xs sm:grid-cols-3 lg:grid-cols-6">
          {[
            ['open requests', `${usd(sum.requested.amount_micros)}`, `${sum.requested.count} to pay`],
            ['paid out', usd(sum.paid.amount_micros), `${sum.paid.count} payout(s), credits included`],
            ['rejected', usd(sum.rejected.amount_micros), `${sum.rejected.count} request(s)`],
            ['available to users', usd(data.earnings.available_micros), 'not requested yet'],
            ['on hold', usd(data.earnings.pending_micros), 'inside the refund window'],
            ['self-payment flags', String(data.earnings.rejected_self), 'earnings rejected for review'],
          ].map(([label, value, hint]) => (
            <div key={label} className="bg-zinc-950 px-3 py-2.5">
              <dt className="text-[10px] uppercase tracking-wider text-zinc-400">{label}</dt>
              <dd className="mt-0.5 text-[15px] tabular-nums text-zinc-100">{value}</dd>
              <dd className="text-[10px] text-zinc-400">{hint}</dd>
            </div>
          ))}
        </dl>
      )}

      {notice && <div role="status" className="border-b border-zinc-800 px-3 py-2 text-[11px] text-zinc-400">{notice}</div>}
      {err ? <div role="alert" className="p-4 text-xs text-red-400">{err}</div>
        : !rows ? <div role="status" className="p-4 text-xs text-zinc-400">loading referral payouts…</div>
        : rows.length === 0 ? <div className="p-6 text-center text-xs text-zinc-400">{filter === 'requested' ? 'no open payout requests.' : 'no payouts here.'}</div>
        : (
          <div className="table-scroll">
            <table className="w-full text-xs data-table">
              <caption className="sr-only">referral payouts</caption>
              <thead className="bg-zinc-950 text-zinc-400"><tr className="text-left">
                <th></th><th>requested</th><th>user</th><th className="text-right">amount</th><th>method</th><th>pay to</th><th>state</th><th className="pr-3 text-right">actions</th>
              </tr></thead>
              <tbody className="divide-y divide-zinc-900">
                {rows.map((row) => [
                  <tr key={row.id}>
                    <td>
                      <button type="button" className="text-zinc-400 hover:text-zinc-200" aria-label={`earnings for ${row.id}`} aria-expanded={open === row.id}
                        onClick={() => setOpen(open === row.id ? null : row.id)}>
                        <ChevronRight className={`h-3.5 w-3.5 transition-transform ${open === row.id ? 'rotate-90' : ''}`} strokeWidth={1.5} />
                      </button>
                    </td>
                    <td className="whitespace-nowrap tabular-nums text-zinc-300">{when(row.requested_at)}</td>
                    <td className="text-zinc-300">{row.user_email ?? '—'}<div className="font-mono text-[10px] text-zinc-400">{row.user_id}</div></td>
                    <td className="text-right tabular-nums text-zinc-100">{usd(row.amount_micros)}<div className="text-[10px] text-zinc-400">{row.earnings} earning(s)</div></td>
                    <td className="text-zinc-400">{METHOD[row.method] ?? row.method}</td>
                    <td className="text-zinc-400 break-all">{row.method === 'credits' ? <span className="font-mono text-[11px]">{row.target_org_id}</span> : row.payout_email}</td>
                    <td>
                      <span className={`badge ${row.state === 'paid' ? 'b-run' : row.state === 'requested' ? 'b-stop' : 'b-err'}`}>{row.state === 'requested' ? 'open' : row.state}</span>
                      {row.reference && <div className="text-[10px] text-zinc-400">ref {row.reference}</div>}
                      {row.reject_reason && <div className="text-[10px] text-zinc-400">{row.reject_reason}</div>}
                    </td>
                    <td className="whitespace-nowrap pr-2 text-right">
                      {row.state === 'requested' ? (
                        <>
                          <button type="button" className="btn-ghost" onClick={() => setDeciding({ id: row.id, kind: 'paid' })}>mark paid</button>
                          <button type="button" className="btn-ghost danger" onClick={() => setDeciding({ id: row.id, kind: 'reject' })}>reject</button>
                        </>
                      ) : <span className="text-[10px] text-zinc-400">{row.decided_by ? `by ${row.decided_by}` : ''} {when(row.decided_at)}</span>}
                    </td>
                  </tr>,
                  deciding?.id === row.id ? (
                    <tr key={`${row.id}-decide`} className="bg-zinc-950/30">
                      <td></td>
                      <td colSpan={7}>
                        <Decide row={row} kind={deciding.kind} token={token} apiFetch={apiFetch} uiConfirm={uiConfirm}
                          onDone={(msg) => { setNotice(msg); setDeciding(null); reload(); }} />
                      </td>
                    </tr>
                  ) : null,
                  open === row.id ? (
                    <tr key={`${row.id}-earnings`} className="bg-zinc-950/30">
                      <td></td>
                      <td colSpan={7} className="pb-1"><Earnings id={row.id} token={token} apiFetch={apiFetch} /></td>
                    </tr>
                  ) : null,
                ])}
              </tbody>
            </table>
          </div>
        )}
    </div>
  );
}
