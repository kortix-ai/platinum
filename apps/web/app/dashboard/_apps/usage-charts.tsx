'use client';

// CPU and memory over the last hour or day: two small line charts, one measure each. Pointing at one (or the arrow
// keys) reads out that moment in place of the latest value.

import { useState, type KeyboardEvent, type PointerEvent } from 'react';
import { Segmented } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/feedback';
import { fmtMem, metricPoints, type App, type Point } from '@/lib/apps';
import { useApps, useLive } from './parts';

type Range = '1h' | '24h';

export function UsageCharts({ app }: { app: App }) {
  const { api } = useApps();
  const [range, setRange] = useState<Range>('1h');
  const { data, error } = useLive<{ points: Point[]; limit: number }>(`metrics:${app.id}:${range}`, () => api.get(`/v1/apps/${app.id}/metrics?range=${range}`, { quiet: true }).then((r: any) => ({ points: metricPoints(r), limit: Number(r?.mem_limit_mb) || app.ramMb || 0 })),
    () => (range === '1h' ? 20_000 : 120_000));
  if (error?.status === 404 && !data) return null;   // an older API has no metrics: say nothing rather than show a dead panel
  const points = data?.points ?? [];
  const top = Math.max(100, ...points.map((p) => p.cpu ?? 0));
  // An app can have had more memory then than now: each sample is read against its own limit, on an axis that fits them all.
  const limitOf = (p: Point) => p.limit ?? data?.limit ?? 0;
  const sampled = points.filter((p) => p.mem != null);
  return (
    <section>
      <div className="ap-hrow"><h2 className="ap-h">Usage</h2>
        <Segmented name="usage-range" label="Time range" value={range} onChange={(v) => setRange(v as Range)} options={[{ value: '1h', label: '1 hour' }, { value: '24h', label: '24 hours' }]} />
      </div>
      {!data && !error ? <div className="ap-charts"><Skeleton height={150} /><Skeleton height={150} /></div>
        : points.length < 2 ? <p className="ap-nodata">{error ? 'Usage could not be loaded.' : 'No samples yet. They start a minute or two after the app does.'}</p>
          : <div className="ap-charts">
            <LineChart label="CPU" points={points} range={range} value={(p) => p.cpu} max={Math.ceil(top / 50) * 50} fmt={(v) => `${v.toFixed(v < 10 ? 1 : 0)}%`} />
            <LineChart label="Memory" points={points} range={range} value={(p) => p.mem} max={Math.max(0, ...sampled.map(limitOf)) || data?.limit || Math.max(1, ...sampled.map((p) => p.mem ?? 0))} fmt={(v) => fmtMem(v)} limit={limitOf} />
          </div>}
    </section>
  );
}

const W = 600, H = 100;
function LineChart({ label, points, range, value, max, fmt, limit }: { label: string; points: Point[]; range: Range; value: (p: Point) => number | null; max: number; fmt: (v: number) => string; limit?: (p: Point) => number }) {
  const [at, setAt] = useState<number | null>(null);
  const end = points[points.length - 1].t, start = end - (range === '1h' ? 3_600_000 : 86_400_000);
  const x = (p: Point) => Math.max(0, ((p.t - start) / (end - start)) * W);
  const y = (v: number) => H - Math.min(1, v / max) * (H - 2) - 1;
  const seen = points.filter((p) => p.t >= start);
  // A gap in the samples (the app was down) breaks the line instead of bridging it.
  const gap = 3 * (seen.length > 1 ? (seen[seen.length - 1].t - seen[0].t) / (seen.length - 1) : Infinity);
  let d = '', prev: Point | null = null;
  for (const p of seen) {
    const v = value(p);
    if (v == null) { prev = null; continue; }
    d += `${!prev || p.t - prev.t > gap ? 'M' : 'L'}${x(p).toFixed(1)} ${y(v).toFixed(1)}`;
    prev = p;
  }
  const i = at != null && at < seen.length ? at : seen.length - 1;
  const cur = seen[i], v = value(cur), most = limit?.(cur), of = most ? ` of ${fmt(most)}` : '';
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect(), t = start + ((e.clientX - r.left) / r.width) * (end - start);
    setAt(seen.reduce((best, p, k) => (Math.abs(p.t - t) < Math.abs(seen[best].t - t) ? k : best), 0));
  };
  const key = (e: KeyboardEvent) => {
    const by = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
    if (by) { e.preventDefault(); setAt(Math.min(seen.length - 1, Math.max(0, i + by))); } else if (e.key === 'Escape') setAt(null);
  };
  const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const peak = Math.max(0, ...seen.map((p) => value(p) ?? 0));
  return (
    <figure className="ap-chart">
      <figcaption><span>{label}</span><span className="ap-chart-v tabular-nums">{v == null ? 'No sample' : fmt(v)}{of && <small>{of}</small>}</span><span className="ap-chart-t tabular-nums">{at != null ? clock(cur.t) : 'Now'}</span></figcaption>
      <div className="ap-plot" tabIndex={0} role="img" aria-label={`${label}, last ${range === '1h' ? 'hour' : '24 hours'}: ${v == null ? 'no sample' : fmt(v) + of} at ${clock(cur.t)}, peak ${fmt(peak)}`}
        onPointerMove={move} onPointerDown={move} onPointerLeave={() => setAt(null)} onBlur={() => setAt(null)} onKeyDown={key}>
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden><path d={d} fill="none" stroke="currentColor" strokeWidth={1.5} vectorEffect="non-scaling-stroke" /></svg>
        {at != null && v != null && <><span className="ap-cross" style={{ left: `${(x(cur) / W) * 100}%` }} /><span className="ap-dot" style={{ left: `${(x(cur) / W) * 100}%`, top: `${(y(v) / H) * 100}%` }} /></>}
        <span className="ap-max tabular-nums" aria-hidden>{fmt(max)}</span>
      </div>
      <div className="ap-axis tabular-nums" aria-hidden><span>{clock(start)}</span><span>{clock(end)}</span></div>
    </figure>
  );
}
