'use client';

// Metrics (R16): what every ptxp client measured, read from the org's ptxp-metrics
// volume. Per-op p50/p90/p99 with a daily trend and the loop's drift flag, the
// selected op's trend and phase split, and each box's spawn/start history. Charts
// are hand-drawn SVG in the CLI's palette: one accent (p50, create) and one neutral
// (p90, start), validated with the dataviz checks for both themes; every mark has a
// hover tooltip and the numbers are always in a table too.

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { METRICS_VOLUME, errText, fmtWhen, readText, api } from './lib';
import {
  type BoxHistory, type DayPoint, type Ev, type OpStat, type Store, DAY, MAX_FILES, boxHistory, fmtMs, loadStore,
  opStats, phaseMedians, spawnKind,
} from './metrics-data';
import { CopyCmd, Dots, ErrorLine, Label, cx } from './ui';
import { Button } from '@/components/ui/button';

const RANGES: [number, string][] = [[1, '24h'], [7, '7d'], [30, '30d'], [90, '90d']];
const RANGE_KEY = 'ptxp.metrics.range';

// A callback ref, so an element that mounts after the first render is measured too.
function useWidth<T extends HTMLElement>(): [(el: T | null) => void, number] {
  const [w, setW] = useState(0);
  const ro = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: T | null) => {
    ro.current?.disconnect(); ro.current = null;
    if (!el) return;
    ro.current = new ResizeObserver(() => setW(el.clientWidth)); ro.current.observe(el); setW(el.clientWidth);
  }, []);
  useEffect(() => () => ro.current?.disconnect(), []);
  return [ref, w];
}

/** A round axis top and 3–4 ticks for a 0-based ms scale. */
function niceTicks(max: number): number[] {
  if (!(max > 0)) return [0, 1];
  const raw = max / 3, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) || 10 * mag;
  const top = Math.ceil(max / step) * step;
  const out: number[] = [];
  for (let v = 0; v <= top + 1e-9; v += step) out.push(v);
  return out;
}

function Tip({ x, y, w, children }: { x: number; y: number; w: number; children: React.ReactNode }) {
  const left = Math.min(Math.max(x + 12, 4), Math.max(4, w - 180));
  return (
    <div className="pointer-events-none absolute z-10 w-[172px] border border-[var(--x-line)] bg-[var(--x-raise)] px-2.5 py-2 text-[11px] leading-relaxed text-[var(--x-dim)] shadow-xl" style={{ left, top: Math.max(0, y - 8) }}>
      {children}
    </div>
  );
}

export function MetricsSection() {
  const [days, setDays] = useState(() => { try { const v = Number(localStorage.getItem(RANGE_KEY)); return RANGES.some(([d]) => d === v) ? v : 7; } catch { return 7; } });
  const [lane, setLane] = useState('');
  const [store, setStore] = useState<Store | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [op, setOp] = useState<string | null>(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const my = ++seq.current;
    setBusy(true); setErr('');
    try {
      const s = await loadStore((p) => api.get(p), readText, days);
      if (my === seq.current) setStore(s);
    } catch (e: any) { if (my === seq.current && e?.status !== 401) setErr(errText(e)); }
    finally { if (my === seq.current) setBusy(false); }
  }, [days]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { try { localStorage.setItem(RANGE_KEY, String(days)); } catch {} }, [days]);

  const lanes = useMemo(() => [...new Set((store?.events || []).map((e) => e.lane).filter(Boolean) as string[])].sort(), [store]);
  const evs = useMemo(() => (store?.events || []).filter((e) => !lane || e.lane === lane), [store, lane]);
  const stats = useMemo(() => opStats(evs), [evs]);
  const boxes = useMemo(() => boxHistory(evs), [evs]);
  // until one is picked: the worst regression (what the loop would bisect), else the busiest op
  const sel = stats.find((s) => s.op === op)
    || [...stats].filter((s) => (s.drift ?? 0) > 0.2).sort((a, b) => (b.drift ?? 0) - (a.drift ?? 0))[0] || stats[0] || null;

  const controls = (
    <div className="mb-5 flex flex-wrap items-center gap-2">
      <div className="grid grid-cols-4 gap-px border border-[var(--x-line)] bg-[var(--x-line)]" role="group" aria-label="Range">
        {RANGES.map(([d, l]) => (
          <button key={d} onClick={() => setDays(d)} aria-pressed={d === days}
            className={cx('h-8 px-3 text-[11px] tabular-nums', d === days ? 'bg-[var(--x-fg)] text-[var(--x-bg)]' : 'bg-[var(--x-sunk)] text-[var(--x-dim)] hover:text-[var(--x-fg)]')}>{l}</button>
        ))}
      </div>
      {lanes.length > 1 && (
        <div className="flex gap-px border border-[var(--x-line)] bg-[var(--x-line)]" role="group" aria-label="Lane">
          {['', ...lanes].map((l) => (
            <button key={l || 'all'} onClick={() => setLane(l)} aria-pressed={l === lane}
              className={cx('h-8 px-3 text-[11px]', l === lane ? 'bg-[var(--x-fg)] text-[var(--x-bg)]' : 'bg-[var(--x-sunk)] text-[var(--x-dim)] hover:text-[var(--x-fg)]')}>{l || 'all lanes'}</button>
          ))}
        </div>
      )}
      <Button variant="ghost" size="sm" className="ml-auto" onClick={load} disabled={busy}>{busy ? 'reading…' : 'refresh'}</Button>
    </div>
  );

  if (err) return <>{controls}<ErrorLine onRetry={load}>{err}</ErrorLine></>;
  if (!store) return <>{controls}<div className="flex h-56 items-center justify-center border border-[var(--x-line)] bg-[var(--x-panel)]"><Dots label="reading the metrics store" /></div></>;
  if (!evs.length) return <>{controls}<EmptyMetrics missing={store.missing} days={days} /></>;

  const clients = new Set(evs.map((e) => e.client)).size;
  const fails = evs.filter((e) => !e.ok).length;
  const selEvs = sel ? evs.filter((e) => e.op === sel.op) : [];
  return (
    <div>
      {controls}
      <dl className="grid grid-cols-2 gap-px border border-[var(--x-line)] bg-[var(--x-line)] sm:grid-cols-4">
        {[
          ['events', evs.length.toLocaleString()],
          ['clients', String(clients)],
          ['operations', String(stats.length)],
          ['failed', evs.length ? `${((fails / evs.length) * 100).toFixed(fails && fails / evs.length < 0.01 ? 2 : 1)}%` : '—'],
        ].map(([k, v]) => (
          <div key={k} className="bg-[var(--x-panel)] px-4 py-3">
            <dt className="text-[9px] uppercase tracking-[0.24em] text-[var(--x-mut)]">{k}</dt>
            <dd className="mt-1 text-[22px] font-light tabular-nums text-[var(--x-fg)]">{v}</dd>
          </div>
        ))}
      </dl>
      {store.skipped > 0 && <p className="mt-2 text-[11px] text-[var(--x-mut)]">Read the newest {MAX_FILES} of {store.files + store.skipped} event files; pick a shorter range for the rest.</p>}

      <OpTable stats={stats} sel={sel?.op || null} onPick={setOp} />

      {sel && (
        <section className="mt-6 grid grid-cols-1 gap-px border border-[var(--x-line)] bg-[var(--x-line)] lg:grid-cols-[1.6fr_1fr]">
          <div className="min-w-0 bg-[var(--x-panel)] p-4 sm:p-5">
            <div className="flex flex-wrap items-baseline gap-x-3">
              <Label>Trend</Label>
              <span className="text-[14px] text-[var(--x-fg)]">{sel.op}</span>
              <span className="text-[11px] text-[var(--x-mut)]">daily, successful runs</span>
            </div>
            <TrendChart days={sel.days} />
          </div>
          <div className="min-w-0 bg-[var(--x-panel)] p-4 sm:p-5">
            <Label>Where the time goes</Label>
            <Phases evs={selEvs} total={sel.p50} />
          </div>
        </section>
      )}

      <section className="mt-6">
        <div className="mb-3 flex flex-wrap items-baseline gap-x-3">
          <Label>Boxes coming up</Label>
          <span className="text-[11px] text-[var(--x-mut)]">create, fork and start, per box</span>
        </div>
        <BoxStrips boxes={boxes} days={days} />
      </section>
    </div>
  );
}

function EmptyMetrics({ missing, days }: { missing: boolean; days: number }) {
  return (
    <div className="border border-[var(--x-line)] bg-[var(--x-panel)] px-5 py-12 sm:px-10">
      <Label>{missing ? 'No metrics store yet' : `Nothing in the last ${RANGES.find(([d]) => d === days)?.[1] || days + 'd'}`}</Label>
      <p className="mt-3 max-w-xl text-[14px] leading-relaxed text-[var(--x-dim)]">
        {missing
          ? <>Every <code className="text-[var(--x-fg)]">ptxp</code> operation records a timed event. Clients that share them append to the volume <code className="text-[var(--x-fg)]">{METRICS_VOLUME}</code>, and this view reads it. Run the standard suite to fill it:</>
          : <>No client has shared an event in this range. Pick a longer range, or run the suite:</>}
      </p>
      <CopyCmd cmd="ptxp bench --suite quick" className="mt-6 max-w-xl" />
      <p className="mt-4 max-w-xl text-[12px] leading-relaxed text-[var(--x-mut)]">
        <code className="text-[var(--x-dim)]">ptxp metrics</code> shows the same numbers from this computer&apos;s own log. Events carry timings, never a secret, a path from your home or file contents; <code className="text-[var(--x-dim)]">PTXP_TELEMETRY=0</code> turns recording off.
      </p>
    </div>
  );
}

// ── per-op table ─────────────────────────────────────────────────────────────
function Spark({ days }: { days: DayPoint[] }) {
  const W = 84, H = 22;
  if (days.length < 2) return <span className="text-[10px] text-[var(--x-faint)]">{days.length ? '1 day' : ''}</span>;
  const max = Math.max(...days.map((d) => d.p50)) || 1;
  const pts = days.map((d, i) => `${(i / (days.length - 1)) * (W - 4) + 2},${H - 2 - (d.p50 / max) * (H - 4)}`).join(' ');
  return (
    <svg width={W} height={H} aria-hidden className="block">
      <polyline points={pts} fill="none" stroke="var(--x-c1)" strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

function Drift({ d }: { d: number | null }) {
  if (d == null) return <span className="text-[var(--x-faint)]">—</span>;
  const pctTxt = `${d > 0 ? '+' : ''}${Math.round(d * 100)}%`;
  // the loop flags > 20 % over the 7-day median; the glyph carries the warning
  if (d > 0.2) return <span className="whitespace-nowrap text-[var(--x-fg)]" title="Over 20 % slower than the 7-day median"><span className="text-[var(--x-warn)]">▲</span> {pctTxt}</span>;
  return <span className="whitespace-nowrap text-[var(--x-mut)]">{d < -0.05 ? '▼' : '·'} {pctTxt}</span>;
}

function OpTable({ stats, sel, onPick }: { stats: OpStat[]; sel: string | null; onPick: (op: string) => void }) {
  return (
    <div className="mt-6 border border-[var(--x-line)] bg-[var(--x-panel)]">
      <table className="w-full table-fixed text-[12px]">
        <caption className="sr-only">Latency per operation</caption>
        <thead>
          <tr className="border-b border-[var(--x-line)] text-left text-[9px] uppercase tracking-[0.22em] text-[var(--x-mut)]">
            <th className="w-[40%] py-2.5 pl-3 pr-1 font-normal sm:w-auto sm:px-4">op</th>
            <th className="hidden w-16 px-2 py-2.5 text-right font-normal sm:table-cell">runs</th>
            <th className="w-[19%] px-2 py-2.5 text-right font-normal sm:w-20">p50</th>
            <th className="w-[19%] px-2 py-2.5 text-right font-normal sm:w-20">p90</th>
            <th className="hidden w-20 px-2 py-2.5 text-right font-normal sm:table-cell">p99</th>
            <th className="hidden w-28 px-3 py-2.5 font-normal md:table-cell">p50 by day</th>
            <th className="w-[22%] py-2.5 pl-1 pr-3 text-right font-normal sm:w-24 sm:px-4">vs 7d</th>
          </tr>
        </thead>
        <tbody>
          {stats.map((s) => (
            <tr key={s.op} onClick={() => onPick(s.op)} aria-selected={s.op === sel}
              className={cx('cursor-pointer border-b border-[var(--x-line)] last:border-0', s.op === sel ? 'bg-[var(--x-select)]' : 'hover:bg-[var(--x-raise)]')}
              style={s.op === sel ? { boxShadow: 'inset 2px 0 0 var(--x-accent)' } : undefined}>
              <td className="truncate py-2.5 pl-3 pr-1 text-[var(--x-fg)] sm:px-4" title={s.op}>
                {s.op}{s.fails > 0 && <span className="ml-2 hidden text-[10px] text-[var(--x-mut)] sm:inline"><span className="text-[var(--x-err)]">✗</span> {s.fails}</span>}
              </td>
              <td className="hidden px-2 py-2.5 text-right tabular-nums text-[var(--x-mut)] sm:table-cell">{s.n}</td>
              <td className="px-2 py-2.5 text-right tabular-nums text-[var(--x-fg)]">{fmtMs(s.p50)}</td>
              <td className="px-2 py-2.5 text-right tabular-nums text-[var(--x-dim)]">{fmtMs(s.p90)}</td>
              <td className="hidden px-2 py-2.5 text-right tabular-nums text-[var(--x-dim)] sm:table-cell">{fmtMs(s.p99)}</td>
              <td className="hidden px-3 py-1.5 md:table-cell"><Spark days={s.days} /></td>
              <td className="py-2.5 pl-1 pr-3 text-right tabular-nums sm:px-4"><Drift d={s.drift} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ── trend: p50 line over the p50–p90 band, p90 dashed ────────────────────────
function TrendChart({ days }: { days: DayPoint[] }) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const H = 200, L = 52, R = 44, T = 12, B = 24;
  const ticks = niceTicks(Math.max(...days.map((d) => d.p90), 1));
  const top = ticks[ticks.length - 1] || 1;
  const iw = Math.max(1, w - L - R), ih = H - T - B;
  const x = (i: number) => L + (days.length === 1 ? iw / 2 : (i / (days.length - 1)) * iw);
  const y = (v: number) => T + ih - (v / top) * ih;
  const line = (k: 'p50' | 'p90') => days.map((d, i) => `${i ? 'L' : 'M'}${x(i)},${y(d[k])}`).join('');
  const band = days.length > 1 ? `${line('p90')}${[...days].reverse().map((d, j) => `L${x(days.length - 1 - j)},${y(d.p50)}`).join('')}Z` : '';
  const label = (d: string) => new Date(d + 'T12:00:00Z').toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const every = Math.max(1, Math.ceil(days.length / Math.max(2, Math.floor(iw / 72))));
  const last = days[days.length - 1];
  const onMove = (e: React.PointerEvent<SVGRectElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - r.left;
    setHover(days.length === 1 ? 0 : Math.max(0, Math.min(days.length - 1, Math.round((px / r.width) * (days.length - 1)))));
  };
  const h = hover != null ? days[hover] : null;
  return (
    <div className="mt-3">
      <div className="mb-2 flex items-center gap-4 text-[11px] text-[var(--x-dim)]" aria-hidden>
        <span className="flex items-center gap-1.5"><svg width="16" height="8"><line x1="0" y1="4" x2="16" y2="4" stroke="var(--x-c1)" strokeWidth="2" strokeLinecap="round" /></svg>p50</span>
        <span className="flex items-center gap-1.5"><svg width="16" height="8"><line x1="0" y1="4" x2="16" y2="4" stroke="var(--x-c2)" strokeWidth="2" strokeDasharray="3 3" /></svg>p90</span>
      </div>
      <div ref={ref} className="relative" style={{ height: H }}>
        {w > 0 && (
          <svg width={w} height={H} role="img" aria-label={`p50 and p90 per day, ${days.length} days`}>
            {ticks.map((t) => (
              <g key={t}>
                <line x1={L} x2={L + iw} y1={y(t)} y2={y(t)} stroke="var(--x-line)" strokeWidth={1} />
                <text x={L - 8} y={y(t)} dy="0.32em" textAnchor="end" fontSize={10} fill="var(--x-mut)" className="tabular-nums">{t ? fmtMs(t).replace('.0 ', ' ').replace('.00 ', ' ') : '0'}</text>
              </g>
            ))}
            {days.map((d, i) => (i % every === 0 || i === days.length - 1) && (
              <text key={d.day} x={x(i)} y={H - 6} textAnchor={days.length === 1 ? 'middle' : i === 0 ? 'start' : i === days.length - 1 ? 'end' : 'middle'} fontSize={10} fill="var(--x-mut)">{label(d.day)}</text>
            ))}
            {band && <path d={band} fill="var(--x-c1)" opacity={0.08} />}
            {days.length > 1 && <path d={line('p90')} fill="none" stroke="var(--x-c2)" strokeWidth={2} strokeDasharray="4 4" strokeLinejoin="round" />}
            {days.length > 1 && <path d={line('p50')} fill="none" stroke="var(--x-c1)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />}
            {days.length === 1 && <>
              <circle cx={x(0)} cy={y(days[0].p90)} r={4} fill="var(--x-c2)" stroke="var(--x-panel)" strokeWidth={2} />
              <circle cx={x(0)} cy={y(days[0].p50)} r={4} fill="var(--x-c1)" stroke="var(--x-panel)" strokeWidth={2} />
            </>}
            {/* direct labels at the line ends */}
            <text x={x(days.length - 1) + 6} y={y(last.p50)} dy="0.32em" fontSize={10} fill="var(--x-dim)">p50</text>
            {Math.abs(y(last.p90) - y(last.p50)) > 11 && <text x={x(days.length - 1) + 6} y={y(last.p90)} dy="0.32em" fontSize={10} fill="var(--x-mut)">p90</text>}
            {h && hover != null && <>
              <line x1={x(hover)} x2={x(hover)} y1={T} y2={T + ih} stroke="var(--x-mut)" strokeWidth={1} />
              <circle cx={x(hover)} cy={y(h.p90)} r={4} fill="var(--x-c2)" stroke="var(--x-panel)" strokeWidth={2} />
              <circle cx={x(hover)} cy={y(h.p50)} r={4} fill="var(--x-c1)" stroke="var(--x-panel)" strokeWidth={2} />
            </>}
            <rect x={L} y={T} width={iw} height={ih} fill="transparent" onPointerMove={onMove} onPointerLeave={() => setHover(null)} />
          </svg>
        )}
        {h && hover != null && (
          <Tip x={x(hover)} y={y(h.p90)} w={w}>
            <div className="text-[var(--x-fg)]">{label(h.day)}</div>
            <div className="flex justify-between"><span>p50</span><span className="tabular-nums text-[var(--x-fg)]">{fmtMs(h.p50)}</span></div>
            <div className="flex justify-between"><span>p90</span><span className="tabular-nums text-[var(--x-fg)]">{fmtMs(h.p90)}</span></div>
            <div className="flex justify-between"><span>p99</span><span className="tabular-nums">{fmtMs(h.p99)}</span></div>
            <div className="flex justify-between"><span>runs</span><span className="tabular-nums">{h.n}</span></div>
          </Tip>
        )}
      </div>
      <details className="mt-2 text-[11px] text-[var(--x-mut)]">
        <summary className="cursor-pointer select-none hover:text-[var(--x-fg)]">table</summary>
        <table className="mt-2 w-full text-right tabular-nums">
          <thead><tr className="text-[9px] uppercase tracking-[0.2em]"><th className="py-1 text-left font-normal">day</th><th className="font-normal">runs</th><th className="font-normal">p50</th><th className="font-normal">p90</th><th className="font-normal">p99</th></tr></thead>
          <tbody className="text-[var(--x-dim)]">
            {days.map((d) => <tr key={d.day} className="border-t border-[var(--x-line)]"><td className="py-1 text-left">{d.day}</td><td>{d.n}</td><td>{fmtMs(d.p50)}</td><td>{fmtMs(d.p90)}</td><td>{fmtMs(d.p99)}</td></tr>)}
          </tbody>
        </table>
      </details>
    </div>
  );
}

// ── phases: median ms per phase, one hue (magnitude) ─────────────────────────
function Phases({ evs, total }: { evs: Ev[]; total: number }) {
  const ph = phaseMedians(evs);
  if (!ph.length) return <p className="mt-3 text-[12px] leading-relaxed text-[var(--x-mut)]">This op records one number, no phases.</p>;
  const max = Math.max(...ph.map((p) => p.ms), 1);
  return (
    <div className="mt-3">
      <ul className="space-y-2.5">
        {ph.map((p) => (
          <li key={p.phase} title={`${p.phase}: median ${fmtMs(p.ms)} over ${p.n} runs`}>
            <div className="flex items-baseline justify-between gap-3 text-[12px]">
              <span className="truncate text-[var(--x-dim)]">{p.phase}</span>
              <span className="shrink-0 tabular-nums text-[var(--x-fg)]">{fmtMs(p.ms)}</span>
            </div>
            <div className="mt-1 h-2 w-full">
              <div className="h-2 rounded-r-[4px]" style={{ width: `${Math.max(1, (p.ms / max) * 100)}%`, background: 'var(--x-c1)' }} />
            </div>
          </li>
        ))}
      </ul>
      <p className="mt-4 text-[11px] leading-relaxed text-[var(--x-mut)]">Medians per phase over successful runs; the op&apos;s own p50 is {fmtMs(total)}. A regression points at its layer.</p>
    </div>
  );
}

// ── per-box spawn/start history: a dot strip per box ─────────────────────────
const KIND_LABEL = { create: 'create', fork: 'fork', start: 'start' } as const;
function KindMark({ kind, cx: x, cy: y, ok }: { kind: 'create' | 'fork' | 'start'; cx: number; cy: number; ok: boolean }) {
  const stroke = 'var(--x-panel)';
  if (!ok) return <text x={x} y={y} dy="0.35em" textAnchor="middle" fontSize={11} fill="var(--x-err)">✗</text>;
  if (kind === 'start') return <rect x={x - 4} y={y - 4} width={8} height={8} fill="var(--x-c2)" stroke={stroke} strokeWidth={2} />;
  if (kind === 'fork') return <path d={`M${x},${y - 5}L${x + 5},${y}L${x},${y + 5}L${x - 5},${y}Z`} fill="var(--x-c1)" stroke={stroke} strokeWidth={2} />;
  return <circle cx={x} cy={y} r={4.5} fill="var(--x-c1)" stroke={stroke} strokeWidth={2} />;
}

function BoxStrips({ boxes, days }: { boxes: BoxHistory[]; days: number }) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const [tip, setTip] = useState<{ x: number; y: number; e: Ev } | null>(null);
  if (!boxes.length) {
    return <div className="border border-[var(--x-line)] bg-[var(--x-panel)] px-4 py-6 text-[12px] text-[var(--x-mut)]">No box was created, forked or started in this range.</div>;
  }
  const now = Date.now(), from = now - days * DAY;
  const max = Math.max(...boxes.flatMap((b) => b.events.map((e) => e.ms)), 1);
  const ROW = 40, PAD = 6;
  const name = w < 520 ? 0 : 150;
  const iw = Math.max(1, w - name - 24);
  const X = (ts: number) => name + 12 + ((ts - from) / (now - from)) * iw;
  const Y = (row: number, ms: number) => row * ROW + ROW - PAD - (ms / max) * (ROW - 2 * PAD);
  return (
    <div className="border border-[var(--x-line)] bg-[var(--x-panel)] p-4">
      <div className="mb-3 flex flex-wrap items-center gap-4 text-[11px] text-[var(--x-dim)]" aria-hidden>
        {(['create', 'fork', 'start'] as const).map((k) => (
          <span key={k} className="flex items-center gap-1.5"><svg width="12" height="12"><KindMark kind={k} cx={6} cy={6} ok /></svg>{KIND_LABEL[k]}</span>
        ))}
        <span className="flex items-center gap-1.5"><span className="text-[var(--x-err)]">✗</span>failed</span>
        <span className="ml-auto text-[var(--x-mut)]">height = time to running, up to {fmtMs(max)}</span>
      </div>
      <div ref={ref} className="relative">
        {w > 0 && (
          <svg width={w} height={boxes.length * (name ? ROW : ROW + 16)} role="img" aria-label="Box spawn and start times">
            {boxes.map((b, i) => {
              const oy = name ? i * ROW : i * (ROW + 16) + 16;
              const yy = (ms: number) => Y(0, ms) + oy;
              return (
                <g key={b.box}>
                  <line x1={name + 12} x2={name + 12 + iw} y1={oy + ROW - PAD} y2={oy + ROW - PAD} stroke="var(--x-line)" />
                  {name ? (
                    <text x={0} y={oy + ROW / 2} dy="0.32em" fontSize={12} fill="var(--x-fg)">{b.box.length > 16 ? b.box.slice(0, 15) + '…' : b.box}
                      <tspan fill="var(--x-mut)" fontSize={10}>{'  '}{b.events.length}× · {fmtMs(b.p50)}</tspan></text>
                  ) : (
                    <text x={12} y={oy - 4} fontSize={11} fill="var(--x-fg)">{b.box}<tspan fill="var(--x-mut)" fontSize={10}>{'  '}{b.events.length}× · p50 {fmtMs(b.p50)}</tspan></text>
                  )}
                  {b.events.map((e, k) => (
                    <g key={k} onPointerEnter={() => setTip({ x: X(e.ts), y: yy(e.ms), e })} onPointerLeave={() => setTip(null)}>
                      <circle cx={X(e.ts)} cy={yy(e.ms)} r={10} fill="transparent" />
                      <KindMark kind={spawnKind(e.op)} cx={X(e.ts)} cy={yy(e.ms)} ok={e.ok} />
                    </g>
                  ))}
                </g>
              );
            })}
          </svg>
        )}
        {tip && (
          <Tip x={tip.x} y={tip.y + 10} w={w}>
            <div className="text-[var(--x-fg)]">{tip.e.box || tip.e.sandbox_id} · {tip.e.op}</div>
            <div className="flex justify-between"><span>{tip.e.ok ? 'took' : 'failed after'}</span><span className="tabular-nums text-[var(--x-fg)]">{fmtMs(tip.e.ms)}</span></div>
            {tip.e.error_code && <div className="truncate">{tip.e.error_code}</div>}
            <div className="truncate">{fmtWhen(new Date(tip.e.ts).toISOString())}</div>
            {(tip.e.region || tip.e.host_id) && <div className="truncate">{[tip.e.region, tip.e.host_id].filter(Boolean).join(' · ')}</div>}
          </Tip>
        )}
      </div>
    </div>
  );
}
