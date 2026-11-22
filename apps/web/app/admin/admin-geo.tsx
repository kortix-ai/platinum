'use client';

// GEO: is Platinum the answer AI engines and Google give a developer who asks where to run agent code, week by week.
// Tiles compare the newest complete week with the one before; the week in progress shows apart; a trend over every
// stored week; then the detail: engines, questions won and lost, rivals, Google, pages, what needs a person.
//
// Read: GET /internal/admin/geo.json (apps/api/src/adminGeo.ts): at most 52 weekly rows the platinum-geo agent pushes
// (Monday for the finished week, daily for the running one). The data changes daily, so this view polls every 5 min.
//
// Written as typed JSX like admin-growth.tsx.

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';
import {
  GEO_PATH, deltaLabel, engineLabel, engineRows, isGeoReport, kpis, newQueries, pct, pickWeeks, trendEngines, trendRows,
  usd, weekRange, wonLost, type GeoKpi, type GeoReport, type GeoWeek,
} from '@/lib/geo-admin';

const POLL_MS = 5 * 60_000;
/** Only a pull request on GitHub becomes a link: the row is pushed data, never an href we did not expect. */
const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

interface Props {
  token: string;
  apiJSON: (path: string, token: string) => Promise<unknown>;
  /** The trend charts (recharts, client only), given the rows and engines; absent in a server render. */
  charts?: (rows: ReturnType<typeof trendRows>, engines: string[]) => ReactNode;
}

const when = (v: string | null | undefined) => {
  if (!v) return '—';
  const d = new Date(v);
  return Number.isFinite(d.getTime())
    ? d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : '—';
};

function useGeo(token: string, apiJSON: Props['apiJSON']) {
  const [state, setState] = useState<{ data: GeoReport | null; err: string | null }>({ data: null, err: null });
  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const body = await apiJSON(GEO_PATH, token);
      if (mine !== seq.current) return;
      if (!isGeoReport(body)) throw new Error('unexpected geo.json shape');
      setState({ data: body, err: null });
    } catch (e) {
      if (mine !== seq.current) return;
      setState((s) => ({ data: s.data, err: e instanceof Error ? e.message : String(e) }));
    }
  }, [token, apiJSON]);
  useEffect(() => {
    void load();
    const t = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, POLL_MS);
    window.addEventListener('pt:admin-refresh', load);
    return () => { seq.current++; clearInterval(t); window.removeEventListener('pt:admin-refresh', load); };
  }, [load]);
  return { ...state, reload: load };
}

function Th({ children, num = false, title }: { children: ReactNode; num?: boolean; title?: string }) {
  return <th className={`whitespace-nowrap ${num ? 'text-right' : ''}`} title={title}>{children}</th>;
}

function Num({ children, dim = false }: { children: ReactNode; dim?: boolean }) {
  return <td className={`whitespace-nowrap text-right tabular-nums ${dim ? 'text-zinc-500' : 'text-zinc-300'}`}>{children}</td>;
}

function Heading({ children, note }: { children: ReactNode; note?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 border-t border-zinc-800 px-3 py-2">
      <span className="text-[11px] uppercase tracking-wider text-zinc-500">{children}</span>
      {note && <span className="text-[11px] text-zinc-600">{note}</span>}
    </div>
  );
}

function Delta({ k }: { k: GeoKpi }) {
  const label = deltaLabel(k.delta, k.money);
  if (!label) return null;
  // Spend going up is not good news; every other tile is.
  const good = k.id === 'spend' ? (k.delta ?? 0) < 0 : (k.delta ?? 0) > 0;
  const cls = k.delta === 0 ? 'text-zinc-500' : good ? 'text-emerald-400' : 'text-amber-400';
  return <span className={`ml-2 text-xs tabular-nums ${cls}`} title="change vs the week before">{label}</span>;
}

function Tiles({ cur, prev }: { cur: GeoWeek; prev: GeoWeek | null }) {
  return (
    <div className="grid grid-cols-2 gap-px border-b border-zinc-800 bg-zinc-800 lg:grid-cols-5" aria-label="this week against the week before">
      {kpis(cur, prev).map((k) => (
        <div key={k.id} className="bg-zinc-950 px-3 py-3 last:col-span-2 lg:last:col-span-1" title={k.title}>
          <div className="label">{k.label}</div>
          <div className="mt-1 text-2xl tabular-nums">{k.value}<Delta k={k} /></div>
          <div className="mt-0.5 text-[10px] text-zinc-600">{k.sub}</div>
        </div>
      ))}
    </div>
  );
}

function Running({ w }: { w: GeoWeek }) {
  return (
    <div className="border-b border-zinc-800 px-3 py-2 text-xs text-zinc-400" aria-label="this week so far">
      <span className="text-[11px] uppercase tracking-wider text-zinc-500">this week so far</span>
      <span className="ml-3">{w.week} · {weekRange(w)}:</span>
      <span className="ml-2 tabular-nums">questions named {w.ai.named_questions.length} / {w.panel_size}</span>
      <span className="ml-3 tabular-nums">non-brand impressions {w.search.nonbrand_impressions}</span>
      <span className="ml-3 tabular-nums">clicks {w.search.clicks}</span>
      <span className="ml-3 tabular-nums">pages indexed {w.pages.indexed} / {w.pages.live}</span>
      <span className="ml-3 tabular-nums">spend {usd(w.spend_usd)}</span>
    </div>
  );
}

function Engines({ cur, prev }: { cur: GeoWeek; prev: GeoWeek | null }) {
  const rows = engineRows(cur, prev);
  return (
    <div className="table-scroll">
      <table className="w-full text-xs data-table" aria-label="answers by engine">
        <thead className="bg-zinc-950 text-zinc-500"><tr className="text-left">
          <Th>engine</Th><Th num>answers</Th>
          <Th num title="answers that named Platinum">named Platinum</Th>
          <Th num title="answers that cited a platinum.dev page">cited platinum.dev</Th>
          <Th num>named, week before</Th>
        </tr></thead>
        <tbody className="divide-y divide-zinc-900">
          {rows.map((r) => (
            <tr key={r.id}>
              <td className="whitespace-nowrap text-zinc-200">{r.label}</td>
              <Num dim={r.answers === 0}>{r.answers}</Num>
              <Num dim={r.named === 0}>{r.named} <span className="text-zinc-600">{pct(r.named, r.answers)}</span></Num>
              <Num dim={r.cited === 0}>{r.cited}</Num>
              <Num dim>{r.prev ? <>{r.prev.named} of {r.prev.answers} <span className="text-zinc-600">{pct(r.prev.named, r.prev.answers)}</span></> : '—'}</Num>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function QuestionList({ items, empty }: { items: string[]; empty: string }) {
  if (!items.length) return <div className="px-3 pb-3 text-xs text-zinc-500">{empty}</div>;
  return <ul className="list-disc space-y-1 px-3 pb-3 pl-7 text-xs text-zinc-300">{items.map((q) => <li key={q}>{q}</li>)}</ul>;
}

function Search({ cur, prev }: { cur: GeoWeek; prev: GeoWeek | null }) {
  const s = cur.search, p = prev?.search;
  const rows: [string, number, number | undefined][] = [
    ['non-brand impressions', s.nonbrand_impressions, p?.nonbrand_impressions],
    ['non-brand clicks', s.nonbrand_clicks, p?.nonbrand_clicks],
    ['all impressions', s.impressions, p?.impressions],
    ['all clicks', s.clicks, p?.clicks],
  ];
  const clusters = Object.entries(s.clusters).sort((a, b) => b[1].impressions - a[1].impressions);
  const fresh = newQueries(cur, prev);
  return (
    <>
      <div className="table-scroll">
        <table className="w-full text-xs data-table" aria-label="Google search">
          <thead className="bg-zinc-950 text-zinc-500"><tr className="text-left"><Th> </Th><Th num>{cur.week}</Th><Th num>{prev?.week ?? 'week before'}</Th></tr></thead>
          <tbody className="divide-y divide-zinc-900">
            {rows.map(([label, a, b]) => <tr key={label}><td className="text-zinc-300">{label}</td><Num>{a}</Num><Num dim>{b ?? '—'}</Num></tr>)}
          </tbody>
        </table>
      </div>
      <div className="px-3 py-2 text-xs text-zinc-400">
        <div><span className="text-zinc-500">by cluster: </span>
          {clusters.length ? clusters.map(([id, c]) => `${id} ${c.impressions}/${c.clicks}${c.position === null ? '' : ` pos ${c.position}`}`).join(' · ') : 'none'}
        </div>
        <div className="mt-1"><span className="text-zinc-500">new non-brand queries: </span>
          {fresh.length ? fresh.map(([q, n]) => `${q} (${n})`).join(' · ') : 'none'}
        </div>
      </div>
    </>
  );
}

function Pages({ cur }: { cur: GeoWeek }) {
  const p = cur.pages;
  return (
    <>
      {p.shipped.length > 0 && (
        <div className="table-scroll">
          <table className="w-full text-xs data-table" aria-label="pages shipped">
            <thead className="bg-zinc-950 text-zinc-500"><tr className="text-left"><Th>shipped</Th><Th>lever</Th><Th>status</Th><Th>PR</Th></tr></thead>
            <tbody className="divide-y divide-zinc-900">
              {p.shipped.map((x) => (
                <tr key={x.slug}>
                  <td className="text-zinc-200">{x.slug}</td>
                  <td className="text-zinc-400">{x.lever ?? '—'}</td>
                  <td className="text-zinc-400">{x.status ?? '—'}</td>
                  <td className="whitespace-nowrap">{x.pr && PR_URL.test(x.pr) ? <a className="text-brand-400 hover:underline" href={x.pr} target="_blank" rel="noreferrer">#{x.pr.split('/').pop()}</a> : (x.pr ?? '—')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="space-y-1 px-3 py-2 text-xs text-zinc-400">
        <div><span className="text-zinc-500">went live: </span>{p.went_live.join(', ') || 'none'}</div>
        <div><span className="text-zinc-500">judged: </span>{p.judged.map((j) => `${j.slug} ${j.verdict ?? ''}`.trim()).join('; ') || 'none'}</div>
      </div>
      {p.not_indexed.length > 0 && (
        <div className="table-scroll">
          <table className="w-full text-xs data-table" aria-label="pages not indexed">
            <thead className="bg-zinc-950 text-zinc-500"><tr className="text-left"><Th>not indexed yet</Th><Th>Google says</Th><Th num>days live</Th></tr></thead>
            <tbody className="divide-y divide-zinc-900">
              {p.not_indexed.map((x) => (
                <tr key={x.slug}>
                  <td className="text-zinc-200">{x.slug}</td>
                  <td className="text-zinc-400">{x.state}</td>
                  <Num dim={x.days_live < 7}>{x.days_live}</Num>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

/** The report itself, given the data: what the panel shows once geo.json has answered. */
export function GeoReportView({ r, charts }: { r: GeoReport; charts?: Props['charts'] }) {
  const { current, previous, running } = pickWeeks(r.weeks);
  if (!r.weeks.length) {
    return (
      <div className="p-6 text-center text-xs text-zinc-500">
        no GEO weeks yet: the platinum-geo agent pushes the finished week every Monday and the week in progress daily
      </div>
    );
  }
  const newest = running ?? current;
  const rows = trendRows(r.weeks);
  const engines = trendEngines(r.weeks);
  const wl = current ? wonLost(current, previous) : null;
  return (
    <div>
      {current
        ? (
          <>
            <div className="px-3 pt-2 text-[11px] text-zinc-500">
              {current.week} · {weekRange(current)}{previous ? ` against ${previous.week}` : ' (no earlier week to compare)'}
            </div>
            <Tiles cur={current} prev={previous} />
          </>
        )
        : <div className="border-b border-zinc-800 px-3 py-2 text-xs text-zinc-500">no complete week yet; the first one closes on Sunday</div>}
      {running && <Running w={running} />}
      {charts && rows.length > 1 && (
        <>
          <Heading note="* = week still running">trend</Heading>
          {charts(rows, engines)}
        </>
      )}
      {current && wl && (
        <>
          <Heading note={`the ${current.panel_size} buyer questions never name Platinum`}>AI answers</Heading>
          <Engines cur={current} prev={previous} />
          <Heading note="named this week, not the week before">questions won</Heading>
          <QuestionList items={wl.won} empty="none" />
          <Heading>questions lost</Heading>
          <QuestionList items={wl.lost} empty="none" />
          <Heading>rivals named most</Heading>
          <div className="px-3 pb-3 text-xs text-zinc-300">
            {current.ai.rivals.length ? current.ai.rivals.map(([n, k]) => `${n} ${k}`).join(' · ') : 'none'}
          </div>
          <Heading note="www.platinum.dev only; the last two days of the newest week are Google's fresh, not yet final numbers">Google search</Heading>
          <Search cur={current} prev={previous} />
          <Heading>pages</Heading>
          <Pages cur={current} />
        </>
      )}
      {newest && newest.needs_person.length > 0 && (
        <>
          <Heading note={newest.week}>needs a person</Heading>
          <ul className="list-disc space-y-1 px-3 pb-3 pl-7 text-xs text-amber-400">{newest.needs_person.map((x) => <li key={x}>{x}</li>)}</ul>
        </>
      )}
    </div>
  );
}

export default function GeoView({ token, apiJSON, charts }: Props) {
  const { data, err, reload } = useGeo(token, apiJSON);
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-3 border-b border-zinc-800 p-3">
        <span className="text-[11px] text-zinc-500">measured by the platinum-geo agent (Kortix Company): AI answers, Google Search Console, pages, spend</span>
        <div className="ml-auto flex items-center gap-3">
          {data && <span className="text-[11px] text-zinc-600">last push {when(data.updated_at)}</span>}
          <button type="button" className="btn-secondary" onClick={() => void reload()}>
            <RefreshCw className="h-3 w-3" strokeWidth={1.5} /> refresh
          </button>
        </div>
      </div>
      {err && <div role="alert" className="border-b border-zinc-800 px-3 py-2 text-xs text-red-400">{err}</div>}
      {!data
        ? <div className="p-6 text-xs text-zinc-500" role="status" aria-label="loading GEO">loading…</div>
        : <GeoReportView r={data} charts={charts} />}
    </div>
  );
}

export { engineLabel };
