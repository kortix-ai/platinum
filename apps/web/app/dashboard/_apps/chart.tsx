'use client';

// One of an app's numbers over time: a line, or several of the same measure. Pointing at it, or the arrow keys, reads
// out that moment in place of the latest value. Charts that share `at` read out the same moment.

import type { KeyboardEvent, PointerEvent } from 'react';

/** One line. Where there are several, `label` names each, and a `look` keeps the others behind the one that matters. */
export type Series<P> = { value: (p: P) => number | null; label?: string; look?: 'quiet' | 'dashed' };

const W = 600, H = 100;
const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export function Chart<P extends { t: number }>({ label, over, points, from, to, max, series, fmt, note, at, onAt }: {
  label: string;
  /** The range in words, for a screen reader: `last hour`. */
  over: string;
  /** In time order. */
  points: P[]; from: number; to: number; max: number; series: Series<P>[];
  fmt: (v: number) => string;
  /** Said after the value: `of 1 GiB`. */
  note?: (p: P) => string;
  /** The moment read out; null is the latest. */
  at: number | null; onAt: (t: number | null) => void;
}) {
  const seen = points.filter((p) => p.t >= from && p.t <= to), last = seen.length - 1;
  const x = (t: number) => ((t - from) / (to - from)) * W;
  const y = (v: number) => H - Math.min(1, v / (max || 1)) * (H - 2) - 1;
  // A gap in the samples (the app was down) breaks the line instead of bridging it.
  const gap = last > 0 ? 3 * ((seen[last].t - seen[0].t) / last) : Infinity;
  const line = (value: Series<P>['value']) => {
    let d = '', prev: P | null = null;
    for (const p of seen) {
      const v = value(p);
      if (v == null) { prev = null; continue; }
      d += `${!prev || p.t - prev.t > gap ? 'M' : 'L'}${x(p.t).toFixed(1)} ${y(v).toFixed(1)}`;
      prev = p;
    }
    return d;
  };
  const nearest = (t: number) => seen.reduce((best, p, k) => (Math.abs(p.t - t) < Math.abs(seen[best].t - t) ? k : best), 0);
  const i = at == null ? last : nearest(at), cur = seen[i] as P | undefined;
  const values = cur ? series.map((s) => s.value(cur)) : [], sampled = values.some((v) => v != null);
  const after = cur && sampled ? note?.(cur) : '';
  const when = at != null && cur ? clock(cur.t) : 'Now';
  const said = sampled ? series.map((s, k) => `${s.label ? `${s.label} ` : ''}${values[k] == null ? 'no sample' : fmt(values[k])}`).join(', ') + (after ? ` ${after}` : '') : 'no sample';
  const peak = Math.max(0, ...seen.flatMap((p) => series.map((s) => s.value(p) ?? 0)));

  const move = (e: PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    if (seen.length) onAt(seen[nearest(from + ((e.clientX - r.left) / r.width) * (to - from))].t);
  };
  const key = (e: KeyboardEvent) => {
    const next = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: last }[e.key];
    if (e.key === 'Escape') onAt(null);
    else if (next != null && seen.length) { e.preventDefault(); onAt(seen[Math.min(last, Math.max(0, next))].t); }
  };
  const left = cur ? `${(x(cur.t) / W) * 100}%` : 0;
  return (
    <figure className="ap-chart">
      <figcaption>
        <span>{label}</span>
        {!sampled ? <span className="ap-chart-v">No sample</span> : series.map((s, k) => (
          <span key={k} className="ap-chart-v tabular-nums">
            {s.label && <><i className="ap-chart-key" data-look={s.look} aria-hidden /><small>{s.label} </small></>}
            {values[k] == null ? 'No sample' : fmt(values[k])}{k === series.length - 1 && after && <small> {after}</small>}
          </span>
        ))}
        <span className="ap-chart-t tabular-nums">{when}</span>
      </figcaption>
      {/* A slider over the samples, so a screen reader says each one it is moved to. */}
      <div className="ap-plot" tabIndex={0} role="slider" aria-label={`${label}, ${over}, peak ${fmt(peak)}`}
        aria-valuemin={0} aria-valuemax={Math.max(0, last)} aria-valuenow={Math.max(0, i)} aria-valuetext={cur ? `${said} at ${clock(cur.t)}` : said}
        onPointerMove={move} onPointerDown={move} onPointerLeave={(e) => { if (e.pointerType !== 'touch') onAt(null); }} onBlur={() => onAt(null)} onKeyDown={key}>
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden>
          {series.map((s, k) => <path key={k} d={line(s.value)} data-look={s.look} fill="none" stroke="currentColor" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />)}
        </svg>
        {at != null && sampled && <span className="ap-cross" style={{ left }} />}
        {at != null && values.map((v, k) => v != null && <span key={k} className="ap-dot" data-look={series[k].look} style={{ left, top: `${(y(v) / H) * 100}%` }} />)}
        <span className="ap-max tabular-nums" aria-hidden>{fmt(max)}</span>
      </div>
      <div className="ap-axis tabular-nums" aria-hidden><span>{clock(from)}</span><span>{clock(to)}</span></div>
    </figure>
  );
}
