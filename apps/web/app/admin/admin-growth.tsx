'use client';

// growth → signups / campaigns: who signed up, whether they came back, how they
// got credit (paid, promo, grant), and every campaign: promotion codes and the
// mailed cards' QR links (page opens and clicks). Tables only.
//
// Read: GET /internal/admin/growth.json?days=7|30|90 (apps/api/src/adminGrowth.ts).
// The API answers from a 60 s analytics cache on the admin read pool, so this
// view polls once a minute and never holds a request connection.
//
// Written as typed JSX like admin-user-agents.tsx and admin-card-links.tsx.

import { AdminSignupSources } from './admin-signup-sources';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowClockwise as RefreshCw } from '@phosphor-icons/react';
import { Button } from '@/components/ui/button';
import { Frame } from '@/components/ui/data';
import {
  GROWTH_WINDOWS, ago, cameBackLabel, clicksLine, creditLine, isGrowthReport, pct, usd, usesLabel,
  visibleCampaigns, visibleSignups, type CampaignKind, type GrowthReport, type GrowthWindow,
} from '@/lib/growth-admin';

const POLL_MS = 60_000;

interface Props {
  token: string;
  view: 'signups' | 'campaigns';
  apiJSON: (path: string, token: string) => Promise<unknown>;
}

const when = (v: string | null) => {
  if (!v) return '—';
  const d = new Date(v);
  return Number.isFinite(d.getTime())
    ? d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : '—';
};

const SOURCE_BADGE: Record<string, string> = { paid: 'b-run', promo: 'b-stop', grant: 'b-mut', none: 'b-mut' };
const CAME_BACK_CLASS: Record<string, string> = { yes: 'text-emerald-400', no: 'text-zinc-500', 'too new': 'text-zinc-600' };

function useGrowth(token: string, days: GrowthWindow, apiJSON: Props['apiJSON']) {
  const [state, setState] = useState<{ days: number; data: GrowthReport | null; err: string | null }>({ days, data: null, err: null });
  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const body = await apiJSON(`/internal/admin/growth.json?days=${days}`, token);
      if (mine !== seq.current) return;
      if (!isGrowthReport(body)) throw new Error('unexpected growth.json shape');
      setState({ days, data: body, err: null });
    } catch (e) {
      if (mine !== seq.current) return;
      setState((s) => ({ days, data: s.days === days ? s.data : null, err: e instanceof Error ? e.message : String(e) }));
    }
  }, [token, days, apiJSON]);
  useEffect(() => {
    void load();
    const t = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, POLL_MS);
    window.addEventListener('pt:admin-refresh', load);
    return () => { seq.current++; clearInterval(t); window.removeEventListener('pt:admin-refresh', load); };
  }, [load]);
  const current = state.days === days ? state : { days, data: null, err: null };
  return { ...current, reload: load };
}

function Th({ children, num = false, title }: { children: ReactNode; num?: boolean; title?: string }) {
  return <th className={`whitespace-nowrap ${num ? 'text-right' : ''}`} title={title}>{children}</th>;
}

function Num({ children, dim = false }: { children: ReactNode; dim?: boolean }) {
  return <td className={`whitespace-nowrap text-right tabular-nums ${dim ? 'text-zinc-500' : 'text-zinc-300'}`}>{children}</td>;
}

function Skeleton({ heads }: { heads: string[] }) {
  return (
    <div className="table-scroll" role="status" aria-label="loading growth">
      <table className="w-full text-xs data-table">
        <thead className="bg-zinc-950 text-zinc-500"><tr className="text-left">{heads.map((h) => <th key={h}>{h}</th>)}</tr></thead>
        <tbody className="divide-y divide-zinc-900">
          {Array.from({ length: 6 }, (_, i) => (
            <tr key={i}>{heads.map((h) => <td key={h}><span className="skeleton block h-2.5" style={{ width: 60 }} /></td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Summary({ r }: { r: GrowthReport }) {
  const s = r.summary;
  return (
    <div className="table-scroll border-b border-zinc-800">
      <table className="w-full text-xs data-table" aria-label="growth summary">
        <thead className="bg-zinc-950 text-zinc-500"><tr className="text-left">
          <Th num title="customers who signed up in the window (internal and test accounts left out)">signups</Th>
          <Th num>verified</Th>
          <Th num title={`a login, API key use or new sandbox ${r.came_back_after_hours} h or more after sign-up (billed compute alone does not count); only accounts that old are judged`}>came back</Th>
          <Th num>ran a sandbox</Th>
          <Th num>promo</Th>
          <Th num>paid</Th>
          <Th num>paid $</Th>
          <Th num>spent $</Th>
          <Th num title="every org in this region, not only new users">cash in (all orgs)</Th>
          <Th num title="claims of live codes; the e2e loops disable their codes after each run">promo claims</Th>
          <Th num title="page opens of the mailed cards' QR links">card opens</Th>
        </tr></thead>
        <tbody>
          <tr>
            <Num>{s.signups}</Num>
            <Num>{s.verified} <span className="text-zinc-600">{pct(s.verified, s.signups)}</span></Num>
            <Num>{s.came_back} / {s.judged} <span className="text-zinc-600">{pct(s.came_back, s.judged)}</span></Num>
            <Num>{s.ran_sandbox} <span className="text-zinc-600">{pct(s.ran_sandbox, s.signups)}</span></Num>
            <Num>{s.promo}</Num>
            <Num>{s.paid} <span className="text-zinc-600">{pct(s.paid, s.signups)}</span></Num>
            <Num>{usd(s.paid_usd)}</Num>
            <Num>{usd(s.spent_usd)}</Num>
            <Num>{usd(s.cash_in_window_usd)} <span className="text-zinc-600">({s.cash_payments_in_window})</span></Num>
            <Num>{s.promo_claims_in_window}</Num>
            <Num>{s.card_opens_in_window}</Num>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

function SignupsTable({ r, showInternal, now }: { r: GrowthReport; showInternal: boolean; now: number }) {
  const rows = visibleSignups(r.signups, showInternal);
  if (rows.length === 0) return <div className="p-6 text-center text-xs text-zinc-500">no signups in the last {r.days} days</div>;
  return (
    <div className="table-scroll" role="region" aria-label="signups table" tabIndex={0}>
      <table className="w-full text-xs data-table">
        <thead className="bg-zinc-950 text-zinc-500"><tr className="text-left">
          <Th>signed up</Th><Th>email</Th><Th>verified</Th><Th>source</Th>
          <Th title={`active again ${r.came_back_after_hours} h or more after sign-up`}>came back</Th>
          <Th title="latest of login, API key use, new sandbox">last seen</Th>
          <Th title="the last billing settle that charged this workspace for compute">last billed</Th>
          <Th num>sandboxes</Th><Th num>spent</Th><Th>credit</Th><Th>promo codes</Th><Th num>keys</Th>
        </tr></thead>
        <tbody className="divide-y divide-zinc-900">
          {rows.map((s) => {
            const back = cameBackLabel(s.came_back);
            return (
              <tr key={s.user_id} className={s.internal ? 'opacity-60' : ''}>
                <td className="whitespace-nowrap text-zinc-400">{when(s.signed_up_at)}</td>
                <td className="max-w-[16rem] truncate text-zinc-200" title={s.email}>
                  {s.email}
                  {s.internal && <span className="ml-2 badge b-mut">{s.internal}</span>}
                </td>
                <td className={s.verified ? 'text-zinc-300' : 'text-amber-400'}>{s.verified ? 'yes' : 'no'}</td>
                <td><span className={`badge ${SOURCE_BADGE[s.source]}`}>{s.source}</span></td>
                <td className={`whitespace-nowrap ${CAME_BACK_CLASS[back]}`}>{back}</td>
                <td className="whitespace-nowrap text-zinc-400" title={when(s.last_seen_at)}>{ago(s.last_seen_at, now)}</td>
                <td className="whitespace-nowrap text-zinc-500" title={when(s.last_usage_at)}>{ago(s.last_usage_at, now)}</td>
                <Num dim={s.sandboxes === 0}>{s.sandboxes >= 1001 ? '1000+' : s.sandboxes}</Num>
                <Num dim={s.spent_usd === 0}>{usd(s.spent_usd)}</Num>
                <td className="whitespace-nowrap text-zinc-400">{creditLine(s)}</td>
                <td className="max-w-[14rem] truncate text-zinc-400" title={s.promotions.join(', ')}>{s.promotions.join(', ') || '—'}</td>
                <Num dim={s.api_keys === 0}>{s.api_keys}</Num>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function CampaignsTable({ r, kind, showAll, now }: { r: GrowthReport; kind: CampaignKind; showAll: boolean; now: number }) {
  const rows = visibleCampaigns(r.campaigns, kind, showAll);
  if (rows.length === 0) return <div className="p-6 text-center text-xs text-zinc-500">no campaigns match</div>;
  return (
    <div className="table-scroll" role="region" aria-label="campaigns table" tabIndex={0}>
      <table className="w-full text-xs data-table">
        <thead className="bg-zinc-950 text-zinc-500"><tr className="text-left">
          <Th>campaign</Th><Th>kind</Th><Th>code / link</Th><Th>group</Th><Th>status</Th>
          <Th num title="promo: claims (of the cap); card: page opens">uses</Th>
          <Th num>last {r.days}d</Th><Th>last use</Th>
          <Th num title="claimers billed for compute after the claim">used compute</Th>
          <Th num title="claimers who paid cash after the claim">paid</Th><Th num>paid $</Th>
          <Th num>credit given</Th><Th num title="promo credit that expired unspent">expired unused</Th>
          <Th title="what people clicked on the card page: book a call · email us · start on their own">book · email · self</Th>
        </tr></thead>
        <tbody className="divide-y divide-zinc-900">
          {rows.map((c) => (
            <tr key={`${c.kind}:${c.id}`} className={c.enabled ? '' : 'opacity-60'}>
              <td className="max-w-[16rem] truncate text-zinc-200" title={c.name}>{c.name}</td>
              <td><span className={`badge whitespace-nowrap ${c.kind === 'card' ? 'b-run' : 'b-mut'}`}>{c.kind === 'card' ? 'card' : 'code'}</span></td>
              <td className="whitespace-nowrap font-mono text-[11px] text-zinc-400">{c.code}</td>
              <td className="whitespace-nowrap text-zinc-500">{c.group ?? '—'}</td>
              <td className={c.enabled ? 'text-zinc-300' : 'text-zinc-500'}>{c.enabled ? 'live' : 'disabled'}</td>
              <Num dim={c.uses === 0}>{usesLabel(c.uses, c.cap)}</Num>
              <Num dim={c.uses_in_window === 0}>{c.uses_in_window}</Num>
              <td className="whitespace-nowrap text-zinc-400" title={when(c.last_use_at)}>{ago(c.last_use_at, now)}</td>
              <Num dim>{c.used_compute ?? '—'}</Num>
              <Num dim={!c.paid}>{c.paid ?? '—'}</Num>
              <Num dim={!c.paid_usd}>{c.paid_usd === null ? '—' : usd(c.paid_usd)}</Num>
              <Num dim>{c.granted_usd === null ? '—' : usd(c.granted_usd)}</Num>
              <Num dim>{c.expired_unused_usd === null ? '—' : usd(c.expired_unused_usd)}</Num>
              <td className="whitespace-nowrap tabular-nums text-zinc-400">{clicksLine(c)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function OpensTable({ r, now }: { r: GrowthReport; now: number }) {
  return (
    <div className="border-t border-zinc-800">
      <div className="px-3 py-2 text-[11px] uppercase tracking-wider text-zinc-500">latest card opens</div>
      {r.recent_opens.length === 0
        ? <div className="px-3 pb-4 text-xs text-zinc-500">no card has been opened yet</div>
        : (
          <div className="table-scroll">
            <table className="w-full text-xs data-table" aria-label="latest card opens">
              <thead className="bg-zinc-950 text-zinc-500"><tr className="text-left">
                <Th>when</Th><Th>card</Th><Th>action</Th><Th>device</Th><Th>where</Th>
              </tr></thead>
              <tbody className="divide-y divide-zinc-900">
                {r.recent_opens.map((o, i) => (
                  <tr key={`${o.card_id}:${o.at}:${i}`}>
                    <td className="whitespace-nowrap text-zinc-400" title={when(o.at)}>{ago(o.at, now)}</td>
                    <td className="text-zinc-200">{o.label} <span className="font-mono text-[11px] text-zinc-500">{o.card_id}</span></td>
                    <td className="text-zinc-300">{o.action}</td>
                    <td className="text-zinc-400">{o.device}</td>
                    <td className="text-zinc-400">{[o.city, o.country].filter(Boolean).join(', ') || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
    </div>
  );
}

export default function GrowthView({ token, view, apiJSON }: Props) {
  const [days, setDays] = useState<GrowthWindow>(7);
  const [showInternal, setShowInternal] = useState(false);
  const [kind, setKind] = useState<CampaignKind>('all');
  const [showAll, setShowAll] = useState(false);
  const { data, err, reload } = useGrowth(token, days, apiJSON);
  const now = data ? Date.parse(data.generated_at) : Date.now();

  return (
    <div className="min-w-0">
      {view === 'signups' && <AdminSignupSources token={token} apiJSON={apiJSON} />}
      <div className="flex flex-wrap items-center gap-3 border-b border-zinc-800 p-3">
        <Frame className="inline-flex overflow-hidden" role="group" aria-label="window">
          {GROWTH_WINDOWS.map((d) => (
            <button key={d} type="button" aria-pressed={days === d} onClick={() => setDays(d)}
              className={`px-2.5 py-1 text-[11px] ${days === d ? 'bg-brand-500/15 text-brand-400' : 'text-zinc-500 hover:text-zinc-200'}`}>
              {d} days
            </button>
          ))}
        </Frame>
        {view === 'signups' ? (
          <label className="flex items-center gap-1.5 text-[11px] text-zinc-400">
            <input type="checkbox" checked={showInternal} onChange={(e) => setShowInternal(e.target.checked)} />
            show internal + test accounts{data ? ` (${data.summary.internal})` : ''}
          </label>
        ) : (
          <>
            <Frame className="inline-flex overflow-hidden" role="group" aria-label="campaign kind">
              {(['all', 'promo', 'card'] as const).map((k) => (
                <button key={k} type="button" aria-pressed={kind === k} onClick={() => setKind(k)}
                  className={`px-2.5 py-1 text-[11px] ${kind === k ? 'bg-brand-500/15 text-brand-400' : 'text-zinc-500 hover:text-zinc-200'}`}>
                  {k === 'all' ? 'all' : k === 'promo' ? 'promo codes' : 'mailed cards'}
                </button>
              ))}
            </Frame>
            <label className="flex items-center gap-1.5 text-[11px] text-zinc-400">
              <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />
              show disabled codes
            </label>
          </>
        )}
        <div className="ml-auto flex items-center gap-3">
          {data && <span className="text-[11px] text-zinc-600">as of {when(data.generated_at)}{data.truncated ? ' · first 1000 signups' : ''}</span>}
          <Button variant="secondary" onClick={() => void reload()}>
            <RefreshCw className="h-3 w-3" strokeWidth={1.5} /> refresh
          </Button>
        </div>
      </div>
      {err && <div role="alert" className="border-b border-zinc-800 px-3 py-2 text-xs text-red-400">{err}</div>}
      {!data
        ? <Skeleton heads={view === 'signups' ? ['signed up', 'email', 'verified', 'source', 'came back', 'last seen', 'sandboxes'] : ['campaign', 'kind', 'code / link', 'uses', 'last']} />
        : (
          <>
            <Summary r={data} />
            {view === 'signups'
              ? <SignupsTable r={data} showInternal={showInternal} now={now} />
              : (<><CampaignsTable r={data} kind={kind} showAll={showAll} now={now} /><OpensTable r={data} now={now} /></>)}
          </>
        )}
    </div>
  );
}
