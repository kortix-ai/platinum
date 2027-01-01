'use client';

// The visits to an app over time, as our proxy saw them: how long the app took, how many came, how many failed and what
// they carried; and the CPU, memory and disk its VMs used. All of them read out the same moment. A static site has the
// visits only.

import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/feedback';
import { axisTop, cappedAt, fmtBytes, fmtMs, mayBeLow, RANGES, requestsPath, visits, type Problem, type Range, type Span, type Visit, type Visits } from '@/lib/appObserve';
import { metricPoints, type App, type Point } from '@/lib/apps';
import { Chart, type Dot } from './chart';
import { UsagePlots } from './usage-charts';
import { useSaved } from './use-saved';

export const EVERY: Record<Range, number> = { '1h': 30_000, '6h': 60_000, '24h': 120_000, '7d': 600_000, '30d': 600_000 };
const OVER: Record<Range, string> = { '1h': 'last hour', '6h': 'last 6 hours', '24h': 'last 24 hours', '7d': 'last 7 days', '30d': 'last 30 days' };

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

type Read<T> = { data?: T; asking: boolean; problem: Problem | null; reload: () => void; off: boolean };
type Over = { range: Range; vm?: string; picked?: Span | null; onPick?: (s: Span) => void };
type Shared = Over & { at: number | null; onAt: (t: number | null) => void };

export function ObserveCharts({ app, requests, usage, slow, ...over }: { app: App; requests: Read<Visits>; usage?: Read<Usage>; /** The slowest requests that can be opened. */ slow?: Dot[] } & Over) {
  const [at, onAt] = useState<number | null>(null);
  return (
    <>
      {/* A static site has nothing else here: it says why, and comes back by itself when the API can answer. */}
      {(!requests.off || !usage) && <RequestCharts {...requests} {...over} slow={slow} at={at} onAt={onAt} />}
      {usage && !usage.off && <Resources app={app} {...usage} {...over} at={at} onAt={onAt} releases={requests.data?.releases} />}
    </>
  );
}

function RequestCharts({ data, asking, problem, reload, range, vm, slow, picked, onPick, at, onAt }: Read<Visits> & Shared & { slow?: Dot[] }) {
  if (!data) {
    if (asking) return <section aria-label="Requests" aria-busy><Skeleton height={236} /><div className="ob-charts"><Skeleton height={168} /><Skeleton height={168} /><Skeleton height={168} /></div></section>;
    return <section aria-label="Requests"><Unread problem={problem} what="Requests" reload={reload} /></section>;
  }
  const { points, total, capped, from, to } = data, now = points.at(-1), per = `in ${stepOf(data.step)}`;
  const shared = { points, bucket: data.step, from, to, over: OVER[range], picked, onPick, at, onAt, missing: data.missing, marks: data.releases.map((r) => ({ t: r.t, label: `#${r.number}` })) };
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

type Usage = { points: Point[]; step: number; limit: number; /** how often in a row the disks could not be read */ noDisk: number; /** when it was asked */ now: number };
/** Seconds between two samples in the two ranges of an API that does not say it. */
const SAMPLED: Partial<Record<Range, number>> = { '1h': 60, '24h': 900 };
/** What the VMs used. The last hour and day are kept by the control plane itself, so they are there without the store too. */
export function useUsage(app: App, range: Range, vm: string, on: boolean) {
  const key = JSON.stringify(['usage', app.id, range, vm]), had = useRef<{ key: string; points: Point[]; noDisk: number }>(null);
  const { data, asking, problem, reload } = useSaved<Usage>(key, on ? () => `/v1/apps/${encodeURIComponent(app.id)}/metrics?${new URLSearchParams({ range, ...(vm ? { vm } : {}) })}` : null, (r) => {
    // An older API passes over `vm`, and answers another range with the last hour.
    const step = r?.step_s ?? (vm ? undefined : SAMPLED[range]);
    if (!step) throw Object.assign(new Error('not what was asked'), { status: 404 });
    let points = metricPoints(r);
    const before = had.current?.key === key ? had.current : null, noDisk = r.disk_unavailable ? 1 + (before?.noDisk ?? 0) : 0;
    // What was read of the disks before is still true of its time.
    if (noDisk && before) {
      const then = new Map(before.points.map((p) => [p.t, p]));
      points = points.map((p) => ({ ...p, disk: then.get(p.t)?.disk, diskLimit: then.get(p.t)?.diskLimit }));
    }
    had.current = { key, points, noDisk };
    return { points, step: step * 1000, limit: Number(r?.mem_limit_mb) || app.ramMb || 0, now: Date.now(), noDisk };
    // The store is mostly busy with someone else then, and soon free.
  }, (d) => (d?.noDisk && d.noDisk < 4 ? 3000 : EVERY[range]));
  return { data, asking, problem, reload, off: !on || (problem?.kind === 'off' && !data) };
}

function Resources({ app, data, asking, problem, reload, range, releases = [], picked, onPick, at, onAt }: Read<Usage> & Shared & { app: App; releases?: Visits['releases'] }) {
  // The first step starts before the range does, and the API's clock may be ahead of this one.
  const points = data?.points ?? [], now = data?.now ?? 0, to = Math.max(now, points.at(-1)?.t ?? 0), from = Math.min(now - RANGES[range], points[0]?.t ?? Infinity);
  return (
    <section aria-busy={asking || undefined} className="ob-usage">
      <h2 className="ap-h">Resources</h2>
      {!data ? (asking ? <div className="ob-charts"><Skeleton height={168} /><Skeleton height={168} /><Skeleton height={168} /></div>
        : <Unread problem={problem} what="CPU and memory" reload={reload} />)
        : !points.length ? <p className="ap-nodata">{app.createdAt && Date.parse(app.createdAt) > from ? 'No samples yet. They start a minute or two after the app does.' : 'No samples in this time.'}</p>
          : <div className="ob-charts" data-two={!points.some((p) => p.diskLimit) || undefined}>
            <UsagePlots points={points} step={data.step} from={from} to={to} over={OVER[range]} picked={picked} onPick={onPick} at={at} onAt={onAt} disk limit={data.limit} marks={releases.map((r) => ({ t: r.t, label: `#${r.number}` }))} />
          </div>}
      {data && !problem && data.noDisk > 1 && <p className="ob-note" role="status">Disk could not be read right now. Trying again…</p>}
      {data && problem && <p className="ob-note" role="status">{problem.says}</p>}
    </section>
  );
}

/** Why there is nothing to draw. */
function Unread({ problem, what, reload }: { problem: Problem | null; what: string; reload: () => void }) {
  return (
    <div className="ap-nodata">{problem?.says.replace(/^Not available/, `${what} are not available`)}
      {(problem?.kind === 'down' || problem?.kind === 'failed') && <Button size="sm" className="ml-3" onClick={reload}>Try again</Button>}
    </div>
  );
}
