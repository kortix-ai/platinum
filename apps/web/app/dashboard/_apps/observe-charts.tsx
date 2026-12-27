'use client';

// The visits to an app over time, as our proxy saw them: how long the app took, how many came, how many failed and what
// they carried. The charts read out the same moment. A static site has these too: no VM is asked for them.

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/feedback';
import { axisTop, cappedAt, fmtBytes, fmtMs, mayBeLow, requestsPath, visits, type Problem, type Range, type Span, type Visit, type Visits } from '@/lib/appObserve';
import { Chart, type Dot } from './chart';
import { useSaved } from './use-saved';

export const EVERY: Record<Range, number> = { '1h': 30_000, '6h': 60_000, '24h': 120_000, '7d': 600_000, '30d': 600_000 };
export const OVER: Record<Range, string> = { '1h': 'last hour', '6h': 'last 6 hours', '24h': 'last 24 hours', '7d': 'last 7 days', '30d': 'last 30 days' };

/** With `on` false nothing is asked. `off`: this API has no such numbers. */
export function useRequests(app: string, range: Range, vm: string, on: boolean) {
  const { data, asking, problem, reload } = useSaved(JSON.stringify(['requests', app, range, vm]), on ? () => requestsPath(app, range, vm) : null, visits, () => EVERY[range]);
  return { data, asking, problem, reload, off: !on || (problem?.kind === 'off' && !data) };
}

const many = (n: number) => (n < 10_000 ? n.toLocaleString() : Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(n));
const share = (v: number) => v > 0 && v < 0.05 ? '<0.1%' : `${v > 0 && v < 10 ? +v.toFixed(1) : Math.round(v)}%`;
const errors = (n: number) => `${many(n)} ${n === 1 ? 'error' : 'errors'}`;
const rate = (p: { requests: number; errors: number }) => (p.requests ? (100 * p.errors) / p.requests : null);
const stepOf = (ms: number) => (ms >= 3_600_000 ? `${ms / 3_600_000} h` : `${ms / 60_000} min`);
/** What a count comes to, where it was counted. */
const of = (f: (p: Visit) => number) => (p: Visit) => (p.short ? null : f(p));
const came = of((p) => p.requests), sent = of((p) => p.out), got = of((p) => p.in);
const most = (points: Visit[], ...of: Array<(p: Visit) => number | null>) => Math.max(0, ...points.flatMap((p) => of.map((f) => f(p) ?? 0)));

export function RequestCharts({ data, asking, problem, reload, range, vm = '', slow, picked, onPick }: { data?: Visits; asking: boolean; problem: Problem | null; reload: () => void; range: Range; vm?: string; /** The slowest requests that can be opened. */ slow?: Dot[]; picked?: Span | null; onPick?: (s: Span) => void }) {
  const [at, setAt] = useState<number | null>(null);
  if (!data) {
    if (asking) return <section aria-label="Requests" aria-busy><Skeleton height={236} /><div className="ob-charts"><Skeleton height={168} /><Skeleton height={168} /><Skeleton height={168} /></div></section>;
    return <section aria-label="Requests"><Unread problem={problem} what="Requests" reload={reload} /></section>;
  }
  const { points, total, capped, from, to } = data, now = points.at(-1), per = `in ${stepOf(data.step)}`;
  const shared = { points, bucket: data.step, from, to, over: OVER[range], at, onAt: setAt, picked, onPick, missing: data.missing, marks: data.releases.map((r) => ({ t: r.t, label: `#${r.number}` })) };
  // None were counted, and some were not: how many there were is not known.
  const unknown = !total.requests && data.missing.length > 0;
  // The step that is still running has counted only a part: drawn, it would look like a drop.
  const counted = now && points.length > 1 && now.t + data.step > to ? points.slice(0, -1) : points;
  return (
    <section aria-label="Requests" className="ob-requests">
      <Chart {...shared} named dots={slow && { label: 'Slow requests', all: slow }} label="Latency" fmt={fmtMs} max={axisTop(most(points, (p) => p.p95, (p) => p.p99), 100)} whole={{ values: [total.p95, null, null] }}
        series={[{ label: 'p95', value: (p) => p.p95 }, { label: 'p50', look: 'quiet', value: (p) => p.p50 }, { label: 'p99', look: 'dashed', value: (p) => p.p99 }]} />
      <div className="ob-charts">
        <Chart {...shared} points={counted} label="Requests" fmt={many} max={axisTop(most(counted, came), 10)} whole={{ values: [unknown ? null : total.requests] }}
          series={[{ value: came }]} note={(p) => per + (p.wakes ? `, ${many(p.wakes)} woke the app` : '')} />
        <Chart {...shared} label="Error rate" fmt={share} max={Math.min(100, axisTop(most(points, rate), 5))} whole={{ values: [rate(total)], note: errors(total.errors) }}
          series={[{ value: rate }]} note={(p) => errors(p.errors)} />
        <Chart {...shared} points={counted} label="Traffic" fmt={fmtBytes} max={axisTop(most(counted, sent, got), 1000)} whole={{ values: unknown ? [null, null] : [points.reduce((n, p) => n + p.out, 0), points.reduce((n, p) => n + p.in, 0)] }}
          series={[{ label: 'out', value: sent }, { label: 'in', look: 'quiet', value: got }]} />
      </div>
      {capped.length > 0 && <p className="ob-skipped ob-note">{many(capped.reduce((n, c) => n + c.requests, 0))} requests{vm && ' of the whole app'} were not counted {cappedAt(capped, to)}.</p>}
      {data.unsure != null && <p className="ob-note">{mayBeLow(data.unsure, to)}.</p>}
      {problem && <p className="ob-note" role="status">{problem.says}</p>}
    </section>
  );
}

/** Why there is nothing to draw. */
export function Unread({ problem, what, reload }: { problem: Problem | null; what: string; reload: () => void }) {
  return (
    <div className="ap-nodata">{problem?.kind === 'down' ? `${what} are not available right now. Trying again…` : problem?.says}
      {(problem?.kind === 'down' || problem?.kind === 'failed') && <Button size="sm" className="ml-3" onClick={reload}>Try again</Button>}
    </div>
  );
}
