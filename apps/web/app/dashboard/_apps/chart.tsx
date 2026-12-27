'use client';

// One of an app's numbers over time: a line, or several of the same measure. Pointing at it, or the arrow keys, reads
// out that moment in place of the latest value. Charts that share `at` read out the same moment. With `onPick`, a drag
// across it picks a time, and Enter the time from one sample to the next.

import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { fmtAt, type Span } from '@/lib/appObserve';

/** One line. Where there are several, `label` names each, and a `look` keeps the others behind the one that matters. */
export type Series<P> = { value: (p: P) => number | null; label?: string; look?: 'quiet' | 'dashed' };

/** One of what the lines are made of: a request that was slow. `label` is read out while it is pointed at or focused. */
export type Dot = { key: string; t: number; v: number; label: string; onOpen: () => void };

/** Something that happened: a release. */
export type Mark = { t: number; label: string };

const W = 600, H = 100;

/** From the newest on: what is on top of the one after it goes, and a label is written where it has room. */
function placed(marks: Array<Mark & { at: number }>): Array<Mark & { at: number; left: boolean; said: boolean }> {
  const out = [];
  let line = 200, free = 100;
  for (const m of [...marks].sort((a, b) => b.t - a.t)) {
    if (line - m.at < 0.7) continue;
    const left = m.at > 93, end = left ? m.at : m.at + 7, said = end <= free;
    if (said) free = end - 7;
    line = m.at;
    out.push({ ...m, left, said });
  }
  return out;
}

export function Chart<P extends { t: number }>({ label, over, points, step, bucket, from, to, max, series, fmt, note, whole, marks = [], named, missing = [], dots, picked, onPick, at, onAt }: {
  label: string;
  /** The range in words, for a screen reader: `last hour`. */
  over: string;
  /** In time order. */
  points: P[]; from: number; to: number; max: number; series: Series<P>[];
  /** How long from one sample to the next (ms). A longer wait is a gap. The latest sample is of now only within it, by the
   *  clock: `to` stays where it was while nothing new can be read. */
  step?: number;
  /** How long each of them counted for (ms), where they are counts. */
  bucket?: number;
  fmt: (v: number) => string;
  /** Said after the value: `of 1 GiB`. */
  note?: (p: P) => string;
  /** Read out in place of the latest sample: what the whole range comes to, for each line it is known of. */
  whole?: { values: Array<number | null>; note?: string };
  /** `named` writes their labels too. */
  marks?: Mark[]; named?: boolean;
  /** Times it knows nothing of. */
  missing?: Span[];
  /** Each opens on a click. Together they are one stop for Tab: the arrow keys go from one to the next, Enter opens it. */
  dots?: { label: string; all: Dot[] };
  /** The time picked, here or elsewhere on the page. */
  picked?: Span | null; onPick?: (s: Span) => void;
  /** The moment read out; null is the latest. */
  at: number | null; onAt: (t: number | null) => void;
}) {
  const seen = points.filter((p) => p.t >= from && p.t <= to), last = seen.length - 1;
  const x = (t: number) => ((t - from) / (to - from)) * W;
  const y = (v: number) => H - Math.min(1, v / (max || 1)) * (H - 2) - 1;
  // A gap in the samples (the app was down) breaks the line instead of bridging it.
  const gap = step ? Math.max(1.5 * step, 180_000) : last > 0 ? 3 * ((seen[last].t - seen[0].t) / last) : Infinity;
  const line = (value: Series<P>['value']) => {
    const runs: string[][] = [];
    let prev: P | null = null;
    for (const p of seen) {
      const v = value(p);
      if (v == null) { prev = null; continue; }
      if (!prev || p.t - prev.t > gap) runs.push([]);
      runs.at(-1)!.push(`${x(p.t).toFixed(1)} ${y(v).toFixed(1)}`);
      prev = p;
    }
    return runs;
  };
  const nearest = (t: number) => seen.reduce((best, p, k) => (Math.abs(p.t - t) < Math.abs(seen[best].t - t) ? k : best), 0);
  const i = at == null ? last : nearest(at), cur = seen[i] as P | undefined;
  const all = at == null ? whole : undefined, days = to - from > 20 * 3_600_000, clock = (t: number) => fmtAt(t, days ? Infinity : to);
  const values = all ? all.values : cur ? series.map((s) => s.value(cur)) : [], sampled = values.some((v) => v != null);
  const after = !sampled ? '' : all ? all.note : cur && note?.(cur);
  const old = at == null && !all && step && cur && Date.now() - cur.t > gap;
  const when = at != null && cur ? clock(cur.t) : all ? '' : old ? `Last at ${fmtAt(cur.t, days ? Infinity : Date.now())}` : 'Now';
  const said = sampled ? series.map((s, k) => `${s.label ? `${s.label} ` : ''}${values[k] == null ? 'no sample' : fmt(values[k])}`).join(', ') + (after ? ` ${after}` : '') : 'no sample';
  const known = seen.flatMap((p) => series.map((s) => s.value(p)).filter((v) => v != null)), peak = known.length ? `, peak ${fmt(Math.max(0, ...known))}` : '';

  const [drawn, setDrawn] = useState<Span | null>(null), start = useRef<{ t: number; x: number }>(null);
  const time = (e: PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return Math.round(Math.min(to, Math.max(from, from + ((e.clientX - r.left) / r.width) * (to - from))));
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const t = time(e), a = start.current;
    if (seen.length) onAt(seen[nearest(t)].t);
    if (a) setDrawn(Math.abs(e.clientX - a.x) > 6 ? [Math.min(a.t, t), Math.max(a.t, t)] : null);
  };
  // A finger that moves over it is reading it, or scrolling the page: only a mouse or a pen picks.
  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (onPick && e.pointerType !== 'touch' && !e.button) { start.current = { t: time(e), x: e.clientX }; e.currentTarget.setPointerCapture?.(e.pointerId); }
    move(e);
  };
  const done = (pick: boolean) => { if (pick && drawn) onPick?.(drawn); start.current = null; setDrawn(null); };
  const key = (e: KeyboardEvent) => {
    const next = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: last }[e.key];
    if (e.key === 'Escape') onAt(null);
    else if (e.key === 'Enter' && onPick && at != null && cur) onPick([cur.t, Math.max(cur.t + 1, Math.min(cur.t + (bucket ?? step ?? Infinity), seen[i + 1]?.t ?? to, to) - 1)]);
    else if (next != null && seen.length) { e.preventDefault(); onAt(seen[Math.min(last, Math.max(0, next))].t); }
  };
  const left = cur ? `${(x(cur.t) / W) * 100}%` : 0, shown = drawn ?? picked, pct = (t: number) => (Math.min(W, Math.max(0, x(t))) / W) * 100;
  const spots = dots?.all.filter((d) => d.t >= from && d.t <= to) ?? [], inTime = [...spots].sort((a, b) => a.t - b.t);
  const [stop, setStop] = useState(''), [told, setTold] = useState('');
  const tab = spots.some((d) => d.key === stop) ? stop : inTime.at(-1)?.key, spot = spots.find((d) => d.key === told);
  const go = (e: KeyboardEvent<HTMLDivElement>) => {
    const k = inTime.findIndex((d) => d.key === tab), next = { ArrowLeft: k - 1, ArrowRight: k + 1, Home: 0, End: inTime.length - 1 }[e.key];
    if (next == null) return;
    e.preventDefault();
    const to = inTime[Math.min(inTime.length - 1, Math.max(0, next))];
    (e.currentTarget.children[spots.indexOf(to)] as HTMLElement).focus();
  };
  return (
    <figure className="ap-chart">
      <figcaption>
        <span>{label}</span>
        {!sampled ? <span className="ap-chart-v">No sample</span> : series.map((s, k) => (
          <span key={k} className="ap-chart-v tabular-nums">
            {s.label && <><i className="ap-chart-key" data-look={s.look} aria-hidden /><small>{s.label} </small></>}
            {values[k] != null ? fmt(values[k]) : all ? '' : 'No sample'}{k === series.length - 1 && after && <small> {after}</small>}
          </span>
        ))}
        {spots.length > 0 && <span className="ap-chart-v"><i className="ap-chart-key" data-look="spot" aria-hidden /><small>{dots!.label}</small></span>}
        <span className="ap-chart-t tabular-nums" data-rest={(at == null && !old && !spot) || undefined} data-spot={!!spot || undefined}>{spot ? spot.label : when}</span>
      </figcaption>
      <div className="ap-plotted">
        {/* A slider over the samples, so a screen reader says each one it is moved to. */}
        <div className="ap-plot" tabIndex={0} role="slider" aria-label={`${label}, ${over}${peak}`}
          aria-valuemin={0} aria-valuemax={Math.max(0, last)} aria-valuenow={Math.max(0, i)} aria-valuetext={all ? `${said}, ${over}` : cur ? `${said} at ${clock(cur.t)}` : said}
          onPointerMove={move} onPointerDown={down} onPointerUp={() => done(true)} onPointerCancel={() => done(false)} onPointerLeave={(e) => { if (e.pointerType !== 'touch') onAt(null); }} onBlur={() => onAt(null)} onKeyDown={key}>
          {missing.filter(([a, b]) => b > from && a < to).map(([a, b]) => <span key={a} className="ap-missing" style={{ left: `${pct(a)}%`, width: `${pct(b) - pct(a)}%` }} />)}
          {shown && shown[1] > from && shown[0] < to && <span className="ap-picked" style={{ left: `${pct(shown[0])}%`, width: `${pct(shown[1]) - pct(shown[0])}%` }} />}
          {placed(marks.filter((m) => m.t >= from && m.t <= to).map((m) => ({ ...m, at: pct(m.t) }))).map((m) => (
            <span key={m.t} className="ap-mark tabular-nums" data-left={m.left || undefined} style={{ left: `${m.at}%` }} aria-hidden>{named && m.said && m.label}</span>
          ))}
          <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden>
            {series.map((s, k) => {
              const runs = line(s.value), look = { 'data-look': s.look, fill: 'none', stroke: 'currentColor', vectorEffect: 'non-scaling-stroke' };
              // A sample with none beside it is a dot: a line would not show.
              const lines = runs.filter((r) => r.length > 1).map((r) => `M${r.join('L')}`).join(''), dots = runs.filter((r) => r.length === 1).map(([p]) => `M${p}h0`).join('');
              return <g key={k}>{lines && <path {...look} d={lines} strokeWidth={1.5} strokeLinecap="square" />}{dots && <path {...look} d={dots} className="ap-lone" strokeWidth={4} strokeLinecap="round" />}</g>;
            })}
          </svg>
          {at != null && sampled && <span className="ap-cross" style={{ left }} />}
          {at != null && values.map((v, k) => v != null && <span key={k} className="ap-dot" data-look={series[k].look} style={{ left, top: `calc(var(--ap-head) + (100% - var(--ap-head)) * ${y(v) / H})` }} />)}
          <span className="ap-max tabular-nums" aria-hidden>{fmt(max)}</span>
        </div>
        {/* Beside the slider, for what is in a slider cannot be reached. One over the top of the axis points up from it. */}
        {spots.length > 0 && <div className="ap-spots" role="group" aria-label={`${dots!.label}, ${over}`} onKeyDown={go}>{spots.map((d) => (
          <button key={d.key} type="button" tabIndex={d.key === tab ? 0 : -1} className="ap-spot" data-over={d.v > max || undefined} style={{ left: `${pct(d.t)}%`, top: `${(y(d.v) / H) * 100}%` }}
            aria-label={d.label} onClick={d.onOpen} onPointerEnter={() => setTold(d.key)} onPointerLeave={() => setTold('')} onFocus={() => { setStop(d.key); setTold(d.key); }} onBlur={() => setTold('')} />
        ))}</div>}
      </div>
      <div className="ap-axis tabular-nums" aria-hidden><span>{clock(from)}</span><span>{clock(to)}</span></div>
    </figure>
  );
}
