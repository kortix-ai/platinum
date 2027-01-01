'use client';

// CPU and memory over the last hour or day: two small charts, one measure each, read at the same moment. The
// Observability page draws the same ones, and disk, over its own range.

import { useState, type ComponentProps } from 'react';
import { Segmented } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/feedback';
import { fmtMem, metricPoints, type App, type Point } from '@/lib/apps';
import { Chart } from './chart';
import { useApps, useLive } from './parts';

type Range = '1h' | '24h';

export function UsageCharts({ app }: { app: App }) {
  const { api } = useApps();
  const [range, setRange] = useState<Range>('1h');
  const [at, setAt] = useState<number | null>(null);
  const { data, error } = useLive<{ points: Point[]; limit: number }>(`metrics:${app.id}:${range}`, () => api.get(`/v1/apps/${app.id}/metrics?range=${range}`, { quiet: true }).then((r: any) => ({ points: metricPoints(r), limit: Number(r?.mem_limit_mb) || app.ramMb || 0 })),
    () => (range === '1h' ? 20_000 : 120_000));
  if (error?.status === 404 && !data) return null;   // an older API has no metrics: say nothing rather than show a dead panel
  const points = data?.points ?? [];
  const to = points.at(-1)?.t ?? 0;
  const shared = { points, to, from: to - (range === '1h' ? 3_600_000 : 86_400_000), over: range === '1h' ? 'last hour' : 'last 24 hours', at, onAt: setAt };
  return (
    <section>
      <div className="ap-hrow"><h2 className="ap-h">Usage</h2>
        <Segmented name="usage-range" label="Time range" value={range} onChange={(v) => setRange(v as Range)} options={[{ value: '1h', label: '1 hour' }, { value: '24h', label: '24 hours' }]} />
      </div>
      {!data && !error ? <div className="ap-charts"><Skeleton height={150} /><Skeleton height={150} /></div>
        : points.length < 2 ? <p className="ap-nodata">{error ? 'Usage could not be loaded.' : 'No samples yet. They start a minute or two after the app does.'}</p>
          : <div className="ap-charts">
            <UsagePlots {...shared} limit={data?.limit ?? 0} />
          </div>}
    </section>
  );
}

/** CPU and memory, and with `disk` the fullest disk, where the API says it. `limit` is the memory the app has now (MiB). */
export function UsagePlots({ limit, disk = false, ...shared }: Pick<ComponentProps<typeof Chart<Point>>, 'points' | 'step' | 'from' | 'to' | 'over' | 'at' | 'onAt' | 'marks' | 'picked' | 'onPick'> & { limit: number; disk?: boolean }) {
  const { points } = shared, top = Math.max(100, ...points.map((p) => p.cpu ?? 0));
  // An app can have had more memory then than now: each sample is read against its own limit, on an axis that fits them all.
  // What its programs hold, where the VMs say it. Never both in one line: the step between them would read as the app's.
  const own = points.some((p) => p.own != null), memOf = (p: Point) => (own ? p.own ?? null : p.mem), limitOf = (p: Point) => (own ? p.ownLimit : p.limit) ?? limit;
  const sampled = points.filter((p) => memOf(p) != null), most = disk ? Math.max(0, ...points.map((p) => p.diskLimit ?? 0)) : 0;
  return (
    <>
      <Chart {...shared} label="CPU" series={[{ value: (p) => p.cpu }]} max={Math.ceil(top / 50) * 50} fmt={(v) => `${v.toFixed(v < 10 ? 1 : 0)}%`} />
      <Chart {...shared} label={own ? 'Memory' : 'VM memory'} series={[{ value: memOf }]} max={Math.max(0, ...sampled.map(limitOf)) || limit || Math.max(1, ...sampled.map((p) => memOf(p) ?? 0))} fmt={(v) => fmtMem(v)}
        note={(p) => [limitOf(p) && `of ${fmtMem(limitOf(p))}`, !own && 'with file cache'].filter(Boolean).join(', ')} />
      {/* It is measured apart from the rest, so the last sample can be without it: this one goes by its own last. */}
      {most > 0 && <Chart {...shared} points={points.filter((p) => p.disk != null)} label="Disk" series={[{ value: (p) => p.disk ?? null }]} max={most} fmt={(v) => fmtMem(v)} note={(p) => (p.diskLimit ? `of ${fmtMem(p.diskLimit)}` : '')} />}
    </>
  );
}
